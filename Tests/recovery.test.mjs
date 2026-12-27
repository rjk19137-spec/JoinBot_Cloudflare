import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import { menus, registration } from "../scripts/telegram.mjs";
// Exercise the exact dry-run code with a controlled clock and faulting storage.
// The independent workerd suite uses the unmodified bundle and actual bindings.
// Resolve the Workers-only built-in in the controlled Node test environment.
// No textual rewrite of the production bundle's import declarations.
const adapter =
  "data:text/javascript," +
  encodeURIComponent(
    "export class DurableObject { constructor(ctx,env){this.ctx=ctx;this.env=env} }",
  );
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers")
      return { url: adapter, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const source = readFileSync("dist/index.js", "utf8");
const {
  Actor,
  Join,
  Journal,
  Pause,
  handle,
  broadcast,
  refusal,
  scopes,
  render,
  page,
  keyboard,
  post,
  validUrl,
  route,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(
      source +
        "\nexport {Journal,Pause,handle,broadcast,refusal,scopes,render,page,keyboard,post,validUrl}",
    ).toString("base64")
);
hooks.deregister();
class Store {
  map = new Map();
  writes = 0;
  reads = 0;
  async get(k) {
    if (Array.isArray(k))
      return new Map(
        k.filter((x) => this.map.has(x)).map((x) => [x, this.map.get(x)]),
      );
    this.reads++;
    return structuredClone(this.map.get(k));
  }
  async put(k, v) {
    if (typeof k === "object") {
      for (const [a, b] of Object.entries(k)) await this.put(a, b);
      return;
    }
    this.writes++;
    this.map.set(k, structuredClone(v));
  }
  async delete(keys) {
    for (const k of [keys].flat()) if (this.map.delete(k)) this.writes++;
  }
  async list({ prefix, end, limit }) {
    const rows = [...this.map]
      .filter(([k]) => k.startsWith(prefix) && (!end || k < end))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .slice(0, limit);
    this.reads += rows.length;
    return new Map(structuredClone(rows));
  }
  async setAlarm(at) {
    if (this.failAlarm) throw Error("disk");
    this.at = at;
  }
  async getAlarm() {
    return this.at ?? null;
  }
  async transaction(fn) {
    const snapshot = structuredClone(this.map),
      at = this.at;
    try {
      return await fn(this);
    } catch (e) {
      this.map = snapshot;
      this.at = at;
      throw e;
    }
  }
}
const request = (u) =>
  new Request("https://internal/accept", {
    method: "POST",
    body: JSON.stringify(u),
  });
const event = (n = 1) => ({
  update_id: n,
  chat_join_request: {
    chat: { id: -1 },
    from: { id: n, first_name: "Alice" },
    user_chat_id: n,
  },
});
const message = (n = 1, text = "/settings") => ({
  update_id: n,
  message: {
    text,
    message_id: n,
    from: { id: 11 },
    chat: { id: 11, type: "private" },
  },
});
const job = (u = message()) => ({
  id: u.update_id,
  at: Date.now(),
  uid: 11,
  due: 0,
  update: u,
  steps: {},
});
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001.sql", "utf8"));
  db.exec(readFileSync("migrations/0002_bot_info.sql", "utf8"));
  db.exec(readFileSync("migrations/0003_bot_activation.sql", "utf8"));
  db.exec(readFileSync("migrations/0004_bot_menu.sql", "utf8"));
  db.exec(readFileSync("migrations/0005_webhook_check.sql", "utf8"));
  t.after(() => db.close());
  const calls = [],
    s = new Store(),
    limits = new Store(),
    control = {};
  const e = {
    BOT_TOKEN: "1:fake",
    WEBHOOK_URL: "https://test.example/telegram",
    OWNER_IDS: "11,22",
    BOT_USERNAME: "bot",
    BOT_DISPLAY_NAME: "Test",
    DEFAULT_PHOTO_ID: "file",
    DB: {
      prepare(sql) {
        const st = db.prepare(sql);
        let args = [];
        return {
          bind(...a) {
            args = a;
            return this;
          },
          async run() {
            if (control.disk) throw Error("disk");
            return st.run(...args);
          },
          async all() {
            return { results: st.all(...args) };
          },
          async first(k) {
            const mutates = /^INSERT\b/i.test(sql.trim());
            if (mutates && control.disk) throw Error("disk");
            const r = st.get(...args);
            if (mutates && control.lost) {
              control.lost = false;
              throw Error("lost ack");
            }
            return k ? r?.[k] : r;
          },
        };
      },
      async batch(q) {
        if (control.disk) throw Error("disk");
        db.exec("BEGIN");
        try {
          const r = [];
          for (const v of q) r.push(await v.all());
          db.exec("COMMIT");
          if (control.lost) {
            control.lost = false;
            throw Error("lost ack");
          }
          return r;
        } catch (err) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw err;
        }
      },
    },
    ACTORS: {
      getByName: () => ({
        fetch: (url, init) =>
          new Actor({ storage: limits }, e).fetch(new Request(url, init)),
      }),
    },
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const method = url.split("/").pop(),
      p = JSON.parse(init.body);
    calls.push({ method, p });
    const result = await control.fn?.(method, p);
    return Response.json(
      result ?? {
        ok: true,
        result: /^(send|copy|edit)/.test(method) ? { message_id: 111 } : true,
      },
    );
  });
  const actor = (C = Join) => new C({ storage: s }, e);
  async function fire(C = Join) {
    s.at = null;
    await actor(C).alarm();
  }
  return { db, e, s, control, calls, actor, fire, limits };
}
const wait = (n) => ({
  ok: false,
  error_code: 429,
  parameters: { retry_after: n },
});
for (const n of [1, 10, 60, 300, 3600, 86400, 99999]) {
  test(
    "full retry_after " +
      n +
      " through cold instance, duplicate early alarm, repeated wait and TTL",
    async (t) => {
      let now = 1_000_000;
      t.mock.method(Date, "now", () => now);
      const { actor, fire, calls, control, s, db } = fixture(t);
      control.fn = () => (calls.length < 3 ? wait(n) : undefined);
      await actor().fetch(request(event()));
      for (let k = 0; k < 2; k++) {
        await fire();
        assert.equal(s.at, now + n * 1000);
        now = s.at - 1;
        await fire();
        assert.equal(calls.length, k + 1);
        now++;
      }
      await fire();
      await fire();
      assert.equal(calls.length, 3);
      assert.equal(db.prepare("select approved from stats").get().approved, 1);
      now = s.at;
      await fire();
      assert.equal(s.at, null);
      assert.equal(s.map.size, 1);
    },
  );
}
for (const [k, method, expected] of [
  ["chat", "sendMessage", "chat:11"],
  ["global", "copyMessage", "bot"],
  ["method", "editMessageText", "editMessageText"],
  [undefined, "pinChatMessage", "messages"],
  [undefined, "approveChatJoinRequest", "approveChatJoinRequest"],
]) {
  test("429 scope " + expected, () => {
    const g = refusal({ ...wait(10), scope: k }, method, { chat_id: 11 }, 10);
    assert.deepEqual(g, { key: expected, until: 10010 });
    assert.ok(scopes(method, 11).includes(g.key));
  });
}
test("failed alarm and inbox insertion roll back together", async (t) => {
  const { s, actor } = fixture(t);
  s.failAlarm = true;
  await assert.rejects(actor().fetch(request(event())));
  assert.equal(s.map.size, 0);
  await assert.rejects(actor(Actor).fetch(request(message())));
  assert.equal(s.map.size, 0);
});
test("admission limits prevent partial receipt writes", async (t) => {
  const { s, actor } = fixture(t);
  await s.put("size", 512);
  assert.equal((await actor().fetch(request(event()))).status, 503);
  assert.equal((await actor(Actor).fetch(request(message()))).status, 503);
  assert.equal(s.map.size, 1);
});
test("lost D1 ACK, restart and duplicate webhook preserve exactly one count", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { actor, fire, control, db, calls, s } = fixture(t);
  control.lost = true;
  await actor().fetch(request(event()));
  await fire();
  now = s.at;
  await actor().fetch(request(event()));
  await fire();
  assert.equal(calls.length, 1);
  assert.equal(db.prepare("select approved from stats").get().approved, 1);
  assert.equal(db.prepare("select count(*) n from effects").get().n, 0);
});
test("approval can finish before storage recovers", async (t) => {
  let now = 123;
  t.mock.method(Date, "now", () => now);
  const { actor, fire, control, calls, s } = fixture(t);
  control.disk = true;
  await actor().fetch(request(event()));
  await fire();
  assert.equal(calls[0].method, "approveChatJoinRequest");
  control.disk = false;
  now = s.at;
  await fire();
  assert.equal(calls.length, 1);
});
test("lost mutation receipt is held without automatic replay or private payload in review", async (t) => {
  const { actor, fire, s, calls, db } = fixture(t);
  await actor().fetch(request(event()));
  const [k, j] = [...s.map].find(([a]) => a.startsWith("due:"));
  j.flight = { method: "approveChatJoinRequest", key: "approve", chat: -1 };
  await s.put(k, j);
  await fire();
  assert.equal(calls.length, 0);
  assert.equal(db.prepare("select unresolved from stats").get().unresolved, 1);
  assert.doesNotMatch(JSON.stringify(await s.get("review:1:approve")), /Alice/);
});
test("welcome snapshot survives exact wait and settings change", async (t) => {
  let now = 10;
  t.mock.method(Date, "now", () => now);
  const { actor, fire, s, calls, db, control } = fixture(t);
  db.exec('UPDATE config SET doc=\'{"join":{"text":"A"}}\'');
  control.fn = () => (calls.length === 2 ? wait(60) : undefined);
  await actor().fetch(request(event()));
  await fire();
  now = s.at;
  db.exec("UPDATE config SET doc='{}'");
  await fire();
  assert.deepEqual(
    calls.map((r) => r.p.text),
    [undefined, "A", "A"],
  );
});
test("queued owner commands sort by update and survive cancellation", async (t) => {
  const { actor, fire, calls } = fixture(t);
  for (const v of [message(3, "/cancel"), message(2, "/stats"), message(1)])
    await actor(Actor).fetch(request(v));
  for (let i = 0; i < 3; i++) await fire(Actor);
  assert.match(calls[0].p.text, /Sᴇᴛᴛɪɴɢs/);
  assert.match(calls[2].p.text, /sᴛᴀᴛɪsᴛɪᴄs/);
  assert.match(calls[4].p.text, /cancelled/);
});
test("late input never mutates a newer editor", async (t) => {
  const { actor, fire, calls, s } = fixture(t);
  await actor(Actor).fetch(request(message(5)));
  await fire(Actor);
  await actor(Actor).fetch(request(message(2, "/empty")));
  await fire(Actor);
  assert.equal(calls.length, 2);
  assert.ok(await s.get("review:2"));
});
test("failed replacement keeps working UI, command and editor", async (t) => {
  const { actor, fire, calls, s, control } = fixture(t);
  await s.put("ui", { mid: 9, input: "edit" });
  control.fn = () => ({ ok: false, error_code: 403 });
  await actor(Actor).fetch(request(message()));
  await fire(Actor);
  assert.equal(calls.length, 1);
  assert.equal((await s.get("ui")).mid, 9);
});
test("save outage keeps both button inputs and does not delete", async (t) => {
  const { actor, fire, calls, s, control } = fixture(t);
  await s.put("ui", {
    mid: 9,
    input: "b1",
    label: "MiXeD",
    labelId: 7,
    rev: 0,
  });
  control.disk = true;
  await actor(Actor).fetch(request(message(8, "https://example.org")));
  await fire(Actor);
  assert.equal(calls.length, 0);
  assert.equal((await s.get("ui")).labelId, 7);
  assert.ok((await s.list({ prefix: "q:", limit: 1 })).size);
});
test("configuration CAS rejects concurrent stale writes and duplicate effects", async (t) => {
  const { s, e, db } = fixture(t);
  const a = new Journal(e, s, "a", job()),
    b = new Journal(e, s, "b", job(message(2)));
  assert.ok(await a.effect("save", { b1: { text: "1" } }, 0));
  assert.equal(await b.effect("save", { b2: { text: "2" } }, 0), false);
  assert.equal(db.prepare("select rev from config").get().rev, 1);
});
test("edit rejection permits replacement, confirmation before cleanup", async (t) => {
  const { s, e, calls, control } = fixture(t);
  control.fn = (m) =>
    m === "editMessageText"
      ? { ok: false, error_code: 400, description: "message can't be edited" }
      : undefined;
  const u = {
    update_id: 2,
    callback_query: {
      id: "q",
      from: { id: 11 },
      data: "v1|start",
      message: { message_id: 9 },
    },
  };
  const r = await handle(new Journal(e, s, "a", job(u)), {
    mid: 9,
    rev: 0,
    actions: ["v1|start"],
  });
  assert.equal(r.ui.mid, 111);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["answerCallbackQuery", "editMessageText", "sendMessage", "deleteMessages"],
  );
});
function batch(f, n = 3) {
  for (let i = 1; i <= n; i++)
    f.db.prepare("insert into users(uid) values(?)").run(String(i));
  const j = job();
  j.update = {
    source: 88,
    progress: 77,
    pin: true,
    high: n,
    cursor: 0,
    delivered: 0,
    pinned: 0,
    failed: 0,
    pinFailed: 0,
    state: "active",
  };
  return j;
}
test("keyset pagination over 129 recipients, excludes later registration", async (t) => {
  const f = fixture(t),
    j = batch(f, 129);
  f.db.exec("insert into users(uid) values('999')");
  await f.s.put("broadcast", j);
  for (let i = 0; i < 70 && (await f.s.get("broadcast")); i++)
    await f.fire(Actor);
  const copies = f.calls.filter((v) => v.method === "copyMessage");
  assert.equal(new Set(copies.map((c) => c.p.chat_id)).size, 129);
  assert.equal(copies.length, 129);
  assert.equal((await f.s.get("last")).pinned, 129);
});
test("permanent pin failures never change delivery count", async (t) => {
  const f = fixture(t),
    j = batch(f, 1);
  f.control.fn = (m) =>
    m === "pinChatMessage" ? { ok: false, error_code: 403 } : undefined;
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  await f.fire(Actor);
  const last = await f.s.get("last");
  assert.equal(last.delivered, 1);
  assert.equal(last.pinFailed, 1);
});
test("interrupt after confirmed copy resumes pin with persisted ID", async (t) => {
  const f = fixture(t),
    j = batch(f, 1);
  j.steps.copy = { ok: true, mid: 123 };
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  assert.equal(f.calls[0].method, "pinChatMessage");
  assert.equal(f.calls[0].p.message_id, 123);
});
for (const phase of ["copy", "pin", "report"]) {
  test("ambiguous " + phase + " stays in review across cancel", async (t) => {
    const f = fixture(t),
      j = batch(f, 1);
    if (phase === "pin") j.update.copied = 77;
    if (phase === "report") j.update.state = "completed";
    j.flight = { key: phase, method: phase, chat: "1" };
    await f.s.put("broadcast", j);
    await f.fire(Actor);
    assert.ok(await f.s.get("review:1:" + phase));
    await f.actor(Actor).fetch(request(message(2, "/cancel")));
    await f.fire(Actor);
    assert.ok(await f.s.get("review:1:" + phase));
    assert.ok(!f.calls.find((c) => c.method === "copyMessage"));
  });
}
test("instant cancellation during long wait preserves queued commands", async (t) => {
  const f = fixture(t),
    j = batch(f);
  j.due = Date.now() + 86400000;
  await f.s.put("broadcast", j);
  await f.actor(Actor).fetch(request(message(2, "/cancel")));
  await f.fire(Actor);
  await f.fire(Actor);
  assert.equal((await f.s.get("last")).state, "cancelled");
  assert.ok(!f.calls.find((c) => c.method === "copyMessage"));
});
test("menu cleanup and fail-closed webhook registration", () => {
  const m = menus(["11", "22", "11"], ["33", "22"]);
  assert.equal(m[0][1].commands.length, 1);
  assert.equal(m.length, 4);
  assert.equal(m[1][1].scope.chat_id, "33");
  assert.equal(m[2][1].commands.length, 10);
  assert.ok(!m[2][1].commands.some((c) => c.command === "default"));
  assert.throws(() => registration("http://x/telegram", "a".repeat(32)));
  assert.equal(
    registration("https://x/telegram", "a".repeat(32)).drop_pending_updates,
    false,
  );
});
for (const key of [
  "settings",
  "join",
  "start",
  "media",
  "caption",
  "buttons",
  "edit",
  "add",
  "setJoin",
  "b1",
]) {
  test("internal page formatting " + key, () => {
    const r = page({}, key, false, "v1");
    assert.match(
      r.text,
      /^<b><u>[A-Z][ᴀʙᴄᴅᴇғɢʜɪᴊᴋʟᴍɴᴏᴘǫʀsᴛᴜᴠᴡxʏᴢ ]*<\/u><\/b>\n\n<i>.{48}/,
    );
    const labels = r.reply_markup.inline_keyboard.flat().map((x) => x.text);
    assert.equal(
      labels.some((x) => x.startsWith("❮❮ ")),
      !["settings", "start", "join"].includes(key),
    );
    if (key === "media") assert.ok(labels[0].startsWith("✚"));
  });
}
test("links, styles and entity across two placeholders", () => {
  const e = { BOT_USERNAME: "bot", BOT_DISPLAY_NAME: "Test" };
  const s = "⭐ Hello {mention} in {chat}!";
  const r = render(e, { id: 42, first_name: "😀" }, { title: "🌍" }, s, [
    { offset: 0, length: s.length, type: "bold" },
  ]);
  assert.equal(r.text, "⭐ Hello 😀 in 🌍!");
  assert.equal(r.entities[0].length, r.text.length);
  assert.equal(r.entities[1].length, 2);
  for (const v of [
    "javascript:x",
    "https://[",
    "https://foo:bad",
    "https://x@foo",
    "http://a\nb",
    "https://\\test",
  ])
    assert.equal(validUrl(v), false);
  assert.ok(validUrl("https://example.org/a?b=1&x=2"));
  const b = {
    text: "ExT",
    url: "https://x",
    style: "primary",
    icon_custom_emoji_id: "123",
  };
  assert.deepEqual(keyboard({ b4: b, about: false }).inline_keyboard, [[b]]);
});
for (const kind of [
  "photo",
  "video",
  "animation",
  "document",
  "audio",
  "voice",
  "sticker",
  "video_note",
]) {
  test("file ID reuse and original markup " + kind, () => {
    const markup = {
      inline_keyboard: [[{ text: "MiX", url: "https://example.org" }]],
    };
    const r = post(
      { BOT_USERNAME: "test" },
      {
        join: {
          kind,
          file: "original",
          reply_markup: markup,
          text: "Custom",
          has_spoiler: true,
        },
      },
      {},
      {},
      "join",
    );
    assert.equal(r.payload[kind], "original");
    assert.deepEqual(r.payload.reply_markup, markup);
    if (!["sticker", "video_note"].includes(kind))
      assert.equal(r.payload.caption, "Custom");
  });
}
test("body, Retry-After and global signal precedence", () => {
  assert.deepEqual(
    refusal(
      { ...wait(300), description: "Global limit" },
      "sendMessage",
      {},
      0,
      "60",
    ),
    { key: "bot", until: 300000 },
  );
  assert.equal(refusal(wait(10), "sendMessage", {}, 1, "3600").until, 3600001);
  assert.equal(
    refusal({ description: "retry after 45" }, "sendMessage", {}, 0).until,
    45000,
  );
});
test("copy proofs survive completion and expire without deleting open reviews", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const f = fixture(t),
    j = batch(f, 1);
  await f.s.put("broadcast", j);
  await f.s.put("review:2", { id: 2 });
  await f.fire(Actor);
  await f.fire(Actor);
  assert.equal((await f.s.get("copies:1:1"))[0].mid, 111);
  now += 172800000;
  await f.fire(Actor);
  assert.equal(await f.s.get("copies:1:1"), undefined);
  assert.ok(await f.s.get("review:2"));
});
test("30-second setup expiration sends a new prompt before cleanup", async (t) => {
  let now = 10;
  t.mock.method(Date, "now", () => now);
  const f = fixture(t);
  await f.actor(Actor).fetch(request(message(1, "/broadcast")));
  await f.fire(Actor);
  assert.equal(f.s.at, 30010);
  now = 30010;
  await f.fire(Actor);
  await f.fire(Actor);
  assert.match(f.calls.at(-2).p.text, /no message arrived/);
  assert.equal(f.calls.at(-1).method, "deleteMessages");
});
test("network error while mutating is not automatically replayed", async (t) => {
  const f = fixture(t);
  f.control.fn = () => {
    throw Error("network");
  };
  await f.actor().fetch(request(event()));
  await f.fire();
  await f.fire();
  assert.equal(f.calls.length, 1);
  assert.ok(await f.s.get("review:1:approve"));
});
test("failed button prompt preserves prior label stage and previous prompt", async (t) => {
  const f = fixture(t);
  await f.s.put("ui", { mid: 9, prompt: 8, input: "b2", rev: 0 });
  f.control.fn = () => ({ ok: false, error_code: 400 });
  await f.actor(Actor).fetch(request(message(1, "Label")));
  await f.fire(Actor);
  const ui = await f.s.get("ui");
  assert.equal(ui.prompt, 8);
  assert.equal(ui.label, undefined);
  assert.equal(f.calls.length, 1);
});
test("confirmed settings panel reactivates after cleanup wait without another send", async (t) => {
  let now = 1;
  t.mock.method(Date, "now", () => now);
  const f = fixture(t);
  f.control.fn = (m) =>
    m === "deleteMessages" && f.calls.length === 2 ? wait(60) : undefined;
  await f.actor(Actor).fetch(request(message()));
  await f.fire(Actor);
  now = f.s.at;
  await f.fire(Actor);
  assert.equal((await f.s.get("ui")).mid, 111);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["sendMessage", "deleteMessages", "deleteMessages"],
  );
});
test("coalesced button input order survives a cold start between messages", async (t) => {
  const f = fixture(t);
  await f.s.put("ui", { mid: 9, input: "b2", rev: 0 });
  for (const u of [message(8, "https://example.org"), message(7, "MiXeD")])
    await f.actor(Actor).fetch(request(u));
  await f.fire(Actor);
  await f.fire(Actor);
  assert.deepEqual(
    JSON.parse(f.db.prepare("select doc from config").get().doc).b2,
    { text: "MiXeD", url: "https://example.org" },
  );
  assert.ok(f.calls.at(-1).p.message_ids.includes(7));
});
test("notification restart retries only a refused edit", async (t) => {
  let now = 1;
  t.mock.method(Date, "now", () => now);
  const f = fixture(t),
    j = batch(f, 1);
  f.control.fn = (m) =>
    m === "editMessageText" && f.calls.length === 3 ? wait(300) : undefined;
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  await f.fire(Actor);
  now = f.s.at;
  await f.fire(Actor);
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["copyMessage", "pinChatMessage", "editMessageText", "editMessageText"],
  );
});
test("cancel supersedes an owner alarm blocked behind a separate UI wait", async (t) => {
  const f = fixture(t),
    j = batch(f, 1);
  await f.s.put("broadcast", j);
  const k = "q:0000000000000002";
  await f.s.put({
    [k]: { ...job(message(2)), due: Date.now() + 86400000 },
    active: k,
  });
  await f.actor(Actor).fetch(request(message(3, "/cancel")));
  await f.fire(Actor);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.s.get("last")).state, "cancelled");
});

