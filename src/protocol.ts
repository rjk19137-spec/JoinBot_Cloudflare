// Check untrusted JSON at ingress without changing stored legacy payloads.
export type JsonObject = Record<string, unknown>;
export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const positiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const chatId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value !== 0;
const optionalText = (value: unknown) =>
  value === undefined || value === null || typeof value === "string";
function validUser(value: unknown): value is JsonObject & { id: number } {
  return (
    isObject(value) &&
    positiveId(value.id) &&
    ["first_name", "last_name", "username"].every((k) => optionalText(value[k]))
  );
}
function validChat(value: unknown): value is JsonObject & { id: number } {
  return (
    isObject(value) &&
    chatId(value.id) &&
    ["type", "title", "username", "first_name", "last_name"].every((k) =>
      optionalText(value[k]),
    )
  );
}
function validMessage(
  value: unknown,
  requireSender: boolean,
): value is JsonObject & {
  message_id: number;
  chat: JsonObject & { id: number };
} {
  if (
    !isObject(value) ||
    !positiveId(value.message_id) ||
    !validChat(value.chat) ||
    (requireSender && !validUser(value.from))
  )
    return false;
  if (!["text", "caption"].every((k) => optionalText(value[k]))) return false;
  for (const key of ["entities", "caption_entities"]) {
    const entries = value[key];
    if (
      entries !== undefined &&
      (!Array.isArray(entries) ||
        entries.some(
          (e) =>
            !isObject(e) ||
            typeof e.type !== "string" ||
            !Number.isSafeInteger(e.offset) ||
            Number(e.offset) < 0 ||
            !Number.isSafeInteger(e.length) ||
            Number(e.length) < 0,
        ))
    )
      return false;
  }
  if (
    value.photo !== undefined &&
    (!Array.isArray(value.photo) || value.photo.some((e) => !isObject(e)))
  )
    return false;
  for (const key of [
    "animation",
    "video",
    "document",
    "voice",
    "audio",
    "video_note",
    "sticker",
    "reply_markup",
  ]) {
    if (value[key] !== undefined && !isObject(value[key])) return false;
  }
  return true;
}
export const JOIN_SHARDS = 32;
export type UpdateRoute = `join:${number}` | `user:${number}` | "ignore";
export function route(value: unknown): UpdateRoute | undefined {
  if (
    !isObject(value) ||
    typeof value.update_id !== "number" ||
    !Number.isSafeInteger(value.update_id) ||
    value.update_id < 0
  )
    return;
  const { message, callback_query: q, chat_join_request: a } = value;
  if ([message, q, a].filter((x) => x !== undefined && x !== null).length !== 1)
    return;
  if (a !== undefined && a !== null) {
    if (
      !isObject(a) ||
      !validUser(a.from) ||
      !validChat(a.chat) ||
      (a.user_chat_id != null && !positiveId(a.user_chat_id))
    )
      return;
    return `join:${value.update_id % JOIN_SHARDS}`;
  }
  if (q !== undefined && q !== null) {
    if (
      !isObject(q) ||
      !validUser(q.from) ||
      typeof q.id !== "string" ||
      !q.id ||
      typeof q.data !== "string" ||
      !q.data ||
      !validMessage(q.message, false)
    )
      return;
    return q.message.chat.type === "private" && q.message.chat.id === q.from.id
      ? `user:${q.from.id}`
      : "ignore";
  }
  if (!validMessage(message, true) || !validUser(message.from)) return;
  return message.chat.type === "private" && message.chat.id === message.from.id
    ? `user:${message.from.id}`
    : "ignore";
}
