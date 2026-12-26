import { cmd, owner, type Data, type Env } from "./ui";
import { route, isObject } from "./protocol";
import { INFO_CRON } from "./bot-info";
import { reply } from "./queue";
export { route };
export { Actor } from "./actor";
export { Join } from "./join-actor";
function matches(value: string | null, expected: string | undefined) {
  if (!expected || expected.length < 32 || !value) return false;
  const enc = new TextEncoder(),
    a = enc.encode(expected),
    b = enc.encode(value);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}
export default {
  async scheduled(c: ScheduledController, e: Env) {
    if (
      e.ACTIVATION_CRON &&
      c.cron === e.ACTIVATION_CRON &&
      c.cron !== INFO_CRON
    ) {
      const activation = await e.ACTORS.getByName("bot-activation").fetch(
        "https://internal/activation",
        { method: "POST", body: "{}" },
      );
      if (!activation.ok) throw Error("Could not schedule webhook activation");
      return;
    }
    if (c.cron !== INFO_CRON) return;
    const r = await e.ACTORS.getByName("bot-info").fetch(
      "https://internal/info",
      { method: "POST", body: JSON.stringify({ time: c.scheduledTime }) },
    );
    if (!r.ok) throw Error("Could not schedule bot information refresh");
  },
  async fetch(r: Request, e: Env) {
    const url = new URL(r.url);
    if (url.protocol !== "https:") return reply(404);
    const configured =
      typeof e.WEBHOOK_SECRET === "string" &&
      /^[A-Za-z0-9_-]{32,256}$/.test(e.WEBHOOK_SECRET) &&
      typeof e.BOT_TOKEN === "string" &&
      /^[1-9]\d*:[A-Za-z0-9_-]+$/.test(e.BOT_TOKEN) &&
      typeof e.OWNER_IDS === "string" &&
      e.OWNER_IDS.split(/[,;\s]+/).some(
        (x) => /^[1-9]\d*$/.test(x) && Number.isSafeInteger(Number(x)),
      );
    if (url.pathname === "/health" && r.method === "GET") {
      if (!configured) return reply(503);
      try {
        return reply(
          (await e.DB.prepare("SELECT rev FROM config WHERE id=1").first())
            ? 200
            : 503,
        );
      } catch {
        return reply(503);
      }
    }
    if (url.pathname === "/ready" && r.method === "GET") {
      if (!configured) return reply(503);
      try {
        const row = await e.DB.prepare(
          "SELECT (SELECT rev FROM config WHERE id=1) AS rev,(SELECT status FROM bot_activation WHERE id=1) AS activation,(SELECT json_extract(doc,'$.id') FROM bot_info WHERE id=1) AS bot",
        ).first<{
          rev: number | null;
          activation: string | null;
          bot: number | null;
        }>();
        return reply(
          row &&
            row.rev !== null &&
            row.activation === "registered" &&
            String(row.bot) === e.BOT_TOKEN.split(":")[0]
            ? 200
            : 503,
        );
      } catch {
        return reply(503);
      }
    }
    if (url.pathname === "/initialize" && r.method === "POST") {
      if (
        e.RECOVERY_SECRET === e.WEBHOOK_SECRET ||
        !matches(r.headers.get("X-Recovery-Secret"), e.RECOVERY_SECRET)
      )
        return reply(403);
      const initialized = await e.ACTORS.getByName("bot-info").fetch(
        "https://internal/info-init",
        { method: "POST", body: "{}" },
      );
      return reply(initialized.ok ? 200 : 503);
    }
    const recovery = url.pathname === "/recover";
    if (url.pathname !== "/telegram" && !recovery) return reply(404);
    if (r.method !== "POST") return reply(405);
    if (!configured) {
      console.error(
        "Webhook configuration incomplete (required bindings missing).",
      );
      return reply(503);
    }
    if (recovery) {
      if (
        e.RECOVERY_SECRET === e.WEBHOOK_SECRET ||
        !matches(r.headers.get("X-Recovery-Secret"), e.RECOVERY_SECRET)
      )
        return reply(403);
    } else if (
      !matches(
        r.headers.get("X-Telegram-Bot-Api-Secret-Token"),
        e.WEBHOOK_SECRET,
      )
    )
      return reply(403);
    if (!/^application\/json\b/i.test(r.headers.get("Content-Type") || ""))
      return reply(415);
    let u: Data;
    try {
      const reader = r.body?.getReader();
      if (!reader) return reply(400);
      let count = 0;
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        count += value.length;
        if (count > 65536) {
          await reader.cancel();
          return reply(413);
        }
        chunks.push(value);
      }
      const decoded: unknown = JSON.parse(await new Blob(chunks).text());
      if (!isObject(decoded)) return reply(400);
      u = decoded;
    } catch {
      return reply(400);
    }
    if (recovery) {
      const target = u?.target;
      if (
        typeof target !== "string" ||
        !/^(limits|bot-info|bot-activation|user:[1-9][0-9]{0,18}|join:([0-9]|[12][0-9]|3[01]))$/.test(
          target,
        )
      )
        return reply(400);
      try {
        return await (target.startsWith("join:") ? e.JOINS : e.ACTORS)
          .getByName(target)
          .fetch("https://internal/repair", { method: "POST" });
      } catch {
        return reply(503);
      }
    }
    const name = route(u);
    if (!name) return reply(400);
    if (name === "ignore") return reply();
    if (
      u.message &&
      !owner(e, u.message.from.id) &&
      cmd(u.message) !== "/start"
    )
      return reply();
    try {
      const accepted = await (u.chat_join_request ? e.JOINS : e.ACTORS)
        .getByName(name)
        .fetch("https://internal/accept", {
          method: "POST",
          body: JSON.stringify(u),
        });
      if (
        accepted.ok &&
        u.message &&
        owner(e, u.message.from.id) &&
        ["/commands", "/start"].includes(cmd(u.message))
      ) {
        try {
          await e.ACTORS.getByName("bot-activation").fetch(
            "https://internal/activation",
            {
              method: "POST",
              body: JSON.stringify({ owner: String(u.message.from.id) }),
            },
          );
        } catch {
          console.error("Command menu setup could not be queued");
        }
      }
      return accepted;
    } catch {
      return reply(503);
    }
  },
};