test("join alarm drains six due jobs and schedules remaining backlog", async (t) => {
  const { actor, s } = fixture(t);
  const now = 1000000;
  t.mock.method(Date, "now", () => now);
  for (let n = 1; n <= 8; n++) await actor().fetch(request(event(n)));
  const j = actor();
  const processed = [];
  j.process = async (key, job) => {
    processed.push(job.id);
    await s.delete(key);
  };
  s.at = null;
  await j.alarm();
  assert.deepEqual(processed, [1, 2, 3, 4, 5, 6]);
  assert.equal(s.at, now);
});

test("join alarm failure does not postpone an earlier scheduled wake", async (t) => {
  const { actor, s } = fixture(t);
  t.mock.method(Date, "now", () => 1000);
  await actor().fetch(request(event()));
  const j = actor();
  j.process = async () => {
    await s.setAlarm(1100);
    throw Error("storage");
  };
  await j.alarm();
  assert.equal(s.at, 1100);
});

test("daily identity refresh is persisted and duplicate same-day triggers do not call Telegram", async (t) => {
  const { actor, fire, control, calls, db } = fixture(t);
  const now = Date.UTC(2026, 11, 26, 18, 30);
  t.mock.method(Date, "now", () => now);
  control.fn = (method) =>
    method === "getMe"
      ? {
          ok: true,
          result: {
            id: 1,
            is_bot: true,
            first_name: "Updated",
            username: "updated_bot",
          },
        }
      : undefined;
  const trigger = () =>
    actor(Actor).fetch(
      new Request("https://internal/info", {
        method: "POST",
        body: JSON.stringify({ time: now }),
      }),
    );
  await trigger();
  await trigger();
  await fire(Actor);
  assert.equal(calls.filter((c) => c.method === "getMe").length, 1);
  assert.equal(
    JSON.parse(db.prepare("SELECT doc FROM bot_info WHERE id=1").get().doc)
      .username,
    "updated_bot",
  );
  await trigger();
  await fire(Actor);
  assert.equal(calls.filter((c) => c.method === "getMe").length, 1);
});

