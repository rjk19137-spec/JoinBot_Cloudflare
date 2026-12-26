import type {Data,Env} from './ui'
export class Pause {constructor(public until:number){}}
export class Review {}
export type Job={id:number,uid:number,due:number,at:number,update:Data,steps:Data,flight?:Data,review?:Data,gate?:Data,failures?:number}
export function scopes(method:string,chat?:string){
 const keys=['bot',method]
 if(/^(send|copy|editMessage|pin)/.test(method))keys.push('messages')
 if(chat)keys.push('chat:'+chat)
 return keys
}
export function refusal(r:Data,method:string,p:Data,now:number){
 const x=r.parameters||{},n=x.retry_after
 if(!Number.isSafeInteger(n)||n<=0||!Number.isSafeInteger(now+n*1000))return
 const scope=x.scope??x.retry_scope??r.scope
 const key=scope==='global'||scope==='bot'||x.global?'bot':scope==='chat'&&p.chat_id?'chat:'+p.chat_id:scope==='method'?method:scopes(method).at(-1)
 return {key,until:now+n*1000}
}
export class Journal{
 calls=0
 constructor(public e:Env,public s:DurableObjectStorage,public key:string,public j:Job){}
 save(){return this.s.put(this.key,this.j)}
 async once<T>(key:string,fn:()=>Promise<T>):Promise<T>{
 if(!(key in this.j.steps)){
 this.j.steps[key]=await fn()
 await this.save()
 }
 return this.j.steps[key]
 }
 async config(){
 return this.once('config',async()=>{
 const row=await this.e.DB.prepare('SELECT rev,doc FROM config WHERE id=1').first<{rev:number,doc:string}>()
 if(!row)throw Error()
 return {rev:row.rev,c:JSON.parse(row.doc)}
 })
 }
 async effect(kind:string,doc?:Data,rev?:number){
 return this.once('effect',async()=>{
 const db=this.e.DB
 const [_,r]=await db.batch<Data>([db.prepare('INSERT OR IGNORE INTO effects(id,kind,uid,patch,expected) VALUES(?,?,?,?,?)').bind(this.j.id,kind,String(this.j.uid),doc?JSON.stringify(doc):null,rev??null),db.prepare('SELECT applied FROM effects WHERE id=?').bind(this.j.id)])
 return kind!=='save'||r.results[0]?.applied===1
 })
 }
 async gate(data:Data){
 const stub=this.e.ACTORS.getByName('limits')
 const r=await stub.fetch('https://internal/limits',{method:'POST',body:JSON.stringify(data)})
 if(!r.ok)throw Error()
 return Number(await r.text())
 }
 async publish(){
 if(this.j.gate){await this.gate(this.j.gate);delete this.j.gate;await this.save()}
 }
 async tg(key:string,method:string,p:Data):Promise<Data>{
 const j=this.j
 if(j.steps[key])return j.steps[key]
 if(j.flight){
 if(j.flight.key!==key)throw new Review()
 return this.record(key,{unknown:true})
 }
 if(++this.calls>8)throw new Pause(Date.now())
 const due=await this.gate({keys:scopes(method,p.chat_id)})
 if(due>Date.now())throw new Pause(due)
 if(this.key==='broadcast'&&await cancelled(this.s,j))throw new Pause(Date.now())
 j.flight={key,method,chat:p.chat_id,message:p.message_id,time:Date.now()}
 await this.save()
 let r:Data
 try{
 const response=await fetch('https://api.telegram.org/bot'+this.e.BOT_TOKEN+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(p),redirect:'manual',signal:AbortSignal.timeout(15000)})
 r=await response.json<Data>()
 if(!r||typeof r.ok!=='boolean')throw Error()
 }catch{return this.record(key,{unknown:true})}
 const gate=!r.ok&&refusal(r,method,p,Date.now())
 if(gate){
 delete j.flight;j.gate=gate;j.due=gate.until
 await this.save();await this.publish()
 throw new Pause(gate.until)
 }
 const description=String(r.description||'')
 if(!r.ok&&/message is not modified/i.test(description)&&method.startsWith('edit'))return this.record(key,{ok:true,mid:p.message_id})
 if(!r.ok&&(![400,403].includes(r.error_code)))return this.record(key,{unknown:true})
 const mid=r.result?.message_id
 if(r.ok&&(/^(send|copy)/.test(method)?!Number.isSafeInteger(mid):!method.startsWith('edit')&&r.result!==true))return this.record(key,{unknown:true})
 return this.record(key,{ok:r.ok,mid,replace:r.error_code===400&&/message to edit not found|message can't be edited|message can not be edited/i.test(description)})
 }
 async record(key:string,result:Data){
 if(result.unknown){
 this.j.review=this.j.flight
 await this.s.put('review:'+this.j.id+':'+key,{...this.j.flight,id:this.j.id,source:this.j.update.source,copied:this.j.update.copied})
 }
 delete this.j.flight;this.j.steps[key]=result
 await this.save()
 return result
 }
}
export async function cancelled(s:DurableObjectStorage,j:Job){
 const mark=await s.get<Data>('cancel')
 return !!mark&&mark.at>=j.at&&mark.id>=j.id
}
