// Run from the repository root. No credentials in generated Wrangler config.
import { configure } from "./configure.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const {
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: token,
  BOT_TOKEN,
  OWNER_IDS,
  WORKER_NAME,
} = process.env;
const id = BOT_TOKEN?.split(":")[0];
const name = WORKER_NAME || (id && "joinbot-" + id);
if (!/^[a-f0-9]{32}$/.test(account || "") || !token)
  throw Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN");
if (!name || !/^[a-z][a-z0-9-]{0,60}[a-z0-9]$/.test(name))
  throw Error("Supply BOT_TOKEN for setup or WORKER_NAME for an update");
const worker = "/workers/scripts/" + name;
async function api(path, body, method = body ? "POST" : "GET") {
  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + path, {
    method,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  const data = await res.json();
  if (!res.ok || !data.success) throw Error(method + " " + path + " failed (" + res.status + ")");
  return data.result;
}
const { subdomain } = await api("/workers/subdomain");
if (!subdomain) throw Error("Enable workers.dev in the Cloudflare account first");
const base = "https://" + name + "." + subdomain + ".workers.dev";
const exists = (await api("/workers/scripts")).some((x) => x.id === name);
let db;
const secrets = {};
if (exists) {
  const { bindings } = await api(worker + "/settings");
  const has = (name, type) => bindings.some((b) => b.name === name && b.type === type);
  const binding = bindings.find((b) => b.name === "DB" && b.type === "d1");
  if (!binding || !has("ACTORS", "durable_object_namespace") ||
      !has("JOINS", "durable_object_namespace") ||
      !["OWNER_IDS", "BOT_TOKEN", "WEBHOOK_SECRET", "RECOVERY_SECRET"].every((k) => has(k, "secret_text")) ||
      !bindings.some((b) => b.name === "WEBHOOK_URL" && b.text === base + "/telegram"))
    throw Error("Refusing to overwrite an unrelated Worker");
  db = await api("/d1/database/" + binding.id);
  const rows = await query("SELECT json_extract(doc,'$.id') AS bot FROM bot_info WHERE id=1");
  if (id && String(rows[0]?.bot) !== id) throw Error("Bot identity mismatch");
  console.log("Updating", name, "with existing secrets and database", db.name);
} else {
  if (!/^[1-9]\d*:[\w-]+$/.test(BOT_TOKEN || "") ||
      !OWNER_IDS?.split(/[,;\s]+/).every((v) => /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))))
    throw Error("Supply BOT_TOKEN and comma-separated OWNER_IDS");
  const telegram = async (method) => {
    try {
      const response = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/" + method, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      });
      const result = await response.json();
      if (result.ok) return result.result;
    } catch {}
    throw Error("Telegram preflight failed at " + method);
  };
  if (String((await telegram("getMe")).id) !== id) throw Error("Invalid identity");
  const current = await telegram("getWebhookInfo");
  if (current.url && current.url !== base + "/telegram") throw Error("Different webhook already active");
  secrets.BOT_TOKEN = BOT_TOKEN;
  secrets.OWNER_IDS = OWNER_IDS;
  secrets.WEBHOOK_SECRET = randomBytes(32).toString("hex");
  secrets.RECOVERY_SECRET = randomBytes(32).toString("hex");
  const matches = (await api("/d1/database?name=" + name)).filter((x) => x.name === name);
  if (matches.length) {
    db = matches[0];
    const existing = await query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != '_cf_KV'");
    if (existing.length) throw Error("Database already in use. Pick a unique WORKER_NAME");
  } else {
    db = await api("/d1/database", { name });
  }
}
async function query(sql) {
  return (await api("/d1/database/" + db.uuid + "/query", { sql }))[0].results;
}
const activation = randomUUID();
const config = ".joinbot-" + activation + ".toml";
const temp = mkdtempSync(join(tmpdir(), "joinbot-"));
const secretFile = join(temp, "secrets.json");
const run = (...args) => {
  const env = { ...process.env, CI: "true" };
  delete env.BOT_TOKEN;
  delete env.OWNER_IDS;
  execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args, "--config", config], {
    stdio: "inherit", env,
  });
};
try {
  const template = configure(name, db.uuid, db.name);
  writeFileSync(config, template + "\n[vars]\nWEBHOOK_URL = \"" + base +
    "/telegram\"\nACTIVATION_ID = \"" + activation + "\"\nACTIVATION_CRON = \"* * * * *\"\n", { flag: "wx" });
  const args = [];
  if (!exists) {
    writeFileSync(secretFile, JSON.stringify(secrets), { mode: 0o600 });
    args.push("--secrets-file", secretFile);
  }
  run("deploy", "--dry-run");
  run("d1", "migrations", "apply", "DB", "--remote");
  const previous = (await query("SELECT updated_at FROM bot_activation WHERE id=1"))[0]?.updated_at;
  run("deploy", ...args);
  const schedules = (await api(worker + "/schedules")).schedules.map(({ cron }) => ({ cron }));
  await api(worker + "/schedules", [...schedules, { cron: "* * * * *" }], "PUT");
  try {
    let ready = false;
    for (let n = 0; n < 100; n++) {
      await wait(10000);
      const [row] = await query("SELECT status,updated_at FROM bot_activation WHERE id=1");
      if (!row || row.updated_at === previous) continue;
      if (row.status !== "registered") throw Error("Activation stopped at " + row.status);
      if ((await fetch(base + "/ready", { redirect: "error", signal: AbortSignal.timeout(10000) })).ok) {
        console.log("Telegram registration verified", base + "/ready");
        ready = true;
        break;
      }
      throw Error("Worker not ready");
    }
    if (!ready) throw Error("Activation timed out");
  } finally {
    await api(worker + "/schedules", schedules, "PUT");
  }
} finally {
  rmSync(temp, { force: true, recursive: true });
  rmSync(config, { force: true });
}