test("no default photo still renders a valid start message", () => {
  const p = post(
    { BOT_USERNAME: "test_bot", BOT_DISPLAY_NAME: "Test" },
    {},
    { id: 11, first_name: "A" },
    { id: 11, type: "private" },
    "start",
  );
  assert.equal(p.method, "sendMessage");
  assert.ok(p.payload.text);
  assert.equal(p.payload.photo, undefined);
});

test("first command bootstraps bot identity without a photo and a cold actor reuses D1", async (t) => {
  const { actor, fire, control, calls, db, e } = fixture(t);
  delete e.BOT_USERNAME;
  delete e.BOT_DISPLAY_NAME;
  delete e.DEFAULT_PHOTO_ID;
  const infoStore = new Store(),
    infoActor = new Actor({ storage: infoStore }, e);
  const get = e.ACTORS.getByName;
  e.ACTORS.getByName = (name) =>
    name === "bot-info"
      ? { fetch: (url, init) => infoActor.fetch(new Request(url, init)) }
      : get(name);
  control.fn = (method) =>
    method === "getMe"
      ? {
          ok: true,
          result: {
            id: 1,
            is_bot: true,
            first_name: "New Bot",
            username: "new_bot",
          },
        }
      : undefined;
  await actor(Actor).fetch(request(message(1, "/start")));
  await fire(Actor);
  assert.equal(calls.filter((c) => c.method === "getMe").length, 1);
  assert.ok(calls.some((c) => c.method === "sendMessage"));
  assert.equal(
    JSON.parse(db.prepare("SELECT doc FROM bot_info WHERE id=1").get().doc)
      .username,
    "new_bot",
  );
  const cold = new Actor({ storage: infoStore }, e);
  const initialized = await cold.fetch(
    new Request("https://internal/info-init", { method: "POST", body: "{}" }),
  );
  assert.equal(initialized.status, 200);
  assert.equal(calls.filter((c) => c.method === "getMe").length, 1);
});

