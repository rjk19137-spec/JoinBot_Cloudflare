import test from "node:test";
import assert from "node:assert/strict";
import { runtime, request, until, sleep } from "./runtime.mjs";
const failure = { ok: false, error_code: 403 };
const rate = (n) => ({
  ok: false,
  error_code: 429,
  parameters: { retry_after: n },
});
test("workerd with real SQLite DO alarms and D1", async (t) => {
  let mock,
    seq = 0;
  const { mf, calls, db, send, step, msg, click } = await runtime({
    respond: (m, p) => mock?.(m, p),
    inspect: true,
  });
  t.after(() => mf.dispose());
  const stats = () => db.prepare("SELECT * FROM stats").first();
  const config = async () =>
    JSON.parse((await db.prepare("SELECT doc FROM config").first()).doc);
  const keys = (p) => p.reply_markup?.inline_keyboard.flat() ?? [];
  const button = (r, a) =>
    keys(r.p).find((k) => k.callback_data?.endsWith("|" + a))?.callback_data;
  const press = (r, a, method = "editMessageText", uid = 11) => {
    const data = button(r, a);
    assert.ok(data, a + " missing from " + JSON.stringify(r.p));
    return step(click(r.id, data, uid), method);
  };
  const command = (c, uid = 11) => step(msg("/" + c, uid), "sendMessage");
  await t.test(
    "HTTPS webhook method, secret, size and malformed body",
    async () => {
      assert.equal(await send({}, {}, "GET"), 405);
      assert.equal(
        await send({}, { "X-Telegram-Bot-Api-Secret-Token": "test-secrex" }),
        403,
      );
      assert.equal(await send({}), 400);
      assert.equal(await send(null), 400);
      assert.equal(
        await send({
          update_id: 5,
          message: {
            from: { id: 11 },
            chat: { id: 11, type: "private" },
            message_id: 1,
            photo: {},
          },
        }),
        400,
      );
      assert.equal(await send({ x: "a".repeat(65536) }), 413);
      assert.equal(await send({ update_id: 1, chat_join_request: {} }), 400);
      assert.equal(
        await send(request(1), { "Content-Type": "text/plain" }),
        415,
      );
    },
  );
  await t.test("unauthorized commands and inputs have no effects", async () => {
    for (const c of [
      "stats",
      "broadcast",
      "pbroadcast",
      "joinmessage",
      "setstart",
      "settings",
      "cancel",
      "commands",
      "empty",
      "anything",
    ])
      assert.equal(await send(msg("/" + c, 77)), 200);
    assert.equal(calls.length, 0);
  });
  await t.test(
    "approval precedes welcome, duplicate suppressed, failed welcome does not alter counts",
    async () => {
      await db
        .prepare("UPDATE config SET doc=?")
        .bind(JSON.stringify({ join: { text: "Hi {mention} {chat}" } }))
        .run();
      mock = (m) => (m === "sendMessage" ? failure : undefined);
      const u = request(600);
      await Promise.all(Array.from({ length: 8 }, () => send(u)));
      const w = await until(() =>
        calls.find((c) => c.method === "sendMessage"),
      );
      assert.equal(w.p.chat_id, 600 + 2 ** 40);
      assert.equal(w.p.text, "Hi X Chat");
      assert.deepEqual(
        calls.map((c) => c.method),
        ["approveChatJoinRequest", "sendMessage"],
      );
      assert.equal((await stats()).approved, 1);
      mock = undefined;
    },
  );
  await t.test(
    "permanent refusal and ambiguous approval never trigger a welcome",
    async () => {
      const pos = calls.length;
      mock = (_, p) => (p.user_id === 601 ? failure : { ok: true, result: {} });
      await send(request(601));
      await send(request(602));
      await until(async () => (await stats()).requests === 3);
      assert.equal((await stats()).failed, 1);
      assert.equal((await stats()).unresolved, 1);
      assert.equal(calls.length, pos + 2);
      mock = undefined;
    },
  );
  await t.test(
    "real one-second alarm retries the same approval and counts once",
    async () => {
      let n = 0;
      mock = (m) =>
        m === "approveChatJoinRequest" && !n++ ? rate(1) : undefined;
      await send(request(603));
      const events = () => calls.filter((c) => c.p.user_id === 603);
      await until(() => events().length === 2);
      assert.ok(events()[1].time - events()[0].time >= 990);
      await until(async () => (await stats()).approved === 2);
      mock = undefined;
    },
  );
  await t.test(
    "private start registry, stale button and public About / Back",
    async () => {
      const u = msg("/start", 73);
      const r = await step(u, "sendPhoto");
      await send(u);
      assert.equal(r.p.photo, "cached");
      const a = await step(
        click(r.id, "about:open", 73, { photo: [{}] }),
        "editMessageCaption",
      );
      assert.equal(a.id, r.id);
      assert.match(a.p.caption, /✨ ᴀʙᴏᴜᴛ ᴍᴇ/);
      const b = await step(
        click(r.id, "about:back", 73, { photo: [{}] }),
        "editMessageCaption",
      );
      assert.match(b.p.caption, /✦ <b>𝐖𝐄𝐋𝐂𝐎𝐌𝐄 𝐓𝐎 𝐉𝐎𝐈𝐍 𝐁𝐎𝐓<\/b> ✦/);
      const stale = await step(
        click(r.id, "about:back", 73),
        "answerCallbackQuery",
      );
      assert.equal(stale.p.show_alert, true);
      assert.equal((await stats()).starts, 1);
      assert.equal(
        (await db.prepare("select count(*) n from users").first()).n,
        1,
      );
    },
  );
  await t.test(
    "direct roots, nested parent, forged cross-owner callback, stale action",
    async () => {
      const r = await command("settings");
      assert.ok(
        r.p.text.startsWith(
          '<b><u>Sᴇᴛᴛɪɴɢs</u></b>\n\n<i>✰ ɴᴀᴍᴇ: <a href="https://t.me/test_bot">JoinBot</a></i>\n\n<i>Configure Bot Settings Using the Buttons Below.</i>',
        ),
      );
      assert.equal(r.p.link_preview_options.is_disabled, true);
      assert.equal(keys(r.p).length, 2);
      const bad = await step(
        click(r.id, button(r, "start"), 22),
        "answerCallbackQuery",
      );
      assert.equal(bad.p.show_alert, true);
      const a = await press(r, "start");
      assert.equal(a.id, r.id);
      const stale = await press(r, "start", "answerCallbackQuery");
      assert.equal(stale.p.show_alert, true);
      const b = await press(a, "settings");
      assert.equal(b.p.text, r.p.text);
      assert.equal(b.p.link_preview_options.is_disabled, true);
      assert.equal(b.id, r.id);
      const c = await press(b, "join");
      assert.equal((await press(c, "settings")).id, r.id);
    },
  );
  await t.test(
    "caption edit, separate prompts, show, UTF-16 styling, reset",
    async () => {
      const root = await command("setstart");
      assert.ok(!button(root, "settings"));
      const a = await press(root, "caption");
      assert.ok((await press(a, "see", "answerCallbackQuery")).p.text);
      const prompt = await press(a, "edit", "sendMessage");
      assert.match(prompt.p.text, /^<i>/);
      assert.ok(!prompt.p.reply_markup);
      const retry = await step(msg("x".repeat(1025)), "sendMessage");
      assert.match(retry.p.text, /1,024/);
      const saved = await step(
        msg("Hi {mention}", 11, {
          entities: [{ type: "bold", offset: 0, length: 12 }],
        }),
        "editMessageText",
      );
      const start = await step(msg("/start", 73), "sendPhoto");
      assert.equal(start.p.caption, "Hi A😀");
      assert.equal(start.p.caption_entities[0].length, 6);
      await press(saved, "reset");
      assert.ok(!(await config()).caption);
    },
  );
  await t.test("media validation and reuse then removal", async () => {
    const a = await press(await command("setstart"), "media");
    await press(a, "add", "sendMessage");
    await step(msg("bad"), "sendMessage");
    const r = await step(
      msg(undefined, 11, { animation: { file_id: "gif" } }),
      "editMessageText",
    );
    assert.equal(
      (await step(msg("/start", 73), "sendAnimation")).p.animation,
      "gif",
    );
    await press(r, "remove");
    assert.ok(!(await config()).media);
  });
  await t.test(
    "button label and URL order, exact external labels and two rows, toggle off",
    async () => {
      let r = await press(await command("setstart"), "buttons");
      for (let i = 1; i <= 4; i++) {
        await press(r, "b" + i, "sendMessage");
        const label = msg(" MiXeD " + i);
        await step(label, "sendMessage");
        if (i === 1) await step(msg("javascript:x"), "sendMessage");
        r = await step(msg("https://example.org/" + i), "editMessageText");
      }
      const p = await step(msg("/start", 73), "sendPhoto");
      assert.deepEqual(
        p.p.reply_markup.inline_keyboard.map((r) => r.length),
        [2, 2, 1],
      );
      assert.equal(keys(p.p)[0].text, " MiXeD 1");
      r = await press(r, "b1");
      assert.ok(!(await config()).b1);
      await press(await press(r, "start"), "toggle");
    },
  );
  await t.test("removed command and scoped Join reset", async () => {
    const a = await command("joinmessage");
    assert.ok(!button(a, "settings"));
    await press(a, "setJoin", "sendMessage");
    const b = await step(msg("Custom {mention}"), "editMessageText");
    const p = await press(b, "preview", "sendMessage");
    assert.equal(p.p.text, "Custom A😀");
    const before = await config();
    assert.ok(before.b2);
    assert.equal(await send(msg("/default")), 200);
    const menu = await command("commands");
    assert.ok(!menu.p.text.includes("/default"));
    assert.deepEqual(await config(), before);
    await command("empty");
    const { join, ...start } = before;
    assert.equal(join.text, "Custom {mention}");
    assert.deepEqual(await config(), start);
  });
  await t.test("owner commands and statistics", async () => {
    assert.match((await command("commands")).p.text, /\/pbroadcast/);
    assert.match((await command("stats")).p.text, /Registered users/);
  });
  await t.test(
    "pin retry never repeats copy and preserves markup",
    async () => {
      let n = 0;
      mock = (m) => (m === "pinChatMessage" && !n++ ? rate(1) : undefined);
      await command("pbroadcast");
      const markup = {
        inline_keyboard: [[{ text: "Case", url: "https://example.org" }]],
      };
      const copy = await step(
        msg("Post", 11, { reply_markup: markup }),
        "copyMessage",
      );
      assert.deepEqual(copy.p.reply_markup, markup);
      await until(() => calls.find((c) => c.p.text?.includes("Pinned 1")));
      assert.equal(calls.filter((c) => c.method === "copyMessage").length, 1);
      assert.deepEqual(
        calls
          .filter((c) => c.method === "pinChatMessage")
          .map((c) => c.p.message_id),
        [copy.id, copy.id],
      );
      mock = undefined;
    },
  );
  await t.test(
    "uncertain copy requires review, cancel closes without resuming",
    async () => {
      mock = (m) =>
        m === "copyMessage" ? { ok: true, result: {} } : undefined;
      await command("broadcast");
      await step(msg("content"), "copyMessage");
      await until(() =>
        calls.find((c) => c.p.text?.includes("Broadcast review")),
      );
      await command("cancel");
      mock = undefined;
      await sleep(60);
      assert.equal(calls.filter((c) => c.method === "copyMessage").length, 2);
    },
  );
});

