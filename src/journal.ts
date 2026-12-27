import type { Data, Env } from "./ui";
import {
  telegramRequest,
  messageId,
  rateGate,
  type GateQuery,
  type GateUpdate,
  type TelegramReply,
} from "./telegram";
export class Pause extends Error {
  constructor(public until: number) {
    super("Waiting for durable deadline");
    this.name = "Pause";
  }
}
export class Review extends Error {
  constructor() {
    super("Operation requires review");
    this.name = "Review";
  }
}
// Durable commit may have succeeded despite a lost acknowledgment. Reload the
// persisted job; never overwrite it with the pre-commit in-memory snapshot.
export class CheckpointUncertain extends Error {
  constructor() {
    super("Reload durable checkpoint");
    this.name = "CheckpointUncertain";
  }
}
export type MutationReceipt = {
  ok?: boolean;
  mid?: number;
  unknown?: boolean;
  replace?: boolean;
  rejectedMedia?: boolean;
};
export type Flight = {
  key: string;
  method: string;
  chat?: string | number;
  user?: number;
  message?: number;
  time?: number;
};
export type Job = {
  id: number;
  uid: number;
  due: number;
  at: number;
  update: Data;
  steps: Data;
  flight?: Flight;
  review?: Flight;
  gate?: GateUpdate;
  failures?: number;
};
export function scopes(method: string, chat?: string | number) {
  const keys = ["bot", method];
  if (/^(send|copy|editMessage|pin)/.test(method)) keys.push("messages");
  if (chat) keys.push("chat:" + chat);
  return keys;
}
export function refusal(
  r: Data,
  method: string,
  p: Data,
  now: number,
  header?: string | null,
) {
  const x = r.parameters || {},
    description = String(r.description || "");
  const seconds = [
    x.retry_after,
    header,
    description.match(/retry after\s+([0-9.]+)/i)?.[1],
  ]
    .map(Number)
    .filter((v) => Number.isFinite(v) && v > 0);
  const delay = Math.ceil(
    1000 *
      Math.max(...seconds, r.error_code === 429 && !seconds.length ? 1 : 0),
  );
  if (!delay || !Number.isSafeInteger(now + delay)) return;
  const scope = x.scope ?? x.retry_scope ?? r.scope;
  const key =
    scope === "global" ||
    scope === "bot" ||
    x.global === true ||
    /\b(global|bot[- ]wide)\b/i.test(description)
      ? "bot"
      : scope === "chat" && p.chat_id
        ? "chat:" + p.chat_id
        : scope === "method"
          ? method
          : scopes(method).at(-1)!;
  return { key, until: now + delay };
}
// Coalesce checks arriving in the same microtask. No cached permits or timers.
export class GateBatch {
  private pending: {
    keys: string[];
    resolve: (v: number) => void;
    reject: (e: unknown) => void;
  }[] = [];
  constructor(private e: Env) {}
  check(keys: string[]): Promise<number> {
    return new Promise((resolve, reject) => {
      this.pending.push({ keys, resolve, reject });
      if (this.pending.length === 1) queueMicrotask(() => void this.flush());
    });
  }
  private async flush() {
    const batch = this.pending.splice(0, 8);
    if (this.pending.length) queueMicrotask(() => void this.flush());
    try {
      const stub = this.e.ACTORS.getByName("limits");
      const r = await stub.fetch("https://internal/limits", {
        method: "POST",
        body: JSON.stringify({ checks: batch.map((x) => x.keys) }),
      });
      if (!r.ok) throw Error("Rate gate unavailable");
      const values = await r.json<number[]>();
      if (
        !Array.isArray(values) ||
        values.length !== batch.length ||
        values.some((v) => !Number.isFinite(v) || v < 0)
      )
        throw Error("Invalid rate gate result");
      batch.forEach((x, i) => x.resolve(values[i]));
    } catch (err) {
      batch.forEach((x) => x.reject(err));
    }
  }
}
export class Journal {
  calls = 0;
  constructor(
    public e: Env,
    public s: DurableObjectStorage,
    public key: string,
    public j: Job,
    private batch?: GateBatch,
  ) {}
  save() {
    return this.s.put(this.key, this.j);
  }
  async once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (!(key in this.j.steps)) {
      this.j.steps[key] = await fn();
      await this.save();
    }
    return this.j.steps[key];
  }
  async config() {
    return this.once("config", async () => {
      const row = await this.e.DB.prepare(
        "SELECT rev,doc FROM config WHERE id=1",
      ).first<{ rev: number; doc: string }>();
      if (!row) throw Error();
      return { rev: row.rev, c: JSON.parse(row.doc) };
    });
  }
  async effect(kind: string, doc?: Data, rev?: number) {
    return this.once("effect", async () => {
      const db = this.e.DB;
      if (kind !== "save") {
        await db
          .prepare(
            "INSERT OR IGNORE INTO effects(id,kind,uid,patch,expected) VALUES(?,?,?,?,?)",
          )
          .bind(this.j.id, kind, String(this.j.uid), null, null)
          .run();
        return true;
      }
      const [_, r] = await db.batch<Data>([
        db
          .prepare(
            "INSERT OR IGNORE INTO effects(id,kind,uid,patch,expected) VALUES(?,?,?,?,?)",
          )
          .bind(
            this.j.id,
            kind,
            String(this.j.uid),
            doc ? JSON.stringify(doc) : null,
            rev ?? null,
          ),
        db.prepare("SELECT applied FROM effects WHERE id=?").bind(this.j.id),
      ]);
      return r.results[0]?.applied === 1;
    });
  }
  async gate(data: GateQuery | GateUpdate) {
    if (this.batch && "keys" in data) return this.batch.check(data.keys);
    return rateGate(this.e, data);
  }
  async publish() {
    if (this.j.gate) {
      await this.gate(this.j.gate);
      delete this.j.gate;
      await this.save();
    }
  }
  async tg(key: string, method: string, p: Data): Promise<Data> {
    const j = this.j;
    if (j.steps[key]) return j.steps[key];
    if (j.flight) {
      if (j.flight.key !== key) throw new Review();
      return this.record(key, { unknown: true });
    }
    if (++this.calls > 8) throw new Pause(Date.now());
    const due = await this.gate({ keys: scopes(method, p.chat_id) });
    if (due > Date.now()) throw new Pause(due);
    if (
      (this.key === "broadcast" || this.key.startsWith("broadcast-item:")) &&
      (await cancelled(this.s, j))
    )
      throw new Pause(Date.now());
    j.flight = {
      key,
      method,
      chat: p.chat_id,
      user: p.user_id,
      message: p.message_id,
      time: Date.now(),
    };
    await this.save();
    let r: TelegramReply, header: string | null;
    try {
      ({ reply: r, header } = await telegramRequest(this.e, method, p));
    } catch {
      console.warn("Telegram operation outcome uncertain", { method });
      return this.record(key, { unknown: true });
    }
    const gate = !r.ok && refusal(r, method, p, Date.now(), header);
    if (gate) {
      delete j.flight;
      j.gate = gate;
      j.due = gate.until;
      await this.save();
      await this.publish();
      throw new Pause(gate.until);
    }
    const description = String(r.description || "");
    if (!r.ok)
      console.warn("Telegram operation rejected", {
        method,
        code: Number.isSafeInteger(r.error_code) ? r.error_code : 0,
      });
    if (
      !r.ok &&
      /message is not modified/i.test(description) &&
      method.startsWith("edit")
    )
      return this.record(key, { ok: true, mid: p.message_id });
    if (!r.ok && ![400, 403].includes(r.error_code ?? 0))
      return this.record(key, { unknown: true });
    const mid = messageId(r.result);
    if (
      r.ok &&
      (/^(send|copy)/.test(method)
        ? mid === undefined
        : !method.startsWith("edit") && r.result !== true)
    )
      return this.record(key, { unknown: true });
    return this.record(key, {
      ok: r.ok,
      mid,
      rejectedMedia:
        !r.ok &&
        r.error_code === 400 &&
        (method === "sendPhoto" || method === "sendAnimation"),
      replace:
        r.error_code === 400 &&
        /message to edit not found|message can't be edited|message can not be edited/i.test(
          description,
        ),
    });
  }
  async record(key: string, result: MutationReceipt) {
    const records: Record<string, unknown> = {};
    if (result.unknown) {
      this.j.review = this.j.flight;
      const suffix = this.key.startsWith("broadcast-item:")
        ? this.key.split(":").at(-1) + ":" + key
        : key;
      records["review:" + this.j.id + ":" + suffix] = {
        ...this.j.flight,
        id: this.j.id,
        source: this.j.update.source,
        copied: this.j.update.copied,
      };
    }
    delete this.j.flight;
    this.j.steps[key] = result;
    await this.s.put({ ...records, [this.key]: this.j });
    return result;
  }
}
export async function cancelled(s: DurableObjectStorage, j: Job) {
  const mark = await s.get<Data>("cancel");
  return !!mark && mark.at >= j.at && mark.id >= j.id;
}
