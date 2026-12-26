import { Journal, cancelled } from "./journal";
import { owner } from "./ui";
import { summary } from "./handlers";
// Keep confirmed server message IDs in bounded pages. A crash between the
// page write and cursor commit only overwrites the same deterministic page.
async function proof(x: Journal) {
  const b = x.j.update;
  if (!b.receipts?.length) return;
  const name = "copies:" + x.j.id + ":" + b.receipts[0].seq;
  const expires =
    "expire:" + String(Date.now() + 172800000).padStart(16, "0") + ":" + name;
  await x.s.put({ [name]: b.receipts, [expires]: name });
  delete b.receipts;
}
export async function broadcast(x: Journal) {
  const { j, s, e } = x,
    b = j.update;
  if (!owner(e, j.uid) || (await cancelled(s, j))) {
    if (j.flight) await x.record(j.flight.key, { unknown: true });
    if (j.steps.copy?.mid && b.page?.length) {
      const { seq, uid } = b.page[0];
      (b.receipts ??= []).push({ seq, uid, mid: j.steps.copy.mid });
      b.delivered++;
    }
    await proof(x);
    b.state = "cancelled";
    return true;
  }
  if (b.state === "review" && b.reported) return false;
  if (b.state === "active") {
    if (!b.page?.length) {
      await proof(x);
      const { results } = await e.DB.prepare(
        "SELECT seq,uid FROM users WHERE seq>? AND seq<=? ORDER BY seq LIMIT 128",
      )
        .bind(b.cursor, b.high)
        .all();
      b.page = results;
      if (!results.length) b.state = "completed";
      await x.save();
    }
    for (let n = 0; n < 4 && b.page.length; n++) {
      const { seq, uid } = b.page[0],
        pin = !!b.copied;
      const result = pin
        ? await x.tg("pin", "pinChatMessage", {
            chat_id: uid,
            message_id: b.copied,
            disable_notification: true,
          })
        : await x.tg("copy", "copyMessage", {
            chat_id: uid,
            from_chat_id: j.uid,
            message_id: b.source,
            reply_markup: b.markup,
          });
      if (result.unknown) {
        b.state = "review";
        break;
      }
      if (!pin && result.ok) {
        (b.receipts ??= []).push({ seq, uid, mid: result.mid });
      }
      if (pin) b[result.ok ? "pinned" : "pinFailed"]++;
      else b[result.ok ? "delivered" : "failed"]++;
      if (!pin && result.ok && b.pin) b.copied = result.mid;
      else {
        b.cursor = seq;
        b.page.shift();
        delete b.copied;
      }
      j.steps = {};
      j.due = 0;
      await x.save();
    }
    if (b.state === "active") return false;
    await proof(x);
  }
  const text =
    "<i>" +
    (b.state === "completed" ? "✨ " : "") +
    summary(b) +
    (b.state === "review"
      ? " Check the destination before using /cancel."
      : "") +
    "</i>";
  const p = { chat_id: j.uid, text, parse_mode: "HTML" };
  const r = await x.tg("report", "editMessageText", {
    ...p,
    message_id: b.progress,
  });
  if (r.replace) await x.tg("fallback", "sendMessage", p);
  b.reported = true;
  return b.state !== "review";
}
