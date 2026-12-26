import type { Data, Env } from "./ui";
import { Pause, refusal, scopes } from "./journal";
export const INFO_CRON = "30 18 * * *";
const day = (time: number) => new Date(time + 19800000).toISOString().slice(0, 10);
type Refresh = { day: string; due: number; gate?: Data; result?: Data; sending?: boolean };
export async function enqueueInfo(s: DurableObjectStorage, time: number, initialize = false) {
  const date = day(time);
  await s.transaction(async t => {
    const last = await t.get<string>("info:last");
    const pending = await t.get<Refresh>("info:pending");
    if ((!initialize && last && last >= date) || pending) return;
    await t.put("info:pending", { day: date, due: Date.now() });
    await t.setAlarm(Date.now());
  });
}
export async function refreshInfo(s: DurableObjectStorage, e: Env) {
  const p = await s.get<Refresh>("info:pending");
  if (!p) return;
  const fail=async(code:number)=>{
    await s.transaction(async t=>{
      const old=await t.get<Data>("info:failure");
      const count=Math.min(6,(old?.count??0)+1);
      await t.put("info:failure",{code,count,due:Date.now()+Math.min(60000,1000*2**count)});
      await t.delete("info:pending");
    });
    console.warn("Bot information refresh failed",{code});
  };
  // A crashed in-flight read is not repeated by the same daily trigger.
  if (p.sending && !p.result) { await fail(0); return; }
  if (p.result) {
    await e.DB.prepare("INSERT INTO bot_info(id,doc,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc,updated_at=excluded.updated_at").bind(JSON.stringify(p.result),Date.now()).run();
    await s.delete(["info:pending","info:failure"]);
    return;
  }
  const limits = e.ACTORS.getByName("limits");
  const gate = async (data: Data) => {
    const r = await limits.fetch("https://internal/limits", {method:"POST", body:JSON.stringify(data)});
    if (!r.ok) throw Error("Bot info rate gate unavailable");
    return Number(await r.text());
  };
  if (p.gate) {
    await gate(p.gate);
    delete p.gate;
    await s.put("info:pending", p);
  }
  const due = Math.max(p.due, await gate({keys:scopes("getMe")}));
  if (due > Date.now()) { await s.put("info:pending", {...p,due}); await s.setAlarm(due); return; }
  // Claim before sending: a lost result is not repeatedly fetched.
  await s.transaction(async t => {
    await t.put("info:last", p.day);
    await t.put("info:pending", {...p,sending:true});
  });
  let r: Data, header: string | null;
  try {
    const response = await fetch("https://api.telegram.org/bot" + e.BOT_TOKEN + "/getMe", {
      method:"POST", headers:{"Content-Type":"application/json"}, body:"{}",
      redirect:"manual", signal:AbortSignal.timeout(15000),
    });
    header = response.headers.get("Retry-After");
    r = await response.json<Data>();
    if (response.status === 429) r = {...r, ok:false,error_code:429};
    else if (!response.ok) r = {...r,ok:false};
  } catch { await fail(0); return; }
  const wait = !r.ok && refusal(r,"getMe",{},Date.now(),header);
  if (wait) {
    await s.transaction(async t => {
      await t.put("info:pending",{...p,due:wait.until,gate:wait});
      await t.setAlarm(wait.until);
    });
    await gate(wait);
    return;
  }
  const m = r.result;
  if (!r.ok || !m?.is_bot || !Number.isSafeInteger(m.id) || String(m.id) !== e.BOT_TOKEN.split(":")[0] || typeof m.username !== "string" || !m.username || typeof m.first_name !== "string" || !m.first_name) {
    await fail(Number.isSafeInteger(r.error_code)?r.error_code:0); return;
  }
  await s.put("info:pending", {...p,result:m});
  await e.DB.prepare("INSERT INTO bot_info(id,doc,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc,updated_at=excluded.updated_at").bind(JSON.stringify(m),Date.now()).run();
  await s.delete(["info:pending","info:failure"]);
}
export async function readBotInfo(e: Env) {
  const row = await e.DB.prepare("SELECT doc,updated_at FROM bot_info WHERE id=1").first<{doc:string;updated_at:number}>();
  if (!row) return null;
  let data:Data;
  try{data=JSON.parse(row.doc);}catch{return null;}
  if (!data || String(data.id) !== e.BOT_TOKEN.split(":")[0] || !data.username || !data.first_name) return null;
  return {data,updated_at:row.updated_at};
}
// Cache identity only, never a stale full environment. Coalesce cold reads.
type IdentityRow={data:Data;updated_at:number};
let cached:{db:D1Database;token:string;until:number;data:Data}|undefined;
let loading:{db:D1Database;token:string;promise:Promise<IdentityRow|null>}|undefined;
async function resolveIdentity(e:Env):Promise<IdentityRow|null>{
  let row:IdentityRow|null;
  try{row=await readBotInfo(e);}
  catch(err){if(e.BOT_USERNAME&&e.BOT_DISPLAY_NAME)return null;throw err;}
  if(row)return row;
  if(e.BOT_USERNAME&&e.BOT_DISPLAY_NAME)return null;
  const response=await e.ACTORS.getByName("bot-info").fetch("https://internal/info-init",{method:"POST",body:"{}"});
  if(!response.ok){
    const pending=await response.json<{due:number}>();
    throw new Pause(Math.max(Date.now(),Number.isFinite(pending.due)?pending.due:Date.now()+1000));
  }
  return response.json<IdentityRow>();
}
export async function withBotInfo(e:Env):Promise<Env>{
  const now=Date.now();
  if(cached&&cached.db===e.DB&&cached.token===e.BOT_TOKEN&&cached.until>now)
    return {...e,BOT_USERNAME:cached.data.username,BOT_DISPLAY_NAME:cached.data.first_name};
  if(!loading||loading.db!==e.DB||loading.token!==e.BOT_TOKEN){
    const promise=resolveIdentity(e);
    loading={db:e.DB,token:e.BOT_TOKEN,promise};
  }
  const active=loading;
  let row:IdentityRow|null;
  try{row=await active.promise;}finally{if(loading===active)loading=undefined;}
  if(!row)return e;
  cached={db:e.DB,token:e.BOT_TOKEN,until:day(row.updated_at)===day(now)?Math.floor((now+19800000)/86400000)*86400000+86400000-19800000:now+30000,data:row.data};
  return {...e,BOT_USERNAME:row.data.username,BOT_DISPLAY_NAME:row.data.first_name};
}