test("one-time webhook activation checks existing URL, preserves pending updates and verifies registration", async (t) => {
  const { actor, fire, control, calls, db, e } = fixture(t);
  e.WEBHOOK_SECRET = "a".repeat(64);
  const target = e.WEBHOOK_URL;
  const get = e.ACTORS.getByName;
  e.ACTORS.getByName = (name) =>
    name === "bot-info" ? { fetch: async () => Response.json({}) } : get(name);
  let registered = false;
  const menusByScope = new Map();
  control.fn = (method, p) => {
    if (method === "setMyCommands") {
      menusByScope.set(JSON.stringify(p.scope), p.commands);
      return { ok: true, result: true };
    }
    if (method === "getMyCommands")
      return {
        ok: true,
        result: menusByScope.get(JSON.stringify(p.scope)) ?? [],
      };
    if (method === "getWebhookInfo")
      return { ok: true, result: { url: registered ? target : "" } };
    if (method === "setWebhook") {
      assert.equal(p.url, target);
      assert.equal(p.secret_token, e.WEBHOOK_SECRET);
      assert.equal(p.drop_pending_updates, false);
      assert.deepEqual(p.allowed_updates, [
        "chat_join_request",
        "message",
        "callback_query",
      ]);
      registered = true;
      return { ok: true, result: true };
    }
  };
  const trigger = () =>
    actor(Actor).fetch(
      new Request("https://internal/activation", {
        method: "POST",
        body: "{}",
      }),
    );
  await trigger();
  for (let i = 0; i < 4; i++) await fire(Actor);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getWebhookInfo", "setWebhook", "getWebhookInfo"],
  );
  assert.equal(
    db.prepare("SELECT status FROM bot_activation WHERE id=1").get().status,
    "registered",
  );
  await trigger();
  for (let i = 0; i < 7; i++) await fire(Actor);
  assert.equal(calls.filter((c) => c.method === "setMyCommands").length, 3);
  assert.equal(calls.filter((c) => c.method === "getMyCommands").length, 3);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT doc FROM bot_menu WHERE id=1").get().doc),
    { default: "verified", 11: "verified", 22: "verified" },
  );
  await trigger();
  await fire(Actor);
  assert.equal(calls.length, 9);
});
test("activation never replaces an unrelated webhook", async (t) => {
  const { actor, fire, control, calls, db, e } = fixture(t);
  e.WEBHOOK_SECRET = "a".repeat(64);
  const get = e.ACTORS.getByName;
  e.ACTORS.getByName = (name) =>
    name === "bot-info" ? { fetch: async () => Response.json({}) } : get(name);
  control.fn = (method) =>
    method === "getWebhookInfo"
      ? { ok: true, result: { url: "https://example.invalid/other" } }
      : undefined;
  await actor(Actor).fetch(
    new Request("https://internal/activation", { method: "POST", body: "{}" }),
  );
  await fire(Actor);
  await fire(Actor);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getWebhookInfo"],
  );
  assert.equal(
    db.prepare("SELECT status FROM bot_activation WHERE id=1").get().status,
    "different_existing_webhook_preserved",
  );
});

