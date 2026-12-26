import type { Data, Env } from "./ui";
import { refusal, scopes } from "./journal";
import commands from "../scripts/menu.json";
type Setup = { index:number; owners:string[]; due:number; results:Data; gate?:Data; sending?:boolean; verify?:boolean };
export async function enqueueMenus(s:DurableObjectStorage,e:Env) {
  await s.transaction(async t=>{
    if(await t.get("menu:done") || await t.get("menu:pending")) return;
    const owners=[...new Set(e.OWNER_IDS.split(/[,;\s]+/).filter(x=>/^[1-9]\d{0,18}$/.test(x)))];
    await t.put("menu:pending",{index:0,owners,due:Date.now(),results:{}});
    await t.setAlarm(Date.now());
  });
}
export async function runMenus(s:DurableObjectStorage,e:Env) {
  const p=await s.get<Setup>("menu:pending");
  if(!p)return;
  if(p.due>Date.now()){await s.setAlarm(p.due);return;}
  if(p.index>p.owners.length){
    await e.DB.prepare("INSERT INTO bot_menu(id,doc,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc,updated_at=excluded.updated_at").bind(JSON.stringify(p.results),Date.now()).run();
    await s.transaction(async t=>{await t.put("menu:done",true);await t.delete("menu:pending");});
    console.info("Command menu setup finished");
    return;
  }
  const uid=p.index?p.owners[p.index-1]:"default";
  const scope=p.index?{type:"chat",chat_id:uid}:{type:"default"};
  const expected=p.index?commands:commands.slice(0,1);
  const save=async(next:Setup)=>{await s.transaction(async t=>{await t.put("menu:pending",next);await t.setAlarm(next.due);});};
  const advance=async(status:string)=>save({...p,index:p.index+1,results:{...p.results,[uid]:status},due:Date.now(),sending:false,verify:false,gate:undefined});
  // Verify a potentially completed idempotent menu write rather than blindly repeating it.
  const method=p.verify||p.sending?"getMyCommands":"setMyCommands";
  const limits=e.ACTORS.getByName("limits");
  const gate=async(data:Data)=>{const r=await limits.fetch("https://internal/limits",{method:"POST",body:JSON.stringify(data)});if(!r.ok)throw Error("Menu gate unavailable");return Number(await r.text());};
  if(p.gate){await gate(p.gate);delete p.gate;await s.put("menu:pending",p);}
  const due=await gate({keys:scopes(method)});
  if(due>Date.now())return save({...p,due});
  if(method==="setMyCommands")await s.put("menu:pending",{...p,sending:true});
  let r:Data,header:string|null;
  try{
    const res=await fetch("https://api.telegram.org/bot"+e.BOT_TOKEN+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(method==="setMyCommands"?{scope,commands:expected}:{scope}),redirect:"manual",signal:AbortSignal.timeout(15000)});
    header=res.headers.get("Retry-After");r=await res.json<Data>();
    if(res.status===429)r={...r,ok:false,error_code:429};else if(!res.ok)r={...r,ok:false};
  }catch{
    if(method==="setMyCommands")return save({...p,verify:true,sending:false,due:Date.now()});
    return advance("unconfirmed");
  }
  const wait=!r.ok&&refusal(r,method,{},Date.now(),header);
  if(wait){await save({...p,sending:false,verify:method==="getMyCommands",gate:wait,due:wait.until});await gate(wait);return;}
  if(method==="setMyCommands"){
    if(r.ok&&r.result===true)return save({...p,sending:false,verify:true,due:Date.now()});
    return advance("rejected_"+String(r.error_code??"unknown"));
  }
  return advance(r.ok&&Array.isArray(r.result)&&r.result.length===expected.length&&r.result.every((x:Data,i:number)=>x.command===expected[i].command&&x.description===expected[i].description)?"verified":"unconfirmed");
}
