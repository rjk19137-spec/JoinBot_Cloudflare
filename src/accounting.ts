import type { Env } from "./ui";
export type JoinOutcome = "approved" | "failed" | "unresolved";
type Snapshot = { patch: string | null };
type Item = {
  id: number;
  kind: JoinOutcome;
  welcome: boolean;
  resolve: (value: Snapshot) => void;
  reject: (reason: unknown) => void;
};
function insert(e: Env, id: number, kind: JoinOutcome, welcome: boolean) {
  return e.DB.prepare(
    "INSERT OR IGNORE INTO effects(id,kind,patch) SELECT ?,?,CASE WHEN ? THEN json_extract(doc,'$.join') END FROM config WHERE id=1 RETURNING patch",
  ).bind(id, kind, welcome ? 1 : 0);
}
function lookup(e: Env, id: number) {
  return e.DB.prepare("SELECT patch FROM effects WHERE id=?").bind(id);
}
export async function accountJoin(
  e: Env,
  id: number,
  kind: JoinOutcome,
  welcome: boolean,
): Promise<Snapshot> {
  const row =
    (await insert(e, id, kind, welcome).first<Snapshot>()) ??
    (await lookup(e, id).first<Snapshot>());
  if (!row) throw Error("Join accounting snapshot unavailable");
  return row;
}
// Same-alarm microtask coalescing only: no timers, no cached settings,
// no loss of per-update idempotency or exact welcome snapshots.
export class JoinAccountingBatch {
  private pending: Item[] = [];
  constructor(private readonly e: Env) {}
  account(id: number, kind: JoinOutcome, welcome: boolean): Promise<Snapshot> {
    return new Promise((resolve, reject) => {
      this.pending.push({ id, kind, welcome, resolve, reject });
      if (this.pending.length === 1) queueMicrotask(() => void this.flush());
    });
  }
  private async flush() {
    const items = this.pending.splice(0, 8);
    if (this.pending.length) queueMicrotask(() => void this.flush());
    try {
      if (items.length === 1) {
        const x = items[0];
        x.resolve(await accountJoin(this.e, x.id, x.kind, x.welcome));
        return;
      }
      const rows = await this.e.DB.batch<Snapshot>(
        items.map((x) => insert(this.e, x.id, x.kind, x.welcome)),
      );
      const snapshots = rows.map((x) => x.results[0]);
      const missing = items.map((_, i) => i).filter((i) => !snapshots[i]);
      if (missing.length) {
        const reads = await this.e.DB.batch<Snapshot>(
          missing.map((i) => lookup(this.e, items[i].id)),
        );
        missing.forEach((index, i) => {
          snapshots[index] = reads[i].results[0];
        });
      }
      items.forEach((x, i) =>
        snapshots[i]
          ? x.resolve(snapshots[i])
          : x.reject(Error("Join accounting snapshot unavailable")),
      );
    } catch (err) {
      items.forEach((x) => x.reject(err));
    }
  }
}
