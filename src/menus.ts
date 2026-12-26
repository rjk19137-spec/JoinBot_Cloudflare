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
import commands from "../scripts/menu.json";
type Task = { uid: string; remove?: boolean };
type MenuState = { signature: string; owners: string[]; results: Data };
type Setup = {
  index: number;
  owners: string[];
  due: number;
  results: Data;
  tasks?: Task[];
  signature?: string;
  gate?: GateUpdate;
  sending?: boolean;
  verify?: boolean;
};
const validId = (x: string) =>
  /^[1-9]\d{0,18}$/.test(x) && Number.isSafeInteger(Number(x));
const ownersOf = (e: Env) =>
  [...new Set(e.OWNER_IDS.split(/[,;\s]+/).filter(validId))].sort();
const signatureOf = (owners: string[]) => JSON.stringify({ owners, commands });
export async function enqueueMenus(
  s: DurableObjectStorage,
  e: Env,
  requestedOwner?: string,
) {
  const owners = ownersOf(e),
    signature = signatureOf(owners);
  if (requestedOwner && !owners.includes(requestedOwner)) return;
  if (await s.get("menu:pending")) return;
  const initial = await s.get<MenuState>("menu:state");
  // Migrate the previous boolean marker and audit row without losing failures.
  let legacy: Data = {};
  if (!initial) {
    const row = await e.DB.prepare(
      "SELECT doc FROM bot_menu WHERE id=1",
    ).first<{ doc: string }>();
    try {
      legacy = row ? JSON.parse(row.doc) : {};
    } catch {
      legacy = {};
    }
  }
  await s.transaction(async (t) => {
    if (await t.get("menu:pending")) return;
    const state = await t.get<MenuState>("menu:state");
    const results = { ...(state?.results ?? legacy) };
    const same = state?.signature === signature;
    const prior = new Set([
      ...(state?.owners ?? []),
      ...Object.keys(results).filter(validId),
    ]);
    const tasks: Task[] = [];
    for (const uid of prior)
      if (!owners.includes(uid) && results[uid] !== "removed")
        tasks.push({ uid, remove: true });
    if (!same || results.default !== "verified") tasks.push({ uid: "default" });
    for (const uid of owners)
      if (
        !same ||
        (results[uid] !== "verified" &&
          (!requestedOwner || requestedOwner === uid))
      )
        tasks.push({ uid });
    if (!tasks.length) return;
    await t.put("menu:pending", {
      index: 0,
      owners,
      signature,
      tasks,
      due: Date.now(),
      results,
    });
    await t.setAlarm(Date.now());
  });
}
export async function runMenus(s: DurableObjectStorage, e: Env) {
  const p = await s.get<Setup>("menu:pending");
  if (!p) return;
  if (p.due > Date.now()) {
    await s.setAlarm(p.due);
    return;
  }
  // In-flight v1 setup remains readable and completes in its original order.
  const tasks = p.tasks ?? [
    { uid: "default" },
    ...p.owners.map((uid) => ({ uid })),
  ];
  if (p.index >= tasks.length) {
    await e.DB.prepare(
      "INSERT INTO bot_menu(id,doc,updated_at) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc,updated_at=excluded.updated_at",
    )
      .bind(JSON.stringify(p.results), Date.now())
      .run();
    const complete =
      p.results.default === "verified" &&
      p.owners.every((uid) => p.results[uid] === "verified") &&
      Object.keys(p.results)
        .filter(validId)
        .every((uid) => p.owners.includes(uid) || p.results[uid] === "removed");
    await s.transaction(async (t) => {
      await t.put({
        "menu:done": complete,
        "menu:state": {
          signature: p.signature ?? signatureOf(p.owners),
          owners: p.owners,
          results: p.results,
        },
      });
      await t.delete("menu:pending");
    });
    console.info("Command menu setup finished", {
      complete,
      verified: Object.values(p.results).filter((v) => v === "verified").length,
      removed: Object.values(p.results).filter((v) => v === "removed").length,
    });
    return;
  }
  const task: Task = tasks[p.index],
    uid = task.uid;
  const scope =
    uid === "default"
      ? { type: "default" }
      : { type: "chat", chat_id: Number(uid) };
  const expected = task.remove
    ? []
    : uid === "default"
      ? commands.slice(0, 1)
      : commands;
  const save = async (next: Setup) => {
    await s.transaction(async (t) => {
      await t.put("menu:pending", next);
      await t.setAlarm(next.due);
    });
  };
  const advance = async (status: string) =>
    save({
      ...p,
      index: p.index + 1,
      results: { ...p.results, [uid]: status },
      due: Date.now(),
      sending: false,
      verify: false,
      gate: undefined,
    });
  const method =
    p.verify || p.sending
      ? "getMyCommands"
      : task.remove
        ? "deleteMyCommands"
        : "setMyCommands";
  const gate = (data: GateQuery | GateUpdate) => rateGate(e, data);
  if (p.gate) {
    await gate(p.gate);
    delete p.gate;
    await s.put("menu:pending", p);
  }
  const due = await gate({ keys: scopes(method) });
  if (due > Date.now()) return save({ ...p, due });
  if (method !== "getMyCommands")
    await s.put("menu:pending", { ...p, sending: true });
  let r: TelegramReply, header: string | null;
  try {
    ({ reply: r, header } = await telegramRequest(
      e,
      method,
      method === "setMyCommands" ? { scope, commands: expected } : { scope },
    ));
  } catch {
    if (method !== "getMyCommands")
      return save({ ...p, verify: true, sending: false, due: Date.now() });
    return advance("unconfirmed");
  }
  const wait = !r.ok && refusal(r, method, {}, Date.now(), header);
  if (wait) {
    await save({
      ...p,
      sending: false,
      verify: method === "getMyCommands",
      gate: wait,
      due: wait.until,
    });
    await gate(wait);
    return;
  }
  if (method !== "getMyCommands") {
    if (r.ok && r.result === true)
      return save({ ...p, sending: false, verify: true, due: Date.now() });
    console.warn("Telegram command menu rejected", {
      method,
      code: Number.isSafeInteger(r.error_code) ? r.error_code : 0,
      scope: uid === "default" ? "default" : "owner",
    });
    return advance("rejected_" + String(r.error_code ?? "unknown"));
  }
  const confirmed =
    r.ok &&
    Array.isArray(r.result) &&
    r.result.length === expected.length &&
    r.result.every(
      (x: unknown, i: number) =>
        isObject(x) &&
        x.command === expected[i].command &&
        x.description === expected[i].description,
    );
  return advance(
    confirmed ? (task.remove ? "removed" : "verified") : "unconfirmed",
  );
}
