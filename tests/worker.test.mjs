import test from 'node:test'
import assert from 'node:assert/strict'
import {runtime,request,until,sleep} from './runtime.mjs'
const failure={ok:false,error_code:403}
const rate=n=>({ok:false,error_code:429,parameters:{retry_after:n}})
test('workerd with real SQLite DO alarms and D1',async t=>{
 let mock,seq=0
 const {mf,calls,db,send,step,msg,click}=await runtime({respond:(m,p)=>mock?.(m,p)})
 t.after(()=>mf.dispose())
 const stats=()=>db.prepare('SELECT * FROM stats').first()
 const config=async()=>JSON.parse((await db.prepare('SELECT doc FROM config').first()).doc)
 const keys=p=>p.reply_markup?.inline_keyboard.flat()??[]
 const button=(r,a)=>keys(r.p).find(k=>k.callback_data?.endsWith('|'+a))?.callback_data
 const press=(r,a,method='editMessageText',uid=11)=>{
 const data=button(r,a);assert.ok(data,a+' missing from '+JSON.stringify(r.p));return step(click(r.id,data,uid),method)
 }
 const command=(c,uid=11)=>step(msg('/'+c,uid),'sendMessage')
 await t.test('HTTPS webhook method, secret, size and malformed body',async()=>{
 assert.equal(await send({}, {},'GET'),405)
 assert.equal(await send({}, {'X-Telegram-Bot-Api-Secret-Token':'test-secrex'}),403)
 assert.equal(await send({}),400)
 assert.equal(await send({x:'a'.repeat(65536)}),413)
 assert.equal(await send({update_id:1,chat_join_request:{}}),400)
 assert.equal(await send(request(1),{'Content-Type':'text/plain'}),415)
 })
 await t.test('unauthorized commands and inputs have no effects',async()=>{
 for(const c of ['stats','broadcast','pbroadcast','joinmessage','setstart','settings','cancel','commands','default','empty','anything'])assert.equal(await send(msg('/'+c,77)),200)
 assert.equal(calls.length,0)
 })
 await t.test('approval precedes welcome, duplicate suppressed, failed welcome does not alter counts',async()=>{
 await db.prepare('UPDATE config SET doc=?').bind(JSON.stringify({join:{text:'Hi {mention} {chat}'}})).run()
 mock=(m)=>m==='sendMessage'?failure:undefined
 const u=request(600)
 await Promise.all(Array.from({length:8},()=>send(u)))
 const w=await until(()=>calls.find(c=>c.method==='sendMessage'))
 assert.equal(w.p.chat_id,600+2**40);assert.equal(w.p.text,'Hi X Chat')
 assert.deepEqual(calls.map(c=>c.method),['approveChatJoinRequest','sendMessage'])
 assert.equal((await stats()).approved,1)
 mock=undefined
 })
 await t.test('permanent refusal and ambiguous approval never trigger a welcome',async()=>{
 const pos=calls.length
 mock=(_,p)=>p.user_id===601?failure:{ok:true,result:{}}
 await send(request(601));await send(request(602))
 await until(async()=> (await stats()).requests===3)
 assert.equal((await stats()).failed,1);assert.equal((await stats()).unresolved,1)
 assert.equal(calls.length,pos+2)
 mock=undefined
 })
 await t.test('real one-second alarm retries the same approval and counts once',async()=>{
 let n=0;mock=m=>m==='approveChatJoinRequest'&&!n++?rate(1):undefined
 await send(request(603))
 const events=()=>calls.filter(c=>c.p.user_id===603)
 await until(()=>events().length===2)
 assert.ok(events()[1].time-events()[0].time>=990)
 await until(async()=> (await stats()).approved===2)
 mock=undefined
 })
 await t.test('private start registry, stale button and public About / Back',async()=>{
 const u=msg('/start',73)
 const r=await step(u,'sendPhoto')
 await send(u)
 assert.equal(r.p.photo,'cached')
 const a=await step(click(r.id,'about:open',73,{photo:[{}]}),'editMessageCaption')
 assert.equal(a.id,r.id);assert.match(a.p.caption,/ABOUT JOINBOT/)
 const b=await step(click(r.id,'about:back',73,{photo:[{}]}),'editMessageCaption')
 assert.match(b.p.caption,/WELCOME TO JOINBOT/)
 const stale=await step(click(r.id,'about:back',73),'answerCallbackQuery')
 assert.equal(stale.p.show_alert,true)
 assert.equal((await stats()).starts,1)
 assert.equal((await db.prepare('select count(*) n from users').first()).n,1)
 })
 await t.test('direct roots, nested parent, forged cross-owner callback, stale action',async()=>{
 const r=await command('settings')
 assert.equal(keys(r.p).length,2)
 const bad=await step(click(r.id,button(r,'start'),22),'answerCallbackQuery')
 assert.equal(bad.p.show_alert,true)
 const a=await press(r,'start')
 assert.equal(a.id,r.id)
 const stale=await press(r,'start','answerCallbackQuery')
 assert.equal(stale.p.show_alert,true)
 const b=await press(a,'settings')
 assert.equal(b.id,r.id)
 const c=await press(b,'join')
 assert.equal((await press(c,'settings')).id,r.id)
 })
 await t.test('caption edit, separate prompts, show, UTF-16 styling, reset',async()=>{
 const root=await command('setstart')
 assert.ok(!button(root,'settings'))
 const a=await press(root,'caption')
 assert.ok((await press(a,'see','answerCallbackQuery')).p.text)
 const prompt=await press(a,'edit','sendMessage')
 assert.match(prompt.p.text,/^<i>/);assert.ok(!prompt.p.reply_markup)
 const retry=await step(msg('x'.repeat(1025)),'sendMessage')
 assert.match(retry.p.text,/1,024/)
 const saved=await step(msg('Hi {mention}',11,{entities:[{type:'bold',offset:0,length:12}]}),'editMessageText')
 const start=await step(msg('/start',73),'sendPhoto')
 assert.equal(start.p.caption,'Hi A😀')
 assert.equal(start.p.caption_entities[0].length,6)
 await press(saved,'reset')
 assert.ok(!(await config()).caption)
 })
 await t.test('media validation and reuse then removal',async()=>{
 const a=await press(await command('setstart'),'media')
 await press(a,'add','sendMessage')
 await step(msg('bad'),'sendMessage')
 const r=await step(msg(undefined,11,{animation:{file_id:'gif'}}),'editMessageText')
 assert.equal((await step(msg('/start',73),'sendAnimation')).p.animation,'gif')
 await press(r,'remove');assert.ok(!(await config()).media)
 })
 await t.test('button label and URL order, exact external labels and two rows, toggle off',async()=>{
 let r=await press(await command('setstart'),'buttons')
 for(let i=1;i<=4;i++){
 await press(r,'b'+i,'sendMessage')
 const label=msg(' MiXeD '+i)
 await step(label,'sendMessage')
 if(i===1)await step(msg('javascript:x'),'sendMessage')
 r=await step(msg('https://example.org/'+i),'editMessageText')
 }
 const p=await step(msg('/start',73),'sendPhoto')
 assert.deepEqual(p.p.reply_markup.inline_keyboard.map(r=>r.length),[2,2,1])
 assert.equal(keys(p.p)[0].text,' MiXeD 1')
 r=await press(r,'b1');assert.ok(!(await config()).b1)
 await press(await press(r,'start'),'toggle')
 })
 await t.test('join save, preview, scoped resets preserve About',async()=>{
 const a=await command('joinmessage')
 assert.ok(!button(a,'settings'))
 await press(a,'setJoin','sendMessage')
 const b=await step(msg('Custom {mention}'),'editMessageText')
 const p=await press(b,'preview','sendMessage')
 assert.equal(p.p.text,'Custom A😀')
 await command('default')
 assert.deepEqual(await config(),{about:false,join:{text:'Custom {mention}'}})
 await command('empty');assert.deepEqual(await config(),{about:false})
 })
 await t.test('owner commands and statistics',async()=>{
 assert.match((await command('commands')).p.text,/\/pbroadcast/)
 assert.match((await command('stats')).p.text,/Registered users/)
 })
 await t.test('pin retry never repeats copy and preserves markup',async()=>{
 let n=0;mock=m=>m==='pinChatMessage'&&!n++?rate(1):undefined
 await command('pbroadcast')
 const markup={inline_keyboard:[[{text:'Case',url:'https://example.org'}]]}
 const copy=await step(msg('Post',11,{reply_markup:markup}),'copyMessage')
 assert.deepEqual(copy.p.reply_markup,markup)
 await until(()=>calls.find(c=>c.p.text?.includes('Pinned 1')))
 assert.equal(calls.filter(c=>c.method==='copyMessage').length,1)
 assert.deepEqual(calls.filter(c=>c.method==='pinChatMessage').map(c=>c.p.message_id),[copy.id,copy.id])
 mock=undefined
 })
 await t.test('uncertain copy requires review, cancel closes without resuming',async()=>{
 mock=m=>m==='copyMessage'?{ok:true,result:{}}:undefined
 await command('broadcast')
 await step(msg('content'),'copyMessage')
 await until(()=>calls.find(c=>c.p.text?.includes('Broadcast review')))
 await command('cancel');mock=undefined
 await sleep(60)
 assert.equal(calls.filter(c=>c.method==='copyMessage').length,2)
 })
})