test("parallel broadcast overlaps up to four independent recipients, preserves copy then pin", async (t) => {
  const f = fixture(t),
    j = batch(f, 8);
  j.update.parallel = true;
  let active = 0,
    peak = 0;
  f.control.fn = async (method, p) => {
    if (!["copyMessage", "pinChatMessage"].includes(method)) return;
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    return {
      ok: true,
      result:
        method === "copyMessage"
          ? { message_id: 100 + Number(p.chat_id) }
          : true,
    };
  };
  await f.s.put("broadcast", j);
  for (let i = 0; i < 8 && (await f.s.get("broadcast")); i++)
    await f.fire(Actor);
  assert.ok(peak > 1 && peak <= 4);
  assert.equal(f.calls.filter((c) => c.method === "copyMessage").length, 8);
  assert.equal(f.calls.filter((c) => c.method === "pinChatMessage").length, 8);
  for (const c of f.calls.filter((c) => c.method === "pinChatMessage"))
    assert.equal(c.p.message_id, 100 + Number(c.p.chat_id));
  assert.equal((await f.s.get("last")).delivered, 8);
  assert.equal((await f.s.get("last")).pinned, 8);
  assert.equal(
    (await f.s.list({ prefix: "broadcast-item:", limit: 99 })).size,
    0,
  );
});
test("parallel broadcast persists recipient FloodWait and does not repeat confirmed copies", async (t) => {
  const f = fixture(t),
    j = batch(f, 4);
  j.update.parallel = true;
  let now = Date.now(),
    rejected = false;
  t.mock.method(Date, "now", () => now);
  f.control.fn = (m, p) => {
    if (m === "pinChatMessage" && p.chat_id === "2" && !rejected) {
      rejected = true;
      return { ...wait(60), scope: "chat" };
    }
  };
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  assert.equal(f.calls.filter((c) => c.method === "copyMessage").length, 4);
  assert.equal((await f.s.get("broadcast")).due, now + 60000);
  now += 59999;
  await f.fire(Actor);
  assert.equal(
    f.calls.filter((c) => c.method === "pinChatMessage" && c.p.chat_id === "2")
      .length,
    1,
  );
  now++;
  for (let i = 0; i < 5 && (await f.s.get("broadcast")); i++)
    await f.fire(Actor);
  assert.equal(f.calls.filter((c) => c.method === "copyMessage").length, 4);
  assert.equal(
    f.calls.filter((c) => c.method === "pinChatMessage" && c.p.chat_id === "2")
      .length,
    2,
  );
  assert.equal((await f.s.get("last")).pinned, 4);
});
test("parallel broadcast cancellation retains successful copies and never resumes pending pin", async (t) => {
  const f = fixture(t),
    j = batch(f, 4);
  j.update.parallel = true;
  f.control.fn = (m, p) =>
    m === "pinChatMessage" && p.chat_id === "2"
      ? { ...wait(60), scope: "chat" }
      : undefined;
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  await f.actor(Actor).fetch(request(message(2, "/cancel")));
  const before = f.calls.filter((c) => c.method === "pinChatMessage").length;
  await f.fire(Actor);
  await f.fire(Actor);
  assert.equal(
    f.calls.filter((c) => c.method === "pinChatMessage").length,
    before,
  );
  assert.equal((await f.s.get("last")).state, "cancelled");
  assert.equal((await f.s.get("last")).delivered, 4);
});
test("parallel ambiguous recipient remains in review without replay", async (t) => {
  const f = fixture(t),
    j = batch(f, 4);
  j.update.parallel = true;
  const base = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.endsWith("/copyMessage") && JSON.parse(init.body).chat_id === "2")
      throw Error("lost ACK");
    return base(url, init);
  });
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  const saved = await f.s.get("broadcast");
  assert.equal(saved.update.state, "review");
  assert.equal(saved.update.reported, true);
  assert.ok(await f.s.get("review:1:2:copy"));
  const count = f.calls.length;
  await f.fire(Actor);
  assert.equal(f.calls.length, count);
});

