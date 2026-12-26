import {
  Journal,
  GateBatch,
  Pause,
  CheckpointUncertain,
  cancelled,
  type Job,
} from "./journal";
import { owner } from "./ui";
import { summary } from "./handlers";
// Keep confirmed server message IDs in bounded pages. A crash between the
// page write and cursor commit only overwrites the same deterministic page.
async function proof(x: Journal) {
  const b = x.j.update;
  if (!b.receipts?.length) return;
  const name = "copies:" + x.j.id + ":" + b.receipts[0].seq;
  const expires =
    "expire:" + String(Date.now() + 172800000).padStart(16, "0") + ":" + name;
  const receipts = b.receipts;
  delete b.receipts;
  try {
    await x.s.put({ [name]: receipts, [expires]: name, [x.key]: x.j });
  } catch {
    throw new CheckpointUncertain();
  }
}
// V2 broadcasts retain one durable journal per recipient. The parent advances
// only after the bounded group settles; the aggregate and item removal are
// atomic. Old jobs continue using their original single-recipient checkpoints.
async function parallelGroup(x: Journal, stop = false) {
  const { j, s, e } = x,
    b = j.update;
  const group = (b.page ?? []).slice(0, 4) as { seq: number; uid: string }[];
  if (!group.length) {
    if (stop) b.state = "cancelled";
    return;
  }
  const keys = group.map((v) => "broadcast-item:" + j.id + ":" + v.seq);
  const stored = await s.get<Job>(keys);
  const gate = new GateBatch(e);
  const items = group.map((v, i) => {
    const key = keys[i],
      item: Job = stored.get(key) ?? {
        id: j.id,
        uid: j.uid,
        at: j.at,
        due: 0,
        update: { source: b.source },
        steps: {},
      };
    return { v, key, item, runner: new Journal(e, s, key, item, gate) };
  });
  const settled = await Promise.allSettled(
    items.map(async ({ v, item, runner }) => {
      await runner.publish();
      if (stop || (await cancelled(s, j))) return;
      if (item.due > Date.now()) return;
      try {
        const copy = await runner.tg("copy", "copyMessage", {
          chat_id: v.uid,
          from_chat_id: j.uid,
          message_id: b.source,
          reply_markup: b.markup,
        });
        if (copy.ok && b.pin) {
          item.update.copied = copy.mid;
          await runner.tg("pin", "pinChatMessage", {
            chat_id: v.uid,
            message_id: copy.mid,
            disable_notification: true,
          });
        }
      } catch (err) {
        if (!(err instanceof Pause)) throw err;
        item.due = err.until;
        await runner.save();
      }
    }),
  );
  if (settled.some((v) => v.status === "rejected"))
    throw Error("Broadcast item checkpoint unavailable");
  stop = stop || !owner(e, j.uid) || (await cancelled(s, j));
  if (stop) {
    for (const { item, runner } of items)
      if (item.flight) await runner.record(item.flight.key, { unknown: true });
  }
  // Ambiguous recipients require review, but must not discard another
  // recipient's confirmed FloodWait or unattempted operation.
  const done = ({ item }: { item: Job }) => {
    const c = item.steps.copy;
    return !!c && (c.unknown || !c.ok || !b.pin || !!item.steps.pin);
  };
  if (!stop && !items.every(done)) {
    j.due = Math.min(
      ...items
        .filter((v) => !done(v))
        .map(({ item }) => Math.max(Date.now(), item.due)),
    );
    await x.save();
    return;
  }
  const reviews: Record<string, unknown> = {};
  for (const { v, item } of items) {
    const c = item.steps.copy,
      p = item.steps.pin;
    if (c?.ok) {
      b.delivered++;
      (b.receipts ??= []).push({ seq: v.seq, uid: v.uid, mid: c.mid });
    } else if (c && !c.unknown) b.failed++;
    if (p && !p.unknown) b[p.ok ? "pinned" : "pinFailed"]++;
    if (c?.unknown) b.unresolved = (b.unresolved ?? 0) + 1;
    if (p?.unknown) b.pinUnresolved = (b.pinUnresolved ?? 0) + 1;
    if (stop && c?.ok && b.pin && !p)
      reviews["review:" + j.id + ":" + v.seq + ":cancelled-pin"] = {
        id: j.id,
        source: b.source,
        chat: v.uid,
        copied: c.mid,
        method: "pinChatMessage",
        state: "cancelled-before-confirmation",
      };
  }
  b.cursor = group.at(-1)!.seq;
  b.page.splice(0, group.length);
  if (stop) b.state = "cancelled";
  else if (!b.page.length && b.cursor >= b.high)
    b.state = b.unresolved || b.pinUnresolved ? "review" : "completed";
  j.due = 0;
  try {
    await s.transaction(async (t) => {
      await t.put({ [x.key]: j, ...reviews });
      await t.delete(keys);
    });
  } catch {
    throw new CheckpointUncertain();
  }
}
export async function broadcast(x: Journal) {
  const { j, s, e } = x,
    b = j.update;
  if (!owner(e, j.uid) || (await cancelled(s, j))) {
    if (b.parallel) {
      await parallelGroup(x, true);
      await proof(x);
      b.state = "cancelled";
      return true;
    }
    if (j.flight) await x.record(j.flight.key, { unknown: true });
    if (j.steps.copy?.mid && b.page?.length) {
      const { seq, uid } = b.page[0];
      (b.receipts ??= []).push({ seq, uid, mid: j.steps.copy.mid });
      b.delivered++;
    }
    await proof(x);
    b.state = "cancelled";
    return true;
  }
  if (b.state === "review" && b.reported) return false;
  if (b.state === "active") {
    if (!b.page?.length) {
      await proof(x);
      const { results } = await e.DB.prepare(
        "SELECT seq,uid FROM users WHERE seq>? AND seq<=? ORDER BY seq LIMIT 128",
      )
        .bind(b.cursor, b.high)
        .all();
      b.page = results;
      if (!results.length)
        b.state = b.unresolved || b.pinUnresolved ? "review" : "completed";
      await x.save();
    }
    if (b.parallel && b.state === "active") await parallelGroup(x);
    else
      for (let n = 0; n < 4 && b.page.length; n++) {
        const { seq, uid } = b.page[0],
          pin = !!b.copied;
        const result = pin
          ? await x.tg("pin", "pinChatMessage", {
              chat_id: uid,
              message_id: b.copied,
              disable_notification: true,
            })
          : await x.tg("copy", "copyMessage", {
              chat_id: uid,
              from_chat_id: j.uid,
              message_id: b.source,
              reply_markup: b.markup,
            });
        if (result.unknown) {
          b.state = "review";
          break;
        }
        if (!pin && result.ok) {
          (b.receipts ??= []).push({ seq, uid, mid: result.mid });
        }
        if (pin) b[result.ok ? "pinned" : "pinFailed"]++;
        else b[result.ok ? "delivered" : "failed"]++;
        if (!pin && result.ok && b.pin) b.copied = result.mid;
        else {
          b.cursor = seq;
          b.page.shift();
          delete b.copied;
        }
        j.steps = {};
        j.due = 0;
        await x.save();
      }
    if (b.state === "active") return false;
    await proof(x);
    if (b.state === "cancelled") return true;
  }
  const text =
    "<i>" +
    (b.state === "completed" ? "✨ " : "") +
    summary(b) +
    (b.state === "review"
      ? " Check the destination before using /cancel."
      : "") +
    "</i>";
  const p = { chat_id: j.uid, text, parse_mode: "HTML" };
  const r = await x.tg("report", "editMessageText", {
    ...p,
    message_id: b.progress,
  });
  const final = r.replace ? await x.tg("fallback", "sendMessage", p) : r;
  if (final.unknown) b.state = "review";
  b.reported = true;
  return b.state !== "review";
}
