import { DurableObject } from "cloudflare:workers";
import { cmd, owner, type Data, type Env } from "./ui";
import {route,isObject} from "./protocol";
export {route};
import { Journal, GateBatch, Pause, Review, CheckpointUncertain, type Job, cancelled } from "./journal";
import { join, handle, type Result } from "./handlers";
import { broadcast } from "./broadcast";
import { INFO_CRON, enqueueInfo, refreshInfo, readBotInfo } from "./bot-info";
import { enqueueActivation, runActivation } from "./activation";
import { enqueueMenus, runMenus } from "./menus";
const reply = (status = 200) => new Response(null, { status });
const ttl = 172800000;
const pad = (n: number) => String(n).padStart(16, "0");
function matches(value: string | null, expected: string | undefined) {
  if (!expected || expected.length < 32 || !value) return false;
  const enc = new TextEncoder(),
    a = enc.encode(expected),
    b = enc.encode(value);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}
export default {
  async scheduled(c: ScheduledController, e: Env) {
    if (e.ACTIVATION_CRON && c.cron === e.ACTIVATION_CRON && c.cron !== INFO_CRON) {
      const activation = await e.ACTORS.getByName("bot-activation").fetch("https://internal/activation",{method:"POST",body:"{}"});
      if (!activation.ok) throw Error("Could not schedule webhook activation");
      return;
    }
    if (c.cron !== INFO_CRON) return;
    const r = await e.ACTORS.getByName("bot-info").fetch("https://internal/info", {method:"POST",body:JSON.stringify({time:c.scheduledTime})});
    if (!r.ok) throw Error("Could not schedule bot information refresh");
  },
  async fetch(r: Request, e: Env) {
    const url = new URL(r.url);
    if (url.protocol !== "https:") return reply(404);
    const configured =
      typeof e.WEBHOOK_SECRET==="string" && /^[A-Za-z0-9_-]{32,256}$/.test(e.WEBHOOK_SECRET) &&
      typeof e.BOT_TOKEN==="string" && /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(e.BOT_TOKEN) &&
      typeof e.OWNER_IDS==="string" && e.OWNER_IDS.split(/[,;\s]+/).some(x=>/^[1-9]\d*$/.test(x)&&Number.isSafeInteger(Number(x)));
    if (url.pathname === "/health" && r.method === "GET") {
      if (!configured) return reply(503);
      try {
        return reply(
          (await e.DB.prepare("SELECT rev FROM config WHERE id=1").first())
            ? 200
            : 503,
        );
      } catch {
        return reply(503);
      }
    }
    if (url.pathname === "/ready" && r.method === "GET") {
      if(!configured)return reply(503);
      try{
        const row=await e.DB.prepare("SELECT (SELECT rev FROM config WHERE id=1) AS rev,(SELECT status FROM bot_activation WHERE id=1) AS activation,(SELECT json_extract(doc,'$.id') FROM bot_info WHERE id=1) AS bot").first<{rev:number|null;activation:string|null;bot:number|null}>();
        return reply(row&&row.rev!==null&&row.activation==="registered"&&String(row.bot)===e.BOT_TOKEN.split(":")[0]?200:503);
      }catch{return reply(503);}
    }
    if (url.pathname === "/initialize" && r.method === "POST") {
      if (e.RECOVERY_SECRET === e.WEBHOOK_SECRET || !matches(r.headers.get("X-Recovery-Secret"), e.RECOVERY_SECRET)) return reply(403);
      const initialized = await e.ACTORS.getByName("bot-info").fetch("https://internal/info-init", {method:"POST",body:"{}"});
      return reply(initialized.ok ? 200 : 503);
    }
    const recovery = url.pathname === "/recover";
    if (url.pathname !== "/telegram" && !recovery) return reply(404);
    if (r.method !== "POST") return reply(405);
    if (!configured) {
      console.error("Webhook configuration incomplete (required bindings missing).");
      return reply(503);
    }
    if (recovery) {
      if (
        e.RECOVERY_SECRET === e.WEBHOOK_SECRET ||
        !matches(r.headers.get("X-Recovery-Secret"), e.RECOVERY_SECRET)
      )
        return reply(403);
    } else if (
      !matches(
        r.headers.get("X-Telegram-Bot-Api-Secret-Token"),
        e.WEBHOOK_SECRET,
      )
    )
      return reply(403);
    if (!/^application\/json\b/i.test(r.headers.get("Content-Type") || ""))
      return reply(415);
    let u: Data;
    try {
      const reader = r.body?.getReader();
      if (!reader) return reply(400);
      let count = 0;
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        count += value.length;
        if (count > 65536) {
          await reader.cancel();
          return reply(413);
        }
        chunks.push(value);
      }
      const decoded:unknown = JSON.parse(await new Blob(chunks).text());
      if(!isObject(decoded))return reply(400);
      u=decoded;
    } catch {
      return reply(400);
    }
    if (recovery) {
      const target = u?.target;
      if (
        typeof target !== "string" ||
        !/^(limits|bot-info|bot-activation|user:[1-9][0-9]{0,18}|join:([0-9]|[12][0-9]|3[01]))$/.test(
          target,
        )
      )
        return reply(400);
      try {
        return await (target.startsWith("join:") ? e.JOINS : e.ACTORS)
          .getByName(target)
          .fetch("https://internal/repair", { method: "POST" });
      } catch {
        return reply(503);
      }
    }
    const name = route(u);
    if (!name) return reply(400);
    if (name === "ignore") return reply();
    if (
      u.message &&
      !owner(e, u.message.from.id) &&
      cmd(u.message) !== "/start"
    )
      return reply();
    try {
      const accepted = await (u.chat_join_request ? e.JOINS : e.ACTORS)
        .getByName(name)
        .fetch("https://internal/accept", {
          method: "POST",
          body: JSON.stringify(u),
        });
      if (accepted.ok && u.message && owner(e,u.message.from.id) && ["/commands","/start"].includes(cmd(u.message))) {
        try { await e.ACTORS.getByName("bot-activation").fetch("https://internal/activation",{method:"POST",body:JSON.stringify({owner:String(u.message.from.id)})}); }
        catch { console.error("Command menu setup could not be queued"); }
      }
      return accepted;
    } catch {
      return reply(503);
    }
  },
};
type Store = DurableObjectStorage | DurableObjectTransaction;
async function first(s: Store, prefix: string) {
  return (await s.list<Job>({ prefix, limit: 1 })).entries().next().value;
}
async function wake(t: Store, due: number) {
  const alarm = await t.getAlarm();
  if (!alarm || due < alarm) await t.setAlarm(due);
}
// Operator-only wakeup. No stored update, cancelled job or review is rewritten.
async function repair(s: DurableObjectStorage) {
  const queued = (await s.get<number>("size")) ?? 0;
  const running = await s.get<Job>("broadcast");
  const reviews = await s.list<Data>({ prefix: "review:", limit: 20 });
  const alarm = await s.getAlarm();
  if (
    queued ||
    (running && !running.update.reported) ||
    (await first(s, "limit:")) ||
    (await first(s, "gc:")) ||
    (await first(s, "due:")) ||
    (await s.get("info:pending")) ||
    (await s.get("activation:pending")) ||
    (await s.get("menu:pending")) ||
    (await first(s, "expire:")) ||
    (await s.get("active")) ||
    (await s.get<Data>("ui"))?.expires
  )
    await wake(s, Date.now());
  return Response.json(
    {
      queued,
      alarm,
      broadcast: running?.update.state,
      reviews: [...reviews.values()],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
export class Actor extends DurableObject<Env> {
  get s() {
    return this.ctx.storage;
  }
  private infoRun?: Promise<void>;
  private initRun?:Promise<{status:number;data:Data}>;
  private runInfo() {
    if (!this.infoRun) this.infoRun = refreshInfo(this.s, this.env).finally(() => { this.infoRun = undefined; });
    return this.infoRun;
  }
  private async initializeInfo():Promise<{status:number;data:Data}> {
    let row=await readBotInfo(this.env);
    if(row)return {status:200,data:row};
    if(this.infoRun){await this.infoRun;row=await readBotInfo(this.env);if(row)return {status:200,data:row};}
    const failure=await this.s.get<Data>("info:failure");
    if(failure && failure.due>Date.now())return {status:503,data:{due:failure.due,pending:false}};
    await enqueueInfo(this.s,Date.now(),true);
    await this.runInfo();
    row=await readBotInfo(this.env);
    if(row)return {status:200,data:row};
    const pending=await this.s.get<{due:number}>("info:pending");
    const retry=await this.s.get<Data>("info:failure");
    return {status:503,data:{due:pending?.due??retry?.due??Date.now()+1000,pending:!!pending}};
  }
  async fetch(r: Request) {
    if (new URL(r.url).pathname === "/repair") return repair(this.ctx.storage);
    const u = await r.json<Data>();
    if (new URL(r.url).pathname === "/activation") {
      if (await this.s.get("activation:done") === "registered" || (u.owner && owner(this.env,Number(u.owner)))) await enqueueMenus(this.s,this.env,u.owner);
      else await enqueueActivation(this.s);
      return reply();
    }
    if (new URL(r.url).pathname === "/info") {
      await enqueueInfo(this.s, u.time);
      return reply();
    }
    if (new URL(r.url).pathname === "/info-init") {
      if(!this.initRun)this.initRun=this.initializeInfo().finally(()=>{this.initRun=undefined;});
      const result=await this.initRun;
      return Response.json(result.data,{status:result.status});
    }
    if (new URL(r.url).pathname === "/limits") {
      if (Array.isArray(u.checks)) {
        const checks=u.checks as string[][];
        if(!checks.length||checks.length>8||checks.some(k=>!Array.isArray(k)||k.length>4||k.some(x=>typeof x!=="string"||x.length>100)))return reply(400);
        const map=await this.s.get<number>([...new Set(checks.flat())]);
        return Response.json(checks.map(keys=>Math.max(0,...keys.map(k=>map.get(k)??0))));
      }
      if (u.keys) {
        if(!Array.isArray(u.keys)||u.keys.length<1||u.keys.length>4||u.keys.some((k:unknown)=>typeof k!=="string"||k.length>100))return reply(400);
        const map = await this.s.get<number>(u.keys as string[]);
        return new Response(String(Math.max(0, ...map.values())));
      }
      if(typeof u.key!=="string"||!u.key||u.key.length>100||!Number.isSafeInteger(u.until)||u.until<0)return reply(400);
      await this.s.transaction(async (t) => {
        const prior=(await t.get<number>(u.key))??0;
        const until=Math.max(u.until,prior);
        if(until===prior){await wake(t,until);return;}
        if(prior)await t.delete("limit:"+pad(prior)+":"+u.key);
        await t.put({[u.key]:until,["limit:"+pad(until)+":"+u.key]:until});
        await wake(t, until);
      });
      return reply();
    }
    if(!route(u)?.startsWith("user:"))return reply(400);
    const uid = (u.callback_query ?? u.message).from.id,
      at = Date.now(),
      n = u.update_id;
    // A single active receipt protects replay order across restarts. Later
    // arrivals are sorted within the unclaimed queue.
    const k = "q:" + pad(n);
    const cancel =
      owner(this.env, uid) && u.message && cmd(u.message) === "/cancel";
    return this.s.transaction(async (t) => {
      if (await t.get("seen:" + n)) {
        if (await t.get(k)) await wake(t, at);
        return reply();
      }
      const size = (await t.get<number>("size")) ?? 0;
      if ((size >= 256 && !cancel) || size >= 257) return reply(503);
      if (cancel) {
        const old = await t.get<Data>("cancel");
        if (!old || old.id < n || at - old.at > 604800000) {
          await t.put("cancel", { id: n, at });
          u.stopped = !!(await t.get("broadcast"));
        }
      }
      const job: Job = { id: n, uid, at, due: at, update: u, steps: {} };
      await t.put({ [k]: job, ["seen:" + n]: true, size: size + 1 });
      await wake(t, at);
      return reply();
    });
  }
  async alarm() {
    try {
      if (await this.s.get("activation:pending")) { await runActivation(this.s,this.env); return; }
      if (await this.s.get("menu:pending")) { await runMenus(this.s,this.env); return; }
      if (await this.s.get("info:pending")) { await this.runInfo(); return; }
      await this.tick();
    } catch {
      console.error("Actor storage or execution failure. Retrying checkpoint.");
      await wake(this.s, Date.now() + 5000);
    }
  }
  async tick() {
    const s = this.s,
      now = Date.now();
    const limits = await s.list<number>({ prefix: "limit:", limit: 32 });
    if (limits.size) {
      await s.transaction(async t=>{
        const due=[...limits].filter(([,v])=>v<=now);
        const keys=due.map(([k])=>k.slice(23));
        if(!keys.length)return;
        const current=await t.get<number>(keys);
        const remove=due.flatMap(([k,v])=>current.get(k.slice(23))===v?[k,k.slice(23)]:[k]);
        await t.delete(remove);
      });
      const next = await first(s, "limit:");
      if (next) await wake(s, Number(next[0].slice(6, 22)));
      return;
    }
    const expired = await s.list<number | string>({
      prefix: "expire:",
      limit: 32,
    });
    const remove: string[] = [];
    for (const [k, v] of expired) {
      if (Number(k.slice(7, 23)) > now) break;
      remove.push(k, typeof v === "string" ? v : "seen:" + v);
    }
    if (remove.length) await s.delete(remove);
    const ui = (await s.get<Data>("ui")) ?? {};
    let active=await s.get<string>("active");
    let head=active?([active,await s.get<Job>(active)] as const):await first(s,"q:");
    if(active&&!head?.[1]){
      // A dangling pointer must not permanently block later valid receipts.
      await s.transaction(async t=>{
        await t.put("review:missing-active:"+String(active),{key:active,at:now,reason:"missing-checkpoint"});
        await t.delete("active");
      });
      active=undefined;
      head=await first(s,"q:");
    }
    const b = await s.get<Job>("broadcast");
    const stop = b && (!owner(this.env, b.uid) || (await cancelled(s, b)));
    if (b && stop) await this.execute("broadcast", b, ui);
    else if (head?.[1] && head[1].due <= now) {
      if (!active) await s.put("active", head[0]);
      await this.execute(head[0], head[1], ui);
    } else if (b && b.due <= now && !b.update.reported)
      await this.execute("broadcast", b, ui);
    else if (!head && ui.expires && ui.expires <= now) {
      const j: Job = {
        uid: ui.uid,
        id: -ui.mid,
        at: now,
        due: now,
        steps: {},
        update: { expire: ui.expires },
      };
      await s.transaction(async (t) => {
        await t.put({ timeout: j, active: "timeout" });
        await wake(t, now);
      });
    }
    await s.transaction(async (t) => {
      const active = await t.get<string>("active");
      const h = active ? await t.get<Job>(active) : (await first(t, "q:"))?.[1];
      const b = await t.get<Job>("broadcast"),
        exp = await first(t, "expire:");
      const due = Math.min(
        h?.due ?? Infinity,
        b && !b.update.reported ? b.due : Infinity,
        exp ? Number(exp[0].slice(7, 23)) : Infinity,
        h ? Infinity : ((await t.get<Data>("ui"))?.expires ?? Infinity),
      );
      if (Number.isFinite(due)) await wake(t, Math.max(due, Date.now()));
    });
  }
  async execute(key: string, j: Job, ui: Data) {
    const s = this.s,
      x = new Journal(this.env, s, key, j);
    let result: Result = {};
    try {
      await x.publish();
      if (key === "broadcast") {
        if (await broadcast(x)) {
          const { state, delivered, failed, pinned, pinFailed,unresolved,pinUnresolved } = j.update;
          await s.transaction(async (t) => {
            await t.put("last", {
              state,
              delivered,
              failed,
              pinned,
              pinFailed,unresolved,pinUnresolved,
            });
            await t.delete(key);
          });
        } else await x.save();
        return;
      }
      {
        const last = await s.get<Data>("lastInput");
        if (last && j.id >= 0 && last.id > j.id && j.at - last.at < 604800000)
          throw new Review();
        result = await handle(x, ui);
      }
      if ("effect" in j.steps)
        await this.env.DB.prepare("DELETE FROM effects WHERE id=?")
          .bind(j.id)
          .run();
    } catch (err) {
      if(err instanceof CheckpointUncertain)throw err;
      if (err instanceof Pause) {
        j.due = err.until;
        await x.save();
        return;
      }
      if (!(err instanceof Review)) {
        j.failures = (j.failures ?? 0) + 1;
        if (!(err instanceof TypeError) || j.failures < 3) {
          j.due =
            Date.now() + Math.min(60000, 1000 * 2 ** Math.min(j.failures, 6));
          await x.save();
          return;
        }
      }
      await s.put("review:" + j.id, {
        id: j.id,
        source: j.update.message?.message_id,
        flight: j.flight,
        at: j.at,
      });
      if (key === "broadcast") {
        j.update.state = "review";
        j.update.reported = true;
        await x.save();
        return;
      }
    }
    await s.transaction(async (t) => {
      if (result.ui) await t.put("ui", { ...result.ui, uid: j.uid });
      if (result.broadcast) await t.put("broadcast", result.broadcast);
      if (key !== "timeout") {
        {
          const last = await t.get<Data>("lastInput");
          if (!last || last.id < j.id || j.at - last.at >= 604800000)
            await t.put("lastInput", { id: j.id, at: j.at });
        }
        await t.put("expire:" + pad(Date.now() + ttl) + ":" + j.id, j.id);
        await t.put("size", ((await t.get<number>("size")) ?? 1) - 1);
      }
      await t.delete([key, "active"]);
    });
  }
}

// A bounded, due-ordered queue per shard. A separate receipt key survives
// deadline moves and prevents competing webhook deliveries from enqueuing twice.
// Six fresh jobs per alarm; checkpointed jobs may cost fewer subrequests.
const JOIN_ALARM_BATCH = 8;
function joinCost(j:Job) {
  const gate=j.gate?1:0;
  if(("account" in j.steps && !j.steps.account) || j.steps.welcome)return 1+gate;
  return (j.steps.approve?6:8)+gate;
}
const ready = (j: Job) => "due:" + pad(j.due) + ":" + pad(j.id);
export class Join extends DurableObject<Env> {
  async fetch(r: Request) {
    if (new URL(r.url).pathname === "/repair") return repair(this.ctx.storage);
    const u = await r.json<Data>();
    if(!route(u)?.startsWith("join:"))return reply(400);
    const a = u.chat_join_request,
      at = Date.now();
    const { id, first_name, last_name, username, is_bot } = a.from;
    const chat = {
      id: a.chat.id,
      title: a.chat.title,
      username: a.chat.username,
    };
    const update = {
      chat_join_request: {
        from: { id, first_name, last_name, username, is_bot },
        chat,
        user_chat_id: a.user_chat_id,
      },
    };
    const job: Job = {
      id: u.update_id,
      uid: id,
      at,
      due: at,
      update,
      steps: {},
    };
    return this.ctx.storage.transaction(async (t) => {
      if (await t.get("seen:" + job.id)) {
        if (!(await t.getAlarm()) && (await first(t, "due:")))
          await wake(t, at);
        return reply();
      }
      const size = (await t.get<number>("size")) ?? 0;
      if (size >= 512) return reply(503);
      await t.put({
        [ready(job)]: job,
        ["seen:" + job.id]: true,
        size: size + 1,
      });
      await wake(t, at);
      return reply();
    });
  }
  async alarm() {
    const s = this.ctx.storage;
    try {
      const now = Date.now();
      const pending = await s.list<Job>({
        prefix: "due:",
        end: "due:" + pad(now + 1),
        limit: JOIN_ALARM_BATCH,
      });
      let budget=48;
      const selected:[string,Job][]=[];
      for(const entry of pending){
        const cost=joinCost(entry[1]);
        if(cost>budget)break;
        selected.push(entry);budget-=cost;
      }
      const gate=new GateBatch(this.env),completed=new Map<string,Job>();
      // Keep each intent/result checkpoint; combine safe final SQL cleanup.
      const settled=await Promise.allSettled(selected.map(([k,j])=>this.process(k,j,gate,completed)));
      if(completed.size){
        const ids=[...completed.values()].map(j=>j.id);
        await this.env.DB.prepare("DELETE FROM effects WHERE id IN ("+ids.map(()=>"?").join(",")+")").bind(...ids).run();
        const until=Date.now()+ttl;
        await s.transaction(async t=>{
          const size=(await t.get<number>("size"))??completed.size;
          await t.delete([...completed.keys()]);
          await t.put({size:Math.max(0,size-completed.size),...Object.fromEntries(ids.map(id=>["gc:"+pad(until)+":"+id,id]))});
        });
      }
      if(settled.some(v=>v.status==="rejected"))throw Error();
      const expired = await s.list<number>({
        prefix: "gc:",
        end: "gc:" + pad(now + 1),
        limit: 32,
      });
      if (expired.size)
        await s.delete(
          [...expired].flatMap(([key, id]) => [key, "seen:" + id]),
        );
      await s.transaction(async (t) => {
        const a = await first(t, "due:"),
          b = await first(t, "gc:");
        const due = Math.min(
          a ? Number(a[0].slice(4, 20)) : Infinity,
          b ? Number(b[0].slice(3, 19)) : Infinity,
        );
        if (Number.isFinite(due)) await wake(t, Math.max(Date.now(), due));
      });
    } catch {
      console.error("Join checkpoint unavailable");
      await wake(s, Date.now() + 5000);
    }
  }
  async process(key: string, j: Job, gate?:GateBatch, completed?:Map<string,Job>) {
    const s = this.ctx.storage,
      x = new Journal(this.env, s, key, j,gate);
    try {
      await x.publish();
      if (j.due > Date.now()) throw new Pause(j.due);
      await join(x);
      if(completed){completed.set(key,j);return;}
      await this.env.DB.prepare("DELETE FROM effects WHERE id=?")
        .bind(j.id)
        .run();
    } catch (err) {
      if (err instanceof Pause) j.due = err.until;
      else {
        j.failures = (j.failures ?? 0) + 1;
        j.due =
          Date.now() + Math.min(60000, 1000 * 2 ** Math.min(j.failures, 6));
      }
      await s.transaction(async (t) => {
        await t.delete(key);
        await t.put(ready(j), j);
        await wake(t, j.due);
      });
      return;
    }
    const until = Date.now() + ttl;
    await s.transaction(async (t) => {
      await t.delete(key);
      await t.put({
        size: ((await t.get<number>("size")) ?? 1) - 1,
        ["gc:" + pad(until) + ":" + j.id]: j.id,
      });
    });
  }
}