test("failed owner menu reconciles on owner contact and leaves verified scopes unchanged", async (t) => {
  const f = fixture(t);
  await f.s.put("activation:done", "registered");
  const menus = new Map();
  let fail = true;
  f.control.fn = (method, p) => {
    const key = JSON.stringify(p.scope);
    if (method === "setMyCommands") {
      if (p.scope.chat_id === 22 && fail) return { ok: false, error_code: 400 };
      menus.set(key, p.commands);
      return { ok: true, result: true };
    }
    if (method === "getMyCommands")
      return { ok: true, result: menus.get(key) ?? [] };
    if (method === "deleteMyCommands") {
      menus.delete(key);
      return { ok: true, result: true };
    }
  };
  const trigger = (owner) =>
    f.actor(Actor).fetch(
      new Request("https://internal/activation", {
        method: "POST",
        body: JSON.stringify({ owner }),
      }),
    );
  await trigger("11");
  for (let i = 0; i < 8; i++) await f.fire(Actor);
  assert.equal(
    JSON.parse(f.db.prepare("SELECT doc FROM bot_menu").get().doc)["22"],
    "rejected_400",
  );
  assert.equal(await f.s.get("menu:done"), false);
  const first = f.calls.length;
  await trigger("11");
  await f.fire(Actor);
  assert.equal(f.calls.length, first);
  fail = false;
  await trigger("22");
  for (let i = 0; i < 4; i++) await f.fire(Actor);
  assert.equal(
    JSON.parse(f.db.prepare("SELECT doc FROM bot_menu").get().doc)["22"],
    "verified",
  );
  assert.equal(await f.s.get("menu:done"), true);
  f.e.OWNER_IDS = "11";
  await trigger("11");
  for (let i = 0; i < 8; i++) await f.fire(Actor);
  assert.ok(
    f.calls.some(
      (x) => x.method === "deleteMyCommands" && x.p.scope.chat_id === 22,
    ),
  );
  assert.equal(
    JSON.parse(f.db.prepare("SELECT doc FROM bot_menu").get().doc)["22"],
    "removed",
  );
});
test("batched rate check preserves independent deadlines and exact global gate", async (t) => {
  const f = fixture(t),
    a = new Actor({ storage: f.limits }, f.e);
  const now = Date.now();
  const send = (data) =>
    a.fetch(
      new Request("https://internal/limits", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    );
  await send({ key: "chat:11", until: now + 60000 });
  await send({ key: "bot", until: now + 10000 });
  const r = await send({
    checks: [["bot", "chat:11"], ["bot", "chat:22"], ["method"]],
  });
  assert.deepEqual(await r.json(), [now + 60000, now + 10000, 0]);
  await send({ key: "chat:11", until: now + 5000 });
  assert.equal(
    Number(await (await send({ keys: ["chat:11"] })).text()),
    now + 60000,
  );
});

test("plain join welcome requires no identity fetch and retains user mentions", async (t) => {
  const f = fixture(t);
  delete f.e.BOT_USERNAME;
  delete f.e.BOT_DISPLAY_NAME;
  f.db.exec(
    "UPDATE config SET doc='" +
      JSON.stringify({ join: { text: "Hello {mention}" } }) +
      "'",
  );
  await f.actor().fetch(request(event()));
  await f.fire();
  assert.deepEqual(
    f.calls.map((c) => c.method),
    ["approveChatJoinRequest", "sendMessage"],
  );
  assert.equal(f.calls[1].p.text, "Hello Alice");
  assert.equal(f.calls[1].p.entities[0].type, "text_mention");
});
test("cold concurrent identity requests share a single getMe", async (t) => {
  const f = fixture(t);
  delete f.e.BOT_USERNAME;
  delete f.e.BOT_DISPLAY_NAME;
  f.control.fn = async (m) => {
    if (m === "getMe") {
      await new Promise((r) => setTimeout(r, 2));
      return {
        ok: true,
        result: { id: 1, is_bot: true, username: "new_bot", first_name: "New" },
      };
    }
  };
  const actor = f.actor(Actor);
  const trigger = () =>
    actor.fetch(
      new Request("https://internal/info-init", { method: "POST", body: "{}" }),
    );
  const replies = await Promise.all(Array.from({ length: 6 }, trigger));
  assert.ok(replies.every((r) => r.status === 200));
  assert.equal(f.calls.filter((c) => c.method === "getMe").length, 1);
});

test("protocol rejects malformed update shapes without throwing", () => {
  for (const value of [
    null,
    [],
    false,
    1,
    {},
    { update_id: 1, message: true },
    {
      update_id: 1,
      message: {
        from: { id: 11 },
        chat: { id: 11, type: "private" },
        message_id: 1,
        photo: {},
      },
    },
    {
      update_id: 1,
      message: {
        from: { id: 11 },
        chat: { id: 11, type: "private" },
        message_id: 1,
        entities: [{ offset: -1, length: 1, type: "bold" }],
      },
    },
    {
      update_id: 1,
      callback_query: {
        id: 5,
        data: "about:open",
        from: { id: 11 },
        message: { chat: { id: 11, type: "private" }, message_id: 1 },
      },
    },
    {
      update_id: 1,
      chat_join_request: { from: { id: 11 }, chat: { id: "-1" } },
    },
  ])
    assert.equal(route(value), undefined);
  assert.equal(route(message(1)), "user:11");
  assert.equal(route(event(1)), "join:1");
});
test("Telegram transport preserves 429 header even without JSON", async (t) => {
  const f = fixture(t),
    j = job();
  const x = new Journal(f.e, f.s, "q:1", j);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("not JSON", {
        status: 429,
        headers: { "Retry-After": "60" },
      }),
  );
  await assert.rejects(
    x.tg("send", "sendMessage", { chat_id: 11, text: "test" }),
    (e) => e instanceof Pause && e.until > Date.now() + 59000,
  );
  assert.equal(j.steps.send, undefined);
});
test("review checkpoint and uncertain receipt are written together", async (t) => {
  const f = fixture(t),
    j = job();
  const x = new Journal(f.e, f.s, "q:1", j);
  j.flight = { key: "send", method: "sendMessage", chat: 11 };
  const r = await x.tg("send", "sendMessage", { chat_id: 11, text: "test" });
  assert.equal(r.unknown, true);
  assert.equal((await f.s.get("q:1")).steps.send.unknown, true);
  assert.ok(await f.s.get("review:1:send"));
  assert.equal(f.calls.length, 0);
});

