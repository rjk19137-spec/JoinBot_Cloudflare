import { about, welcome } from "./content";
export type Data = Record<string, any>;
export interface Env {
  JOINS: DurableObjectNamespace;
  DB: D1Database;
  ACTORS: DurableObjectNamespace;
  WEBHOOK_SECRET: string;
  RECOVERY_SECRET?: string;
  WEBHOOK_URL?: string;
  ACTIVATION_ID?: string;
  ACTIVATION_CRON?: string;
  BOT_TOKEN: string;
  OWNER_IDS: string;
  BOT_USERNAME: string;
  BOT_DISPLAY_NAME: string;
  DEFAULT_PHOTO_ID?: string;
}
let ownerCache: { source: string; ids: Set<string> } | undefined;
export const owner = (e: Env, id: number) => {
  if (typeof e.OWNER_IDS !== "string") return false;
  if (!ownerCache || ownerCache.source !== e.OWNER_IDS)
    ownerCache = {
      source: e.OWNER_IDS,
      ids: new Set(e.OWNER_IDS.split(/[,;\s]+/).filter(Boolean)),
    };
  return ownerCache.ids.has(String(id));
};
export const cmd = (m: Data) =>
  m.text?.trim().split(/[\s@]/)[0]?.toLowerCase() ?? "";
