import {
  cmd,
  extract,
  owner,
  page,
  panel,
  post,
  validUrl,
  type Data,
} from "./ui";
import { Journal, Review, cancelled, type Job } from "./journal";
import { welcome } from "./content";
import { withBotInfo } from "./bot-info";
import { accountJoin, type JoinAccountingBatch } from "./accounting";
import commands from "../scripts/menu.json";
const needsIdentity = (text: unknown) =>
  typeof text === "string" && /\{bot_(?:name|mention)\}/.test(text);
export async function join(x: Journal, accounting?: JoinAccountingBatch) {
  const a = x.j.update.chat_join_request;
  const r = await x.tg("approve", "approveChatJoinRequest", {
    chat_id: a.chat.id,
    user_id: a.from.id,
  });
  const snapshot = await x.once("account", async () => {
    const kind = r.ok ? "approved" : r.unknown ? "unresolved" : "failed";
    const welcome = !!(r.ok && a.user_chat_id);
    const saved = accounting
      ? await accounting.account(x.j.id, kind, welcome)
      : await accountJoin(x.e, x.j.id, kind, welcome);
    return JSON.parse(saved.patch ?? "null");
  });
  if (snapshot) {
    const { method, payload } = post(
      needsIdentity(snapshot.text) ? await withBotInfo(x.e) : x.e,
      { join: snapshot },
      a.from,
      a.chat,
      "join",
    );
    await x.tg("welcome", method, { chat_id: a.user_chat_id, ...payload });
  }
}
export type Result = { ui?: Data; broadcast?: Job };
const prompts: Data = {
  edit: "Send a caption up to 1,024 UTF-16 units.\n<code>{user_name}</code> — user name\n<code>{mention}</code> — linked user\n<code>{bot_name}</code> — bot name\n<code>{bot_mention}</code> — linked bot",
  add: "Send an image or GIF up to 10 MiB for the welcome message.",
  setJoin:
    "Send the text or media to deliver after approval. Use <code>{mention}</code>, <code>{chat}</code> and <code>{bot_mention}</code> to personalize it.",
};
export async function handle(x: Journal, previous: Data): Promise<Result> {
  const { j, s } = x,
    e = x.e,
    uid = j.uid,
    q = j.update.callback_query,
    m = j.update.message ?? q?.message ?? {},
    u = q?.from ?? m.from;
  const admin = owner(e, uid),
    command = q ? "" : cmd(m),
    data = q?.data;
  const ui = structuredClone(previous),
    out: Result = { ui };
  const call = (key: string, method: string, p: Data) =>
    x.tg(key, method, { chat_id: uid, ...p });
  const cleanup = async (...ids: number[]) => {
    const message_ids = [...new Set(ids.filter(Boolean))];
    if (message_ids.length)
      await call("clean", "deleteMessages", { message_ids });
  };
  const say = (text: string, key = "say") =>
    call(key, "sendMessage", {
      text: "<i>" + text + "</i>",
      parse_mode: "HTML",
    });
  const answer = (text?: string) =>
    x.tg("answer", "answerCallbackQuery", {
      callback_query_id: q.id,
      text,
      show_alert: !!text,
    });
  const warn = async (text: string) => {
    const r = await say(text, "warn");
    if (r.mid) {
      await cleanup(ui.prompt);
      ui.prompt = r.mid;
    }
    return out;
  };
  if (j.update.expire) {
    if (ui.expires === j.update.expire) {
      const r = await say(
        "Broadcast cancelled because no message arrived within 30 seconds.",
      );
      if (r.mid) await cleanup(ui.mid);
      return { ui: { mid: r.mid } };
    }
    return {};
  }
  if (
    !admin &&
    command !== "/start" &&
    !["about:open", "about:back"].includes(data)
  ) {
    if (q) await answer("This action is unavailable.");
    return {};
  }
  if (
    !q &&
    command.startsWith("/") &&
    !commands.some((v) => "/" + v.command === command)
  )
    return {};
  if (!q && !command.startsWith("/") && !ui.input) return {};
  const { rev, c: old } = await x.config(),
    c = structuredClone(old);
  let version = rev;
  async function change(patch: Data) {
    Object.assign(c, patch);
    for (const k in c) if (c[k] === null) delete c[k];
    const ok = await x.effect("save", c, rev);
    if (ok) version++;
    return ok;
  }
  async function show(
    key: string,
    fresh = false,
    input?: string,
    notice?: string,
    remove: number[] = [],
  ) {
    const token = "v" + j.id,
      nested = fresh ? key === "settings" : ui.nested;
    const body = page(
      c,
      key,
      nested,
      token,
      key === "settings" ? await withBotInfo(e) : undefined,
    );
    let r = fresh
      ? await call("fresh", "sendMessage", body)
      : await call("edit", "editMessageText", { message_id: ui.mid, ...body });
    if (!fresh && r.replace) r = await call("replace", "sendMessage", body);
    if (!r.ok) return {};
    const mid = r.mid ?? ui.mid;
    const next: Data = {
      mid,
      nested,
      page: key,
      rev: version,
      actions: body.reply_markup.inline_keyboard
        .flat()
        .map((b) => b.callback_data),
      input,
    };
    const ids = [ui.prompt, ui.preview, ...remove];
    if ((fresh || key !== ui.page) && ui.labelId) ids.push(ui.labelId);
    if (mid !== ui.mid) ids.push(ui.mid);
    if (notice) {
      const p = await say(notice, "notice");
      if (!p.mid && input) {
        // Keep the old prompt visible when Telegram rejects a replacement.
        next.prompt = ui.prompt;
        ids.shift();
      } else next.prompt = p.mid;
    }
    await cleanup(...ids);
    return { ui: next };
  }
  if (q) {
    if (["about:open", "about:back"].includes(data)) {
      if (
        ui.mid !== m.message_id ||
        ui.public !== data ||
        (data === "about:open" && c.about === false)
      ) {
        await answer("This page is unavailable. Please use /start.");
        return {};
      }
      await answer();
      const info = data === "about:open",
        p = post(
          await withBotInfo(e),
          c,
          u,
          m.chat,
          info ? "about" : "start",
          m,
        );
      let r = await call("public", p.method, p.payload);
      if (r.replace) {
        const fresh = post(
          await withBotInfo(e),
          c,
          u,
          m.chat,
          info ? "about" : "start",
        );
        r = await call("publicNew", fresh.method, fresh.payload);
        if (r.mid) {
          await cleanup(ui.mid);
          ui.mid = r.mid;
        }
      }
      if (r.ok) ui.public = info ? "about:back" : "about:open";
      return out;
    }
    if (
      ui.mid !== m.message_id ||
      ui.rev !== rev ||
      !ui.actions?.includes(data)
    ) {
      await answer("This page has changed. Open it again with the command.");
      return {};
    }
    const a = data.split("|")[1];
    if (a === "see") {
      await answer(
        (c.caption?.text ?? welcome.replace(/<[^>]+>/g, "")).slice(0, 200),
      );
      return {};
    }
    await answer();
    if (
      ["settings", "start", "join", "caption", "media", "buttons"].includes(a)
    )
      return show(a);
    if (a === "preview") {
      if (!c.join) return warn("No join message has been saved yet.");
      const p = post(
          needsIdentity(c.join?.text) ? await withBotInfo(e) : e,
          c,
          u,
          m.chat,
          "join",
        ),
        r = await call("preview", p.method, p.payload);
      if (r.mid) {
        await cleanup(ui.preview);
        ui.preview = r.mid;
      } else if (!r.unknown)
        return warn("Could not send the preview. Check the saved content.");
      return out;
    }
    if (prompts[a] || (/^b[1-4]$/.test(a) && !c[a]))
      return show(
        a,
        false,
        a,
        prompts[a] ??
          "Send the label for Button " + a[1] + " using 1–64 characters.",
      );
    const patches: Data = {
      reset: { caption: null },
      remove: { media: null },
      removeJoin: { join: null },
      toggle: { about: c.about === false },
    };
    const patch = patches[a] ?? (/^b[1-4]$/.test(a) ? { [a]: null } : null);
    if (!patch) throw new Review();
    if (!(await change(patch)))
      return warn("Settings changed. Please reopen this page.");
    return show(ui.page, false, undefined, "✨ Settings updated.");
  }
  if (command.startsWith("/")) {
    const roots: Data = {
      "/setstart": "start",
      "/settings": "settings",
      "/joinmessage": "join",
    };
    if (roots[command])
      return show(roots[command], true, undefined, undefined, [m.message_id]);
    const next: Data = {};
    let r: Data;
    switch (command) {
      case "/start": {
        const p = post(await withBotInfo(e), c, u, m.chat, "start");
        r = await call("start", p.method, p.payload);
        if (r.mid) console.info("Start reply confirmed");
        await x.effect("start");
        next.public = "about:open";
        break;
      }
      case "/default":
      case "/empty": {
        const reset = command === "/default";
        if (
          !(await change(
            reset
              ? {
                  caption: null,
                  media: null,
                  b1: null,
                  b2: null,
                  b3: null,
                  b4: null,
                }
              : { join: null },
          ))
        )
          return warn("Settings changed. Please retry the command.");
        r = await say(
          reset
            ? "✨ The default welcome message has been restored."
            : "✨ The saved join message has been disabled.",
        );
        break;
      }
      case "/commands":
        r = await call("commands", "sendMessage", {
          parse_mode: "HTML",
          text: panel(
            "Owner Commands",
            commands
              .map((v) => "/" + v.command + " — " + v.description)
              .join("\n"),
          ),
        });
        break;
      case "/stats": {
        const stats = await x.once(
          "readStats",
          async () =>
            await e.DB.prepare(
              "SELECT CAST(starts AS TEXT) starts,CAST(requests AS TEXT) requests,CAST(approved AS TEXT) approved,CAST(failed AS TEXT) failed,CAST(unresolved AS TEXT) unresolved,(SELECT count(*) FROM users) users FROM stats",
            ).first<Data>(),
        );
        const b = await x.once("last", async () => {
          const {
            state,
            delivered,
            failed,
            pinned,
            pinFailed,
            unresolved,
            pinUnresolved,
          } =
            (await s.get<Job>("broadcast"))?.update ??
            (await s.get<Data>("last")) ??
            {};
          return {
            state,
            delivered,
            failed,
            pinned,
            pinFailed,
            unresolved,
            pinUnresolved,
          };
        });
        if (!stats) throw Error();
        r = await call("stats", "sendMessage", {
          parse_mode: "HTML",
          text: panel(
            "JoinBot Statistics",
            `Database · Connected\nRegistered users · ${stats.users}\nJoin requests · ${stats.requests}\nSuccessfully approved · ${stats.approved}\nFailed approvals · ${stats.failed}\nUnconfirmed approvals · ${stats.unresolved}\nStart commands · ${stats.starts}\nWorker isolate uptime · ${Math.floor((Date.now() - boot) / 1000)}s` +
              (b.state ? "\n" + summary(b) : ""),
          ),
        });
        break;
      }
      case "/cancel":
        r = await say(
          j.update.stopped
            ? "✨ Broadcast cancelled."
            : "✨ Setup cancelled. Saved settings are unchanged.",
        );
        break;
      case "/broadcast":
      case "/pbroadcast":
        next.input = command;
        r = await say(
          "Send the message to broadcast to all registered users. " +
            (command === "/pbroadcast"
              ? "It will be pinned in each chat. "
              : "") +
            "Formatting, media and inline buttons will be preserved. Reply within 30 seconds or send /cancel.",
        );
        if (r.mid)
          next.expires = await x.once(
            "expires",
            async () => Date.now() + 30000,
          );
        break;
      default:
        return {};
    }
    if (!r.mid)
      return command === "/cancel"
        ? { ui: { ...ui, input: null, expires: null, actions: [] } }
        : {};
    next.mid = r.mid;
    await cleanup(ui.mid, ui.preview, ui.prompt, ui.labelId, m.message_id);
    return { ui: next };
  }
  const a = ui.input;
  if (!a) return {};
  if (a.startsWith("/")) {
    if (!ui.expires || j.at > ui.expires || (await cancelled(s, j))) return {};
    const busy = await x.once("busy", async () => !!(await s.get("broadcast")));
    if (busy)
      return warn(
        "A broadcast is active or needs review. Use /cancel to close it.",
      );
    const high = await x.once(
      "high",
      async () =>
        await e.DB.prepare("SELECT max(seq) AS n FROM users").first<number>(
          "n",
        ),
    );
    if (!high)
      return warn("No registered users are available for this broadcast.");
    const r = await say(
      "✨ Broadcast accepted. Use /cancel to stop delivery or /stats to check progress.",
    );
    if (!r.mid) return {};
    await cleanup(ui.mid, ui.prompt);
    return {
      ui: {},
      broadcast: {
        uid,
        id: j.id,
        at: j.at,
        due: 0,
        steps: {},
        update: {
          state: "active",
          parallel: true,
          source: m.message_id,
          markup: m.reply_markup,
          progress: r.mid,
          pin: a === "/pbroadcast",
          high,
          cursor: 0,
          delivered: 0,
          failed: 0,
          pinned: 0,
          pinFailed: 0,
          unresolved: 0,
          pinUnresolved: 0,
        },
      },
    };
  }
  if (ui.rev !== rev)
    return warn(
      "Settings changed. Reopen this page before sending new content.",
    );
  let patch: Data, target: string;
  if (a === "edit") {
    if (!m.text || m.text.length > 1024)
      return warn("Send a text caption up to 1,024 UTF-16 units.");
    patch = { caption: { text: m.text, entities: m.entities } };
    target = "caption";
  } else if (a === "add" || a === "setJoin") {
    const media = extract(m, a === "add");
    if (!media)
      return warn(
        a === "add"
          ? "Send an image or GIF up to 10 MiB."
          : "Send supported text or media up to 10 MiB.",
      );
    target = a === "add" ? "media" : "join";
    patch = { [target]: media };
  } else if (/^b[1-4]$/.test(a)) {
    if (!ui.label) {
      if (!m.text?.trim() || m.text.length > 64)
        return warn("Send a button label using 1–64 characters.");
      const r = await say(
        "Send the http:// or https:// URL for Button " + a[1] + ".",
      );
      if (r.mid) {
        await cleanup(ui.prompt);
        Object.assign(ui, {
          label: m.text,
          labelId: m.message_id,
          prompt: r.mid,
        });
      }
      return out;
    }
    if (!validUrl(m.text?.trim() ?? ""))
      return warn("Please send a valid HTTP or HTTPS URL.");
    target = "buttons";
    patch = { [a]: { text: ui.label, url: m.text.trim() } };
  } else throw new Review();
  if (!(await change(patch)))
    return warn("Settings changed. Your input was kept. Reopen this page.");
  return show(target, false, undefined, "✨ Changes saved successfully.", [
    ui.labelId,
    m.message_id,
  ]);
}
const boot = Date.now();
export function summary(b: Data) {
  const uncertain = b.unresolved ?? 0,
    pinUncertain = b.pinUnresolved ?? 0;
  return (
    `Broadcast ${b.state}. Delivered ${b.delivered}. Failed ${b.failed}. Pinned ${b.pinned}. Pin failures ${b.pinFailed}. Processed ${b.delivered + b.failed + uncertain}.` +
    (uncertain || pinUncertain
      ? ` Unconfirmed copies ${uncertain}. Unconfirmed pins ${pinUncertain}.`
      : "")
  );
}