test("a missing active receipt cannot block a later valid command", async (t) => {
  const f = fixture(t);
  await f.s.put("active", "q:missing");
  await f.actor(Actor).fetch(request(message(2, "/settings")));
  await f.fire(Actor);
  assert.ok(f.calls.some((c) => c.method === "sendMessage"));
  assert.ok(await f.s.get("review:missing-active:q:missing"));
});
test("unknown recipient never discards another recipient's confirmed FloodWait", async (t) => {
  const f = fixture(t),
    j = batch(f, 8);
  j.update.parallel = true;
  let now = Date.now(),
    once = true;
  t.mock.method(Date, "now", () => now);
  f.control.fn = (method, p) => {
    if (method === "copyMessage" && p.chat_id === "1")
      return { ok: true, result: {} };
    if (method === "pinChatMessage" && p.chat_id === "2" && once) {
      once = false;
      return { ...wait(60), scope: "chat" };
    }
  };
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  let saved = await f.s.get("broadcast");
  assert.equal(saved.update.state, "active");
  assert.equal(saved.update.cursor, 0);
  assert.equal(saved.due, now + 60000);
  now += 59999;
  await f.fire(Actor);
  assert.equal(
    f.calls.filter((c) => c.method === "pinChatMessage" && c.p.chat_id === "2")
      .length,
    1,
  );
  now++;
  for (let i = 0; i < 8; i++) await f.fire(Actor);
  saved = await f.s.get("broadcast");
  assert.equal(saved.update.state, "review");
  assert.equal(saved.update.delivered, 7);
  assert.equal(saved.update.pinned, 7);
  assert.equal(saved.update.unresolved, 1);
  assert.equal(f.calls.filter((c) => c.method === "copyMessage").length, 8);
  assert.equal(
    f.calls.filter((c) => c.method === "pinChatMessage" && c.p.chat_id === "2")
      .length,
    2,
  );
});

