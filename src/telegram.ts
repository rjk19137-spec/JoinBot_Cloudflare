import { isObject, positiveId, type JsonObject } from "./protocol";
import type { Env } from "./ui";
export type TelegramReply = {
  ok: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: JsonObject;
  scope?: unknown;
};
export type BotIdentity = JsonObject & {
  id: number;
  is_bot: true;
  username: string;
  first_name: string;
};
export function botIdentity(value: unknown, token: string): BotIdentity | null {
  if (
    !isObject(value) ||
    !positiveId(value.id) ||
    String(value.id) !== token.split(":")[0] ||
    value.is_bot !== true ||
    typeof value.username !== "string" ||
    !/^[A-Za-z0-9_]{1,32}$/.test(value.username) ||
    typeof value.first_name !== "string" ||
    !value.first_name
  )
    return null;
  return value as BotIdentity;
}
export function messageId(value: unknown): number | undefined {
  return isObject(value) && positiveId(value.message_id)
    ? value.message_id
    : undefined;
}
export class UncertainTelegramOutcome extends Error {
  constructor() {
    super("Telegram outcome could not be confirmed");
    this.name = "UncertainTelegramOutcome";
  }
}
// Never log URLs, tokens, payloads or upstream error text.
export async function telegramRequest(
  e: Env,
  method: string,
  payload: JsonObject = {},
): Promise<{ reply: TelegramReply; header: string | null }> {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(method))
    throw new Error("Invalid Telegram method");
  let response: Response;
  try {
    response = await fetch(
      "https://api.telegram.org/bot" + e.BOT_TOKEN + "/" + method,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      },
    );
  } catch {
    throw new UncertainTelegramOutcome();
  }
  const header = response.headers.get("Retry-After");
  const value: unknown = await response.json().catch(() => null);
  if (
    response.status === 429 ||
    (isObject(value) && value.error_code === 429)
  ) {
    return {
      header,
      reply: {
        ok: false,
        error_code: 429,
        description:
          isObject(value) && typeof value.description === "string"
            ? value.description
            : undefined,
        parameters:
          isObject(value) && isObject(value.parameters)
            ? value.parameters
            : undefined,
        scope: isObject(value) ? value.scope : undefined,
      },
    };
  }
  if (
    !isObject(value) ||
    typeof value.ok !== "boolean" ||
    response.status >= 500 ||
    (response.status >= 300 && response.status < 400) ||
    (value.ok && !response.ok)
  )
    throw new UncertainTelegramOutcome();
  const reply: TelegramReply = {
    ok: value.ok,
    result: value.result,
    error_code:
      typeof value.error_code === "number" &&
      Number.isSafeInteger(value.error_code)
        ? value.error_code
        : undefined,
    description:
      typeof value.description === "string" ? value.description : undefined,
    parameters: isObject(value.parameters) ? value.parameters : undefined,
    scope: value.scope,
  };
  return { reply, header };
}
export type GateUpdate = { key: string; until: number };
export type GateQuery = { keys: string[] };
export async function rateGate(
  e: Env,
  data: GateQuery | GateUpdate,
): Promise<number> {
  const response = await e.ACTORS.getByName("limits").fetch(
    "https://internal/limits",
    { method: "POST", body: JSON.stringify(data) },
  );
  if (!response.ok) throw Error("Rate gate unavailable");
  if ("key" in data) return 0;
  const body = await response.text(),
    value = Number(body);
  if (!body.trim() || !Number.isSafeInteger(value) || value < 0)
    throw Error("Invalid rate gate result");
  return value;
}
