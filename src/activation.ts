import type { Data, Env } from "./ui";
import {
  telegramRequest,
  rateGate,
  type TelegramReply,
  type GateQuery,
  type GateUpdate,
} from "./telegram";
import { isObject } from "./protocol";
import { refusal, scopes } from "./journal";
import { enqueueMenus } from "./menus";
export function webhookTarget(value?: string) {
  if (!value || !/^https:\/\/[a-z0-9.-]+\/telegram$/.test(value)) return;
  try {
    if (new URL(value).href === value) return value;
  } catch {
    return;
  }
}
// Only after Telegram explicitly rejects DNS resolution. The webhook URL
// stays unchanged so Telegram still validates TLS for the Worker hostname.
async function workerAddress(target: string, resolver: string) {
  const { hostname } = new URL(target);
  if (!hostname.endsWith(".workers.dev")) return;
  try {
    const url = resolver + "?type=A&name=" + hostname;
    const response = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      console.warn("DNS lookup HTTP " + response.status);
      return;
    }
    const dns = await response.json<Data>();
    if (dns.Status !== 0 || !Array.isArray(dns.Answer)) {
      console.warn("DNS lookup result " + Number(dns.Status));
      return;
    }
    const names = new Set([hostname]);
    for (const record of dns.Answer) {
      if (record.type === 5 && names.has(record.name.replace(/\.$/, "")))
        names.add(record.data.replace(/\.$/, ""));
    }
    return dns.Answer.find(
      (record: Data) =>
        record.type === 1 &&
        names.has(record.name?.replace(/\.$/, "")) &&
        /^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(record.data),
    )?.data as string | undefined;
  } catch {
    console.warn("DNS lookup failed");
    return;
  }
}
type Activation = {
  phase: string;
  due: number;
  gate?: GateUpdate;
  sending?: boolean;
  confirmed?: boolean;
  failure?: string;
  address?: string;
};
export async function enqueueActivation(s: DurableObjectStorage, id?: string) {
  await s.transaction(async (t) => {
    if (await t.get("activation:pending")) return;
    if (id) {
      if ((await t.get("activation:id")) === id) return;
      await t.put("activation:id", id);
      await t.delete("activation:done");
    } else if (await t.get("activation:done")) return;
    await t.put("activation:pending", { phase: "identity", due: Date.now() });
    await t.setAlarm(Date.now());
  });
}
export async function runActivation(s: DurableObjectStorage, e: Env) {
  const p = await s.get<Activation>("activation:pending");
  if (!p) return;
  async function finish(status: string) {
    await e.DB.prepare(
      "INSERT INTO bot_activation(id,status,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,updated_at=excluded.updated_at",
    )
      .bind(status, Date.now())
      .run();
    await s.transaction(async (t) => {
      await t.put("activation:done", status);
      await t.delete("activation:pending");
    });
    console.info("Webhook activation: " + status);
    if (status === "registered") await enqueueMenus(s, e);
  }
  const activationURL = webhookTarget(e.WEBHOOK_URL);
  if (
    !activationURL ||
    !e.BOT_TOKEN ||
    !e.OWNER_IDS ||
    !e.WEBHOOK_SECRET ||
    !/^[A-Za-z0-9_-]{32,256}$/.test(e.WEBHOOK_SECRET)
  )
    return finish("configuration_missing");
  if (p.due > Date.now()) {
    await s.setAlarm(p.due);
    return;
  }
  async function next(phase: string, due = Date.now(), extra: Data = {}) {
    await s.transaction(async (t) => {
      await t.put("activation:pending", { phase, due, ...extra });
      await t.setAlarm(due);
    });
  }
  if (p.phase === "identity") {
    const r = await e.ACTORS.getByName("bot-info").fetch(
      "https://internal/info-init",
      { method: "POST", body: "{}" },
    );
    if (!r.ok) {
      const x = await r.json<Data>();
      if (x.pending && Number.isFinite(x.due))
        return next("identity", Math.max(Date.now(), x.due));
      return finish("identity_unconfirmed");
    }
    return next("inspect");
  }
  if (p.phase === "set" && p.sending) return next("verify");
  const method = p.phase === "set" ? "setWebhook" : "getWebhookInfo";
  const gate = (data: GateQuery | GateUpdate) => rateGate(e, data);
  if (p.gate) {
    await gate(p.gate);
    delete p.gate;
    await s.put("activation:pending", p);
  }
  const due = await gate({ keys: scopes(method) });
  if (due > Date.now())
    return next(p.phase, due, {
      confirmed: p.confirmed,
      failure: p.failure,
      address: p.address,
    });
  if (method === "setWebhook")
    await s.put("activation:pending", { ...p, sending: true });
  let r: TelegramReply, header: string | null;
  try {
    ({ reply: r, header } = await telegramRequest(
      e,
      method,
      method === "setWebhook"
        ? {
            url: activationURL,
            ip_address: p.address,
            secret_token: e.WEBHOOK_SECRET,
            drop_pending_updates: false,
            allowed_updates: ["chat_join_request", "message", "callback_query"],
          }
        : {},
    ));
  } catch {
    return method === "setWebhook"
      ? next("verify")
      : finish("telegram_unreachable");
  }
  const wait = !r.ok && refusal(r, method, {}, Date.now(), header);
  if (wait) {
    await next(p.phase, wait.until, {
      gate: wait,
      address: p.address,
      confirmed: p.confirmed,
      failure: p.failure,
    });
    await gate(wait);
    return;
  }
  if (
    method === "setWebhook" &&
    !p.address &&
    r.error_code === 400 &&
    /resolve host|dns/i.test(r.description ?? "")
  ) {
    const resolver = "https://cloudflare-dns.com/dns-query";
    const address =
      (await workerAddress(activationURL, resolver)) ??
      (await workerAddress(activationURL, "https://dns.google/resolve"));
    if (address) return next("set", Date.now() + 1000, { address });
    return finish("worker_dns_unavailable");
  }
  if (method === "setWebhook")
    return next("verify", Date.now(), {
      confirmed: r.ok === true && r.result === true,
      failure: r.ok
        ? undefined
        : /resolve|dns/i.test(r.description ?? "")
          ? "webhook_dns_failed"
          : "webhook_rejected_" + (r.error_code ?? "unknown"),
    });
  if (!r.ok || !isObject(r.result) || typeof r.result.url !== "string")
    return finish("webhook_status_unconfirmed");
  if (p.phase === "verify") {
    await e.DB.prepare(
      "INSERT OR REPLACE INTO webhook_check(id,checked_at,pending,last_error,matched) VALUES(1,?,?,?,?)",
    )
      .bind(
        Date.now(),
        Number(r.result.pending_update_count ?? 0),
        Number(r.result.last_error_date ?? 0),
        Number(r.result.url === activationURL),
      )
      .run();
    return finish(
      r.result.url === activationURL
        ? p.confirmed
          ? "registered"
          : "url_matches_secret_unconfirmed"
        : (p.failure ??
            (p.confirmed
              ? "webhook_changed_after_set"
              : "registration_unconfirmed")),
    );
  }
  if (r.result.url && r.result.url !== activationURL)
    return finish("different_existing_webhook_preserved");
  return next("set");
}
