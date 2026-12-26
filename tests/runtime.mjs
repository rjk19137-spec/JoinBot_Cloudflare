import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
export const secret = "test-secret".repeat(4);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn) {
  for (let i = 0; i < 300; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(15);
  }
  throw Error("Timed out: " + fn);
}
export async function runtime(options = {}) {
  let mid = 1000;
  const calls = [];
  const metered = options.meter
    ? {
        script:
          readFileSync("dist/index.js", "utf8") +
          `
 export class MeterJoin extends Join{
   requests=0; alarms=0; elapsed=0;
   async fetch(r){
     if(new URL(r.url).pathname==='/meter'){
       return Response.json({requests:this.requests,alarms:this.alarms,ms:this.elapsed,bytes:this.ctx.storage.sql.databaseSize,keys:(await this.ctx.storage.list()).size})
     }
     this.requests++;return super.fetch(r)
   }
   async alarm(){const start=Date.now();await super.alarm();this.elapsed+=Date.now()-start;this.alarms++}
 }`,
      }
    : { scriptPath: "dist/index.js" };
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      ...metered,
      compatibilityDate: "2026-12-17",
      bindings: {
        OWNER_IDS: "11,22",
        BOT_TOKEN: "123:example",
        BOT_DISPLAY_NAME: "JoinBot",
        BOT_USERNAME: "test_bot",
        DEFAULT_PHOTO_ID: "cached",
        WEBHOOK_SECRET: secret,
      },
      durableObjects: {
        JOINS: {
          className: options.meter ? "MeterJoin" : "Join",
          useSQLite: true,
        },
        ACTORS: { className: "Actor", useSQLite: true },
      },
      d1Databases: ["DB"],
      outboundService: async (r) => {
        const method = new URL(r.url).pathname.split("/").pop(),
          p = await r.json();
        const id = method.startsWith("edit") ? p.message_id : ++mid;
        calls.push({ method, p, id, time: performance.now() });
        const override = await options.respond?.(method, p);
        return Response.json(
          override ?? {
            ok: true,
            result: /^(send|copy|edit)/.test(method)
              ? { message_id: id }
              : true,
          },
        );
      },
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    const sql = readFileSync("migrations/0001.sql", "utf8")
      .replace(/^--.*$/gm, "")
      .replace(/CREATE TRIGGER[^]*?END;/g, (v) => v.replaceAll("\n", " "));
    await db.exec(sql.trim());
    for (const name of ["0002_bot_info.sql", "0003_bot_activation.sql", "0004_bot_menu.sql"]) await db.exec(readFileSync("migrations/"+name, "utf8").trim());
    const send = async (u, headers = {}, method = "POST") =>
      (
        await mf.dispatchFetch("https://local/telegram", {
          method,
          body: method === "GET" ? undefined : JSON.stringify(u),
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": secret,
            ...headers,
          },
        })
      ).status;
    let seq = 0;
    const msg = (text, uid = 11, extra = {}) => ({
      update_id: ++seq,
      message: {
        from: { id: uid, first_name: "A😀" },
        chat: { type: "private", id: uid },
        message_id: seq,
        text,
        ...extra,
      },
    });
    const click = (id, data, uid = 11, extra = {}) => ({
      update_id: ++seq,
      callback_query: {
        id: "q" + seq,
        data,
        from: { id: uid, first_name: "A😀" },
        message: {
          message_id: id,
          chat: { id: uid, type: "private" },
          ...extra,
        },
      },
    });
    async function step(u, method) {
      const pos = calls.length;
      assert.equal(await send(u), 200);
      return until(() =>
        calls
          .slice(pos)
          .find(
            (c) =>
              c.method === method &&
              !c.p.text?.includes("Changes saved successfully"),
          ),
      );
    }
    return { mf, calls, send, db, msg, click, step };
  } catch (err) {
    await mf.dispose();
    throw err;
  }
}
export const request = (i) => ({
  update_id: i,
  chat_join_request: {
    chat: { id: -1, title: "Chat" },
    from: { id: i, first_name: "X" },
    user_chat_id: i + 2 ** 40,
  },
});
