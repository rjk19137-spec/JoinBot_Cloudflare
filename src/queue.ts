import type { Data } from "./ui";
import type { Job } from "./journal";
import { isObject } from "./protocol";
export const RECEIPT_TTL_MS = 172800000;
export const MAX_RETRY_MS = 60000;
export const reply = (status = 200) => new Response(null, { status });
export const pad = (n: number) => String(n).padStart(16, "0");
export const retryDelay = (failures: number) =>
  Math.min(MAX_RETRY_MS, 1000 * 2 ** Math.min(failures, 6));
export type Store = DurableObjectStorage | DurableObjectTransaction;
export async function first(s: Store, prefix: string) {
  return (await s.list<Job>({ prefix, limit: 1 })).entries().next().value;
}
export async function wake(t: Store, due: number) {
  const alarm = await t.getAlarm();
  if (!alarm || due < alarm) await t.setAlarm(due);
}
// Operator-only wakeup. No stored update, cancelled job or review is rewritten.
export async function repair(s: DurableObjectStorage) {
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

export function validJob(value: unknown): value is Job {
  return (
    isObject(value) &&
    Number.isSafeInteger(value.id) &&
    Number.isSafeInteger(value.uid) &&
    Number(value.uid) > 0 &&
    typeof value.at === "number" &&
    Number.isFinite(value.at) &&
    typeof value.due === "number" &&
    Number.isFinite(value.due) &&
    isObject(value.update) &&
    isObject(value.steps)
  );
}
// Keep the original checkpoint for operator reconciliation. A poisoned record
// must not block the queue or be silently marked delivered.
export async function quarantine(
  s: DurableObjectStorage,
  key: string,
  value: unknown,
  clearActive = false,
) {
  await s.transaction(async (t) => {
    await t.put({
      ["quarantine:" + key]: value,
      ["review:corrupt:" + key]: {
        key,
        at: Date.now(),
        reason: "invalid-checkpoint",
      },
    });
    const size = await t.get<number>("size");
    if (
      typeof size === "number" &&
      (key.startsWith("q:") || key.startsWith("due:"))
    )
      await t.put("size", Math.max(0, size - 1));
    await t.delete(clearActive ? [key, "active"] : [key]);
  });
}
