// Explicit operator tool. No automatic registration during startup or CI.
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { createHash } from "node:crypto";
import menu from "./menu.json" with { type: "json" };
import { pathToFileURL } from "node:url";
export function menus(current, former) {
  const set = new Set(current);
  const calls = [["setMyCommands", { commands: menu.slice(0, 1) }]];
  for (const id of new Set(former))
    if (!set.has(id))
      calls.push([
        "deleteMyCommands",
        { scope: { type: "chat", chat_id: id } },
      ]);
  for (const id of set)
    calls.push([
      "setMyCommands",
      { commands: menu, scope: { type: "chat", chat_id: id } },
    ]);
  return calls;
}
export function registration(url, secret) {
  const u = new URL(url);
  if (
    u.protocol !== "https:" ||
    u.pathname !== "/telegram" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !/^[a-zA-Z0-9_-]{32,256}$/.test(secret ?? "")
  )
    throw Error();
  return {
    url,
    secret_token: secret,
    drop_pending_updates: false,
    allowed_updates: ["chat_join_request", "message", "callback_query"],
  };
}
async function main() {
  const {
    BOT_TOKEN,
    OWNER_IDS,
    WEBHOOK_SECRET,
    WEBHOOK_URL,
    EXPECTED_BOT_ID,
    OWNER_CHAT_ID,
    DEFAULT_PHOTO_ID,
    FORMER_OWNER_IDS,
  } = process.env;
  const [mode, confirm] = process.argv.slice(2);
  if (
    !BOT_TOKEN ||
    !EXPECTED_BOT_ID ||
    BOT_TOKEN.split(":")[0] !== EXPECTED_BOT_ID ||
    process.env.CI
  )
    throw Error();
  if (mode !== "info" && confirm !== "--confirm-" + EXPECTED_BOT_ID)
    throw Error();
  async function call(method, data = {}) {
    for (;;) {
      const body = data instanceof FormData ? data : JSON.stringify(data);
      const res = await fetch(
        "https://api.telegram.org/bot" + BOT_TOKEN + "/" + method,
        {
          method: "POST",
          body,
          headers:
            typeof body === "string"
              ? { "Content-Type": "application/json" }
              : {},
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        },
      );
      const r = await res.json();
      if (r.ok) return r.result;
      const n = r.parameters?.retry_after;
      if (!Number.isSafeInteger(n) || n < 1) throw Error();
      const due = Date.now() + n * 1000;
      while (Date.now() < due)
        await wait(Math.min(2147483647, due - Date.now()));
    }
  }
  const me = await call("getMe");
  if (String(me.id) !== EXPECTED_BOT_ID) throw Error();
  if (mode === "info") {
    const info = await call("getWebhookInfo");
    console.log({
      bot: me.id,
      username: me.username,
      displayName: me.first_name,
      active: !!info.url,
      matches: info.url === WEBHOOK_URL,
      pending: info.pending_update_count,
      lastErrorDate: info.last_error_date,
    });
  } else if (mode === "set") {
    const data = registration(WEBHOOK_URL, WEBHOOK_SECRET);
    const current = await call("getWebhookInfo");
    if (current.url && current.url !== WEBHOOK_URL) throw Error();
    await call("setWebhook", data);
  } else if (mode === "remove") {
    if (!WEBHOOK_URL || (await call("getWebhookInfo")).url !== WEBHOOK_URL)
      throw Error();
    await call("deleteWebhook", { drop_pending_updates: false });
  } else if (mode === "menus") {
    const parse = (s) => s?.split(/[,;\s]+/).filter(Boolean) ?? [];
    const ids = parse(OWNER_IDS),
      old = parse(FORMER_OWNER_IDS);
    if (
      !ids.length ||
      ![...ids, ...old].every((id) => /^[1-9]\d{0,18}$/.test(id))
    )
      throw Error();
    for (const [method, p] of menus(ids, old)) await call(method, p);
  } else if (mode === "upload-default") {
    if (
      DEFAULT_PHOTO_ID ||
      !OWNER_CHAT_ID ||
      !OWNER_IDS?.split(/[,;\s]+/).includes(OWNER_CHAT_ID)
    )
      throw Error();
    const bytes = readFileSync(
      new URL("../assets/default_start.jpg", import.meta.url),
    );
    if (
      createHash("sha256").update(bytes).digest("hex") !==
      "3ed050a4975c8503940e222a1587cd01f12d9d09eb01d7c578224ec4e7462260"
    )
      throw Error();
    const path = "private/default-photo.json";
    writeFileSync(path, JSON.stringify({ bot: me.id, state: "review" }), {
      flag: "wx",
      mode: 0o600,
    });
    const data = new FormData();
    data.append("chat_id", OWNER_CHAT_ID);
    data.append(
      "photo",
      new Blob([bytes], { type: "image/png" }),
      "default.png",
    );
    const result = await call("sendPhoto", data);
    writeFileSync(
      path,
      JSON.stringify({
        bot: me.id,
        file_id: result.photo.at(-1).file_id,
        message: result.message_id,
      }),
    );
  } else throw Error();
  console.log("Operation confirmed.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error(
      "Operation unconfirmed. Check configuration and Telegram state before retrying.",
    );
    process.exitCode = 1;
  });