export const esc = (v: string) =>
  v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function validUrl(s: string) {
  try {
    const u = new URL(s);
    return (
      /^https?:\/\/[^/?#]+/i.test(s) &&
      !/[\\\s\x00-\x1f\x7f]/.test(s) &&
      !u.username &&
      !u.password &&
      u.port !== "0" &&
      s.length <= 2048
    );
  } catch {
    return false;
  }
}
export function render(
  e: Env,
  user: Data,
  chat: Data,
  source: string,
  entities: Data[] = [],
  html = false,
) {
  const name =
    [user.first_name, user.last_name].filter(Boolean).join(" ") || "there";
  const url = e.BOT_USERNAME
    ? "https://t.me/" + e.BOT_USERNAME.replace(/^@/, "")
    : undefined;
  const values: Data = {
    mention: name,
    user_name: name,
    bot_mention: e.BOT_DISPLAY_NAME,
    bot_name: e.BOT_DISPLAY_NAME,
    chat: chat.title || chat.username || chat.first_name || "this chat",
  };
  const links: Data[] = [],
    changes: Data[] = [];
  let delta = 0;
  const text = source.replace(
    /\{(mention|user_name|bot_name|bot_mention|chat)\}/g,
    (raw, key, i) => {
      if (
        (key === "bot_name" || key === "bot_mention") &&
        (!e.BOT_DISPLAY_NAME || (key === "bot_mention" && !url))
      )
        throw Error("Bot identity unavailable");
      const v = values[key],
        link =
          key === "mention"
            ? { type: "text_mention", user }
            : key === "bot_mention"
              ? { type: "text_link", url }
              : null;
      if (html)
        return link
          ? `<a href="${key === "mention" ? "tg://user?id=" + user.id : url}">${esc(v)}</a>`
          : esc(v);
      if (link) links.push({ ...link, offset: i + delta, length: v.length });
      changes.push({ i, end: i + raw.length, start: i + delta, len: v.length });
      delta += v.length - raw.length;
      return v;
    },
  );
  function map(pos: number, end = false) {
    let d = 0;
    for (const c of changes) {
      if (pos <= c.i) break;
      if (pos < c.end) return c.start + (end ? c.len : 0);
      d = c.start + c.len - c.end;
    }
    return pos + d;
  }
  return {
    text,
    entities: [
      ...(entities || []).map((x) => ({
        ...x,
        offset: map(x.offset),
        length: map(x.offset + x.length, true) - map(x.offset),
      })),
      ...links,
    ].sort((a, b) => a.offset - b.offset || b.length - a.length),
  };
}
const media: Data = {
  photo: "Photo",
  animation: "Animation",
  video: "Video",
  document: "Document",
  voice: "Voice",
  audio: "Audio",
  video_note: "VideoNote",
  sticker: "Sticker",
};
export function extract(m: Data, start = false) {
  const k = Object.keys(media).find((k) => m[k]);
  if (!k)
    return !start && m.text
      ? { text: m.text, entities: m.entities, reply_markup: m.reply_markup }
      : null;
  const item = k === "photo" ? m.photo.at(-1) : m[k];
  if (!item?.file_id || item.file_size > 10485760) return null;
  if (
    start &&
    !["photo", "animation"].includes(k) &&
    !(
      k === "document" &&
      (item.mime_type === "image/gif" || /\.gif$/i.test(item.file_name))
    )
  )
    return null;
  const base = {
    kind: k,
    file: item.file_id,
    has_spoiler: m.has_media_spoiler,
    show_caption_above_media: m.show_caption_above_media,
  };
  return start
    ? base
    : {
        ...base,
        text: m.caption,
        entities: m.caption_entities,
        reply_markup: m.reply_markup,
      };
}
const btn = (text: string, callback_data: string) => ({ text, callback_data });
const back = (action: string) => btn("❮❮ ʙᴀᴄᴋ", action);
export function keyboard(c: Data) {
  const rows: Data[][] = [];
  for (const i of [1, 3]) {
    const row = [c["b" + i], c["b" + (i + 1)]].filter(Boolean);
    if (row.length) rows.push(row);
  }
  if (c.about !== false) rows.push([btn("ᴀʙᴏᴜᴛ", "about:open")]);
  return { inline_keyboard: rows };
}
export function post(
  e: Env,
  c: Data,
  u: Data,
  chat: Data,
  mode: "start" | "join" | "about",
  edit?: Data,
) {
  const join = mode === "join",
    info = mode === "about";
  const d = join ? c.join : c.caption;
  const file = join
    ? d
    : (c.media ??
      (e.DEFAULT_PHOTO_ID ? { kind: "photo", file: e.DEFAULT_PHOTO_ID } : {}));
  const k = edit ? Object.keys(media).find((k) => edit[k]) : file.kind;
  const html = info || !d;
  const r = render(
    e,
    u,
    chat,
    info ? about : (d?.text ?? (join ? "" : welcome)),
    d?.entities,
    html,
  );
  const p: Data = {
    reply_markup: join
      ? d.reply_markup
      : info
        ? { inline_keyboard: [[back("about:back")]] }
        : keyboard(c),
  };
  if (edit) p.message_id = edit.message_id;
  if (k && !edit) {
    p[k] = file.file;
    if (file.has_spoiler) p.has_spoiler = true;
    if (file.show_caption_above_media) p.show_caption_above_media = true;
  }
  if (!k || !["sticker", "video_note"].includes(k)) {
    p[k ? "caption" : "text"] = r.text;
    if (html) p.parse_mode = "HTML";
    else if (r.entities.length)
      p[k ? "caption_entities" : "entities"] = r.entities;
    if (!k) p.link_preview_options = { is_disabled: true };
  }
  return {
    method: edit
      ? k
        ? "editMessageCaption"
        : "editMessageText"
      : "send" + (k ? media[k] : "Message"),
    payload: p,
  };
}
const caps = "ᴀʙᴄᴅᴇғɢʜɪᴊᴋʟᴍɴᴏᴘǫʀsᴛᴜᴠᴡxʏᴢ";
function heading(title: string) {
  return title
    .toLowerCase()
    .replace(/[a-z]/g, (c, i) =>
      i === 0 ? c.toUpperCase() : caps[c.charCodeAt(0) - 97],
    );
}
export const panel = (title: string, body: string) =>
  `<b><u>${heading(title)}</u></b>\n\n<i>${body}</i>`;
export function page(
  c: Data,
  key: string,
  nested: boolean,
  token: string,
  identity?: Env,
) {
  const b = (label: string, action: string) => btn(label, token + "|" + action);
  let rows: Data[][] = [],
    parent = "",
    body = "",
    title = key;
  switch (key) {
    case "settings":
      body = "Configure Bot Settings Using the Buttons Below.";
      rows = [[b("sᴛᴀʀᴛ", "start")], [b("ᴊᴏɪɴ ᴍᴇssᴀɢᴇ", "join")]];
      break;
    case "start":
      title = "Start Message";
      body = `Manage the welcome shown when a user starts the bot.\n\nCaption · ${c.caption ? "Added" : "Default"}\nMedia · ${c.media ? "Added" : "None"}\nAbout · ${c.about === false ? "Disabled" : "Enabled"}`;
      rows = [
        [b("ᴄᴀᴘᴛɪᴏɴ", "caption"), b("ᴍᴇᴅɪᴀ", "media")],
        [b("ʙᴜᴛᴛᴏɴs", "buttons"), b("ᴀʙᴏᴜᴛ", "toggle")],
      ];
      parent = nested ? "settings" : "";
      break;
    case "join":
      title = "Join Message";
      body =
        "Manage the optional message sent after each confirmed approval.\n\nStatus · " +
        (c.join ? "Enabled" : "Disabled");
      rows = [
        [b("sᴇᴛ ᴊᴏɪɴ ᴍᴇssᴀɢᴇ", "setJoin")],
        [
          b("ᴘʀᴇᴠɪᴇᴡ", "preview"),
          ...(c.join ? [b("ʀᴇᴍᴏᴠᴇ", "removeJoin")] : []),
        ],
      ];
      parent = nested ? "settings" : "";
      break;
    case "caption":
      body = "Edit the welcome caption or restore the built-in message.";
      rows = [[b("ᴇᴅɪᴛ", "edit"), b("sᴇᴇ", "see")], [b("ᴅᴇғᴀᴜʟᴛ", "reset")]];
      parent = "start";
      break;
    case "media":
      body = "Choose an image or GIF for the welcome message shown to users.";
      rows = [[b("✚ ᴀᴅᴅ", "add"), ...(c.media ? [b("ʀᴇᴍᴏᴠᴇ", "remove")] : [])]];
      parent = "start";
      break;
    case "buttons":
      title = "Start Buttons";
      body = "Choose a slot to add a link or remove the current button.\n";
      for (const i of [1, 3])
        rows.push(
          [i, i + 1].map((n) => {
            const on = !!c["b" + n];
            body += "\nButton " + n + " · " + (on ? "ON" : "OFF");
            return b(n + (on ? " ᴏɴ" : " ᴏғғ"), "b" + n);
          }),
        );
      parent = "start";
      break;
    default:
      title =
        key === "setJoin"
          ? "Join Message"
          : key === "add"
            ? "Media"
            : key === "edit"
              ? "Caption"
              : "Start Button";
      body =
        "Follow the instructions below or go back to leave this setting unchanged.";
      parent =
        key === "setJoin"
          ? "join"
          : key === "add"
            ? "media"
            : key === "edit"
              ? "caption"
              : "buttons";
  }
  if (parent) rows.push([back(token + "|" + parent)]);
  if (
    key === "settings" &&
    identity?.BOT_DISPLAY_NAME &&
    /^@?[A-Za-z0-9_]+$/.test(identity.BOT_USERNAME || "")
  ) {
    const bot = render(identity, {}, {}, "{bot_mention}", [], true).text;
    body = `✰ ɴᴀᴍᴇ: ${bot}</i>\n\n<i>${body}`;
  }
  return {
    text: panel(title, body),
    ...(key === "settings"
      ? { link_preview_options: { is_disabled: true } }
      : {}),
    parse_mode: "HTML",
    reply_markup: { inline_keyboard: rows },
  };
}
