import { DurableObject } from "cloudflare:workers";
import { cmd, owner, type Data, type Env } from "./ui";
import { route } from "./protocol";
import {
  Journal,
  Pause,
  Review,
  CheckpointUncertain,
  type Job,
  cancelled,
} from "./journal";
import { handle, type Result } from "./handlers";
import { broadcast } from "./broadcast";
import { enqueueInfo, refreshInfo, readBotInfo } from "./bot-info";
import { enqueueActivation, runActivation } from "./activation";
import { enqueueMenus, runMenus } from "./menus";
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
export class Actor extends DurableObject<Env> {
  get s() {
    return this.ctx.storage;
  }
  private infoRun?: Promise<void>;
  private initRun?: Promise<{ status: number; data: Data }>;
  private runInfo() {
    if (!this.infoRun)
      this.infoRun = refreshInfo(this.s, this.env).finally(() => {
        this.infoRun = undefined;
      });
    return this.infoRun;
  }
  private async initializeInfo(): Promise<{ status: number; data: Data }> {
    let row = await readBotInfo(this.env);
    if (row) return { status: 200, data: row };
    if (this.infoRun) {
      await this.infoRun;
      row = await readBotInfo(this.env);
      if (row) return { status: 200, data: row };
    }
    const failure = await this.s.get<Data>("info:failure");
    if (failure && failure.due > Date.now())
      return { status: 503, data: { due: failure.due, pending: false } };
    await enqueueInfo(this.s, Date.now(), true);
    await this.runInfo();
    row = await readBotInfo(this.env);
    if (row) return { status: 200, data: row };
    const pending = await this.s.get<{ due: number }>("info:pending");
    const retry = await this.s.get<Data>("info:failure");
    return {
      status: 503,
      data: {
        due: pending?.due ?? retry?.due ?? Date.now() + 1000,
        pending: !!pending,
      },
    };
  }
  async fetch(r: Request) {
    if (new URL(r.url).pathname === "/repair") return repair(this.ctx.storage);
    const u = await r.json<Data>();
    if (new URL(r.url).pathname === "/activation") {
      if (!u.owner && this.env.ACTIVATION_ID) {
        await enqueueActivation(this.s, this.env.ACTIVATION_ID);
        return reply();
      }
      if (
        (await this.s.get("activation:done")) === "registered" ||
        (u.owner && owner(this.env, Number(u.owner)))
      )
        await enqueueMenus(this.s, this.env, u.owner);
      else await enqueueActivation(this.s);
      return reply();
    }
    if (new URL(r.url).pathname === "/info") {
      await enqueueInfo(this.s, u.time);
      return reply();
    }
    if (new URL(r.url).pathname === "/info-init") {
      if (!this.initRun)
        this.initRun = this.initializeInfo().finally(() => {
          this.initRun = undefined;
        });
      const result = await this.initRun;
      return Response.json(result.data, { status: result.status });
    }
    if (new URL(r.url).pathname === "/limits") {
      if (Array.isArray(u.checks)) {
        const checks = u.checks as string[][];
        if (
          !checks.length ||
          checks.length > 8 ||
          checks.some(
            (k) =>
              !Array.isArray(k) ||
              k.length > 4 ||
              k.some((x) => typeof x !== "string" || x.length > 100),
          )
        )
          return reply(400);
        const map = await this.s.get<number>([...new Set(checks.flat())]);
        return Response.json(
          checks.map((keys) =>
            Math.max(0, ...keys.map((k) => map.get(k) ?? 0)),
          ),
        );
      }
      if (u.keys) {
        if (
          !Array.isArray(u.keys) ||
          u.keys.length < 1 ||
          u.keys.length > 4 ||
          u.keys.some((k: unknown) => typeof k !== "string" || k.length > 100)
        )
          return reply(400);
        const map = await this.s.get<number>(u.keys as string[]);
        return new Response(String(Math.max(0, ...map.values())));
      }
      if (
        typeof u.key !== "string" ||
        !u.key ||
        u.key.length > 100 ||
        !Number.isSafeInteger(u.until) ||
        u.until < 0
      )
        return reply(400);
      await this.s.transaction(async (t) => {
        const prior = (await t.get<number>(u.key)) ?? 0;
        const until = Math.max(u.until, prior);
        if (until === prior) {
          await wake(t, until);
          return;
        }
        if (prior) await t.delete("limit:" + pad(prior) + ":" + u.key);
        await t.put({
          [u.key]: until,
          ["limit:" + pad(until) + ":" + u.key]: until,
        });
        await wake(t, until);
      });
      return reply();
    }
    if (!route(u)?.startsWith("user:")) return reply(400);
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
      if (await this.s.get("activation:pending")) {
        await runActivation(this.s, this.env);
        return;
      }
      if (await this.s.get("menu:pending")) {
        await runMenus(this.s, this.env);
        return;
      }
      if (await this.s.get("info:pending")) {
        await this.runInfo();
        return;
      }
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
      await s.transaction(async (t) => {
        const due = [...limits].filter(([, v]) => v <= now);
        const keys = due.map(([k]) => k.slice(23));
        if (!keys.length) return;
        const current = await t.get<number>(keys);
        const remove = due.flatMap(([k, v]) =>
          current.get(k.slice(23)) === v ? [k, k.slice(23)] : [k],
        );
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
    let active = await s.get<string>("active");
    let head = active
      ? ([active, await s.get<Job>(active)] as const)
      : await first(s, "q:");
    if (active && !head?.[1]) {
      // A dangling pointer must not permanently block later valid receipts.
      await s.transaction(async (t) => {
        await t.put("review:missing-active:" + String(active), {
          key: active,
          at: now,
          reason: "missing-checkpoint",
        });
        await t.delete("active");
      });
      active = undefined;
      head = await first(s, "q:");
    }
    if (head?.[1] && !validJob(head[1])) {
      await quarantine(s, head[0], head[1], !!active);
      await wake(s, now);
      return;
    }
    const b = await s.get<Job>("broadcast");
    if (b && !validJob(b)) {
      await quarantine(s, "broadcast", b);
      await wake(s, now);
      return;
    }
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
          const {
            state,
            delivered,
            failed,
            pinned,
            pinFailed,
            unresolved,
            pinUnresolved,
          } = j.update;
          await s.transaction(async (t) => {
            await t.put("last", {
              state,
              delivered,
              failed,
              pinned,
              pinFailed,
              unresolved,
              pinUnresolved,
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
      if (err instanceof CheckpointUncertain) throw err;
      if (err instanceof Pause) {
        j.due = err.until;
        await x.save();
        return;
      }
      if (!(err instanceof Review)) {
        j.failures = (j.failures ?? 0) + 1;
        if (!(err instanceof TypeError) || j.failures < 3) {
          j.due = Date.now() + retryDelay(j.failures);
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
