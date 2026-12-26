import type { Data, Env } from "./ui";
import { refusal, scopes } from "./journal";
import { enqueueMenus } from "./menus";
export const activationURL = "https://joinbot.wake33029.workers.dev/telegram";
type Activation = { phase: string; due: number; gate?: Data; sending?: boolean; confirmed?: boolean };
export async function enqueueActivation(s: DurableObjectStorage) {
  await s.transaction(async t => {
    if (await t.get("activation:done") || await t.get("activation:pending")) return;
    await t.put("activation:pending", {phase:"identity",due:Date.now()});
    await t.setAlarm(Date.now());
  });
}
export async function runActivation(s: DurableObjectStorage,e: Env) {
  const p = await s.get<Activation>("activation:pending");
  if (!p) return;
  async function finish(status: string) {
    await e.DB.prepare("INSERT INTO bot_activation(id,status,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at").bind(status,Date.now()).run();
    await s.transaction(async t => {
      await t.put("activation:done",status);
      await t.delete("activation:pending");
    });
    console.info("Webhook activation: " + status);
    if(status==="registered")await enqueueMenus(s,e);
  }
  if (!e.BOT_TOKEN || !e.OWNER_IDS || !e.WEBHOOK_SECRET || e.WEBHOOK_SECRET.length < 32) return finish("configuration_missing");
  if (p.due > Date.now()) { await s.setAlarm(p.due); return; }
  async function next(phase: string, due = Date.now(), extra: Data = {}) {
    await s.transaction(async t => {
      await t.put("activation:pending",{phase,due,...extra});
      await t.setAlarm(due);
    });
  }
  if (p.phase === "identity") {
    const r = await e.ACTORS.getByName("bot-info").fetch("https://internal/info-init",{method:"POST",body:"{}"});
    if (!r.ok) {
      const x = await r.json<Data>();
      if (x.pending && Number.isFinite(x.due)) return next("identity",Math.max(Date.now(),x.due));
      return finish("identity_unconfirmed");
    }
    return next("inspect");
  }
  if (p.phase === "set" && p.sending) return next("verify");
  const method = p.phase === "set" ? "setWebhook" : "getWebhookInfo";
  const limits = e.ACTORS.getByName("limits");
  const gate = async (data: Data) => {
    const r = await limits.fetch("https://internal/limits",{method:"POST",body:JSON.stringify(data)});
    if (!r.ok) throw Error("Activation rate gate unavailable");
    return Number(await r.text());
  };
  if (p.gate) { await gate(p.gate); delete p.gate; await s.put("activation:pending",p); }
  const due = await gate({keys:scopes(method)});
  if (due > Date.now()) return next(p.phase,due,{confirmed:p.confirmed});
  if (method === "setWebhook") await s.put("activation:pending",{...p,sending:true});
  let r: Data, header: string | null;
  try {
    const response = await fetch("https://api.telegram.org/bot"+e.BOT_TOKEN+"/"+method,{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify(method === "setWebhook" ? {url:activationURL,secret_token:e.WEBHOOK_SECRET,drop_pending_updates:false,allowed_updates:["chat_join_request","message","callback_query"]} : {}),
      redirect:"manual",signal:AbortSignal.timeout(15000)
    });
    header = response.headers.get("Retry-After");
    r = await response.json<Data>();
    if (response.status === 429) r = {...r,ok:false,error_code:429};
    else if (!response.ok) r = {...r,ok:false};
  } catch {
    return method === "setWebhook" ? next("verify") : finish("telegram_unreachable");
  }
  const wait = !r.ok && refusal(r,method,{},Date.now(),header);
  if (wait) {
    await next(p.phase,wait.until,{gate:wait,confirmed:p.confirmed});
    await gate(wait);
    return;
  }
  if (method === "setWebhook") return next("verify",Date.now(),{confirmed:r.ok===true&&r.result===true});
  if (!r.ok || typeof r.result?.url !== "string") return finish("webhook_status_unconfirmed");
  if (p.phase === "verify") return finish(r.result.url === activationURL ? (p.confirmed ? "registered" : "url_matches_secret_unconfirmed") : "registration_unconfirmed");
  if (r.result.url && r.result.url !== activationURL) return finish("different_existing_webhook_preserved");
  return next("set");
}