test("broadcast lost aggregate acknowledgement reloads checkpoint instead of duplicating counts", async (t) => {
  const f = fixture(t),
    j = batch(f, 8);
  j.update.parallel = true;
  const txn = f.s.transaction.bind(f.s);
  let lost = false;
  f.s.transaction = async (fn) => {
    const before = f.s.map.has("broadcast-item:1:1");
    const out = await txn(fn);
    if (before && !f.s.map.has("broadcast-item:1:1") && !lost) {
      lost = true;
      throw Error("lost durable acknowledgement");
    }
    return out;
  };
  await f.s.put("broadcast", j);
  await f.fire(Actor);
  assert.equal(lost, true);
  assert.equal((await f.s.get("broadcast")).update.delivered, 4);
  for (let i = 0; i < 8 && (await f.s.get("broadcast")); i++)
    await f.fire(Actor);
  assert.equal(f.calls.filter((c) => c.method === "copyMessage").length, 8);
  assert.equal((await f.s.get("last")).delivered, 8);
});

test("corrupt join checkpoint is quarantined without blocking healthy joins", async (t) => {
  const f = fixture(t);
  await f.actor().fetch(request(event(1)));
  await f.actor().fetch(request(event(2)));
  const key = [...f.s.map.keys()].find(
    (k) => k.startsWith("due:") && k.endsWith("0000000000000001"),
  );
  await f.s.put(key, { broken: true });
  await f.fire();
  assert.ok(await f.s.get("quarantine:" + key));
  assert.ok(await f.s.get("review:corrupt:" + key));
  assert.equal(
    f.calls.filter((c) => c.method === "approveChatJoinRequest").length,
    1,
  );
  assert.equal(
    f.calls.find((c) => c.method === "approveChatJoinRequest").p.user_id,
    2,
  );
  assert.equal(await f.s.get("size"), 0);
});
test("invalid command checkpoint is retained for review, later command proceeds", async (t) => {
  const f = fixture(t);
  await f.actor(Actor).fetch(request(message(1, "/settings")));
  await f.actor(Actor).fetch(request(message(2, "/settings")));
  const key = "q:0000000000000001";
  await f.s.put(key, { broken: true });
  await f.fire(Actor);
  await f.fire(Actor);
  assert.ok(await f.s.get("quarantine:" + key));
  assert.equal(f.calls.filter((c) => c.method === "sendMessage").length, 1);
});

test("mixed join batch preserves idempotent counters after a lost SQL acknowledgment", async (t) => {
  const f = fixture(t);
  await f.actor().fetch(request(event(1)));
  await f.actor().fetch(request(event(2)));
  f.control.lost = true;
  await f.fire();
  assert.equal(
    f.calls.filter((c) => c.method === "approveChatJoinRequest").length,
    2,
  );
  const pending = await f.s.list({ prefix: "due:", limit: 10 });
  assert.ok(pending.size > 0);
  const now = Math.max(...[...pending.values()].map((j) => j.due));
  t.mock.method(Date, "now", () => now);
  for (let i = 0; i < 3; i++) await f.fire();
  assert.equal(f.db.prepare("SELECT approved FROM stats").get().approved, 2);
  assert.equal(
    f.calls.filter((c) => c.method === "approveChatJoinRequest").length,
    2,
  );
  assert.equal(f.db.prepare("SELECT count(*) n FROM effects").get().n, 0);
});
