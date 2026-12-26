import { DurableObject } from "cloudflare:workers";
import type { Data, Env } from "./ui";
import { route } from "./protocol";
import { Journal, GateBatch, Pause, type Job } from "./journal";
import { join } from "./handlers";
import { JoinAccountingBatch } from "./accounting";
import {
  reply,
  RECEIPT_TTL_MS as ttl,
  pad,
  first,
  wake,
  repair,
  retryDelay,
  validJob,
  quarantine,
} from "./queue";
// A bounded, due-ordered queue per shard. A separate receipt key survives
// deadline moves and prevents competing webhook deliveries from enqueuing twice.
// Six fresh jobs per alarm; checkpointed jobs may cost fewer subrequests.
const JOIN_ALARM_BATCH = 8;
function joinCost(j: Job) {
  const gate = j.gate ? 1 : 0;
  if (("account" in j.steps && !j.steps.account) || j.steps.welcome)
    return 1 + gate;
  return (j.steps.approve ? 6 : 8) + gate;
}
const ready = (j: Job) => "due:" + pad(j.due) + ":" + pad(j.id);
export class Join extends DurableObject<Env> {
  async fetch(r: Request) {
    if (new URL(r.url).pathname === "/repair") return repair(this.ctx.storage);
    const u = await r.json<Data>();
    if (!route(u)?.startsWith("join:")) return reply(400);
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
      let budget = 48;
      const selected: [string, Job][] = [];
      for (const entry of pending) {
        if (!validJob(entry[1])) {
          await quarantine(s, entry[0], entry[1]);
          continue;
        }
        const cost = joinCost(entry[1]);
        if (cost > budget) break;
        selected.push(entry);
        budget -= cost;
      }
      const gate = new GateBatch(this.env),
        accounting = new JoinAccountingBatch(this.env),
        completed = new Map<string, Job>();
      // Keep each intent/result checkpoint; combine safe final SQL cleanup.
      const settled = await Promise.allSettled(
        selected.map(([k, j]) =>
          this.process(k, j, gate, completed, accounting),
        ),
      );
      if (completed.size) {
        const ids = [...completed.values()].map((j) => j.id);
        await this.env.DB.prepare(
          "DELETE FROM effects WHERE id IN (" +
            ids.map(() => "?").join(",") +
            ")",
        )
          .bind(...ids)
          .run();
        const until = Date.now() + ttl;
        await s.transaction(async (t) => {
          const size = (await t.get<number>("size")) ?? completed.size;
          await t.delete([...completed.keys()]);
          await t.put({
            size: Math.max(0, size - completed.size),
            ...Object.fromEntries(
              ids.map((id) => ["gc:" + pad(until) + ":" + id, id]),
            ),
          });
        });
      }
      if (settled.some((v) => v.status === "rejected")) throw Error();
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
  async process(
    key: string,
    j: Job,
    gate?: GateBatch,
    completed?: Map<string, Job>,
    accounting?: JoinAccountingBatch,
  ) {
    const s = this.ctx.storage,
      x = new Journal(this.env, s, key, j, gate);
    try {
      await x.publish();
      if (j.due > Date.now()) throw new Pause(j.due);
      await join(x, accounting);
      if (completed) {
        completed.set(key, j);
        return;
      }
      await this.env.DB.prepare("DELETE FROM effects WHERE id=?")
        .bind(j.id)
        .run();
    } catch (err) {
      if (err instanceof Pause) j.due = err.until;
      else {
        j.failures = (j.failures ?? 0) + 1;
        j.due = Date.now() + retryDelay(j.failures);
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
