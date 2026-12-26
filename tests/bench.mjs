import { runtime, sleep } from "./runtime.mjs";
import assert from "node:assert/strict";
const pct = (a) =>
  [0.5, 0.95, 0.99].map(
    (q) =>
      Math.round(a.sort((a, b) => a - b)[Math.floor((a.length - 1) * q)] * 10) /
      10,
  );
const bytes = (x) => Buffer.byteLength(JSON.stringify(x));
let start, approve, welcome, tx, rx;
const { mf, db, calls, send } = await runtime({
  respond: async (m, p) => {
    const approval = m === "approveChatJoinRequest";
    tx += bytes(p);
    const r = {
      ok: true,
      result: approval
        ? true
        : { message_id: 13, photo: [{ file_id: "cached" }] },
    };
    rx += bytes(r);
    await sleep(approval ? 2 : 1);
    (approval ? approve : welcome).push(performance.now() - start);
    return r;
  },
});
try {
  await db
    .prepare("UPDATE config SET doc=?")
    .bind('{"join":{"text":"Hello"}}')
    .run();
  await sleep(2000);
  assert.equal(calls.length, 0);
  let total = 0;
  for (const count of [1, 10, 50, 100, 500, 1000]) {
    calls.length = 0;
    approve = [];
    welcome = [];
    tx = rx = 0;
    const cpu = process.cpuUsage();
    start = performance.now();
    for (let i = 0; i < count; i += 40) {
      await Promise.all(
        Array.from({ length: Math.min(40, count - i) }, async () => {
          const id = ++total;
          assert.equal(
            await send({
              update_id: id,
              chat_join_request: {
                chat: { id: -1 },
                from: { id },
                user_chat_id: id,
              },
            }),
            200,
          );
        }),
      );
    }
    while (welcome.length < count && performance.now() - start < 180000)
      await sleep(10);
    assert.equal(approve.length, count);
    assert.equal(welcome.length, count);
    assert.equal(
      await db.prepare("SELECT approved FROM stats").first("approved"),
      total,
    );
    assert.equal(calls.length, count * 2);
    const used = process.cpuUsage(cpu);
    console.log(
      JSON.stringify({
        count,
        approve: pct(approve),
        welcome: pct(welcome),
        ms: Math.round(performance.now() - start),
        nodeCpuMs: Math.round((used.user + used.system) / 1000),
        nodePeakKiB: process.resourceUsage().maxRSS,
        tx,
        rx,
        calls: calls.length,
      }),
    );
  }
} finally {
  await mf.dispose();
}