test("health and operator wake-up are isolated from Telegram", async (t) => {
  const { mf } = await runtime();
  t.after(() => mf.dispose());
  assert.equal((await mf.dispatchFetch("https://local/health")).status, 200);
  assert.equal(
    (
      await mf.dispatchFetch("https://local/recover", {
        method: "POST",
        headers: { "X-Recovery-Secret": "test-secret".repeat(4) },
      })
    ).status,
    403,
  );
});
test("D1 SQL row meter for one approved join and one new registration", async (t) => {
  const { mf, db } = await runtime();
  t.after(() => mf.dispose());
  const totals = [];
  for (const kind of ["approved", "start"]) {
    const id = totals.length + 1;
    const sql =
      kind === "approved"
        ? "INSERT OR IGNORE INTO effects(id,kind,patch) SELECT ?,?,CASE WHEN 1 THEN json_extract(doc,'$.join') END FROM config WHERE id=1"
        : "INSERT OR IGNORE INTO effects(id,kind,uid) VALUES(?,?,'77')";
    const stats = await db.batch([
      db.prepare(sql).bind(id, kind),
      db.prepare("SELECT patch FROM effects WHERE id=?").bind(id),
      db.prepare("DELETE FROM effects WHERE id=?").bind(id),
    ]);
    const reads = stats.reduce((a, r) => a + r.meta.rows_read, 0),
      writes = stats.reduce((a, r) => a + r.meta.rows_written, 0);
    assert.ok(writes > 0);
    totals.push({ kind, reads, writes });
  }
  console.log("Local D1 statement metadata", JSON.stringify(totals));
});
test("sample SQLite storage and DO handler duration in workerd", async (t) => {
  const { mf, send, db, calls } = await runtime({ meter: true });
  t.after(() => mf.dispose());
  await db
    .prepare("UPDATE config SET doc=?")
    .bind('{"join":{"text":"Hello"}}')
    .run();
  const ns = await mf.getDurableObjectNamespace("JOINS");
  const obj = ns.get(ns.idFromName("join:1"));
  const meter = async () =>
    await (await obj.fetch("https://internal/meter")).json();
  const before = await meter();
  assert.equal(await send(request(1)), 200);
  await until(() => calls.length === 2);
  const after = await until(async () => {
    const v = await meter();
    return v.alarms ? v : null;
  });
  assert.equal(after.requests, 1);
  console.log("Workerd DO sample", JSON.stringify({ before, after }));
});
test("owner inputs during join load, Join removal and two independent owners", async (t) => {
  const { mf, send, step, msg, click, calls, db } = await runtime({
    inspect: true,
  });
  t.after(() => mf.dispose());
  await db
    .prepare("UPDATE config SET doc=?")
    .bind('{"join":{"text":"Hello"}}')
    .run();
  const a = await step(msg("/joinmessage"), "sendMessage");
  const b = await step(msg("/settings", 22), "sendMessage");
  assert.notEqual(a.id, b.id);
  const remove = a.p.reply_markup.inline_keyboard
    .flat()
    .find((k) => k.callback_data.endsWith("|removeJoin"));
  const [edit, ...codes] = await Promise.all([
    step(click(a.id, remove.callback_data), "editMessageText"),
    ...Array.from({ length: 32 }, (_, i) => send(request(800 + i))),
  ]);
  assert.equal(edit.id, a.id);
  assert.ok(codes.every((c) => c === 200));
  await until(
    async () =>
      (await db.prepare("SELECT approved FROM stats").first("approved")) === 32,
  );
  assert.equal(
    calls.filter((c) => c.method === "approveChatJoinRequest").length,
    32,
  );
  assert.equal(await db.prepare("SELECT doc FROM config").first("doc"), "{}");
});

test("Start keeps buttons and text on rejected media only", async (t) => {
  const { mf, calls, msg, step } = await runtime({
    inspect: true,
    respond: (method, p) =>
      method === "sendPhoto"
        ? { ok: false, error_code: p.chat_id === 71 ? 400 : 403 }
        : undefined,
  });
  t.after(() => mf.dispose());
  const fallback = await step(msg("/start", 71), "sendMessage");
  assert.match(fallback.p.text, /𝐖𝐄𝐋𝐂𝐎𝐌𝐄/);
  assert.ok(fallback.p.reply_markup.inline_keyboard.length);
  await step(msg("/start", 72), "sendPhoto");
  assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
});
