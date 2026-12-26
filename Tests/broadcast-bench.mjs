import { runtime, sleep } from "./runtime.mjs";
import assert from "node:assert/strict";
for (const pin of [false, true]) {
  const { mf, db, calls, msg, send, step } = await runtime({
    respond: async (method) => {
      if (method === "copyMessage" || method === "pinChatMessage")
        await sleep(10);
    },
  });
  try {
    const n = 100;
    await db.batch(
      Array.from({ length: n }, (_, i) =>
        db.prepare("INSERT INTO users(uid) VALUES(?)").bind(String(i + 1000)),
      ),
    );
    await step(msg(pin ? "/pbroadcast" : "/broadcast"), "sendMessage");
    const t = performance.now();
    assert.equal(await send(msg("Benchmark content")), 200);
    const count = () => calls.filter((c) => c.method === "copyMessage").length;
    const pins = () =>
      calls.filter((c) => c.method === "pinChatMessage").length;
    while (
      (count() < n || (pin && pins() < n)) &&
      performance.now() - t < 60000
    )
      await sleep(10);
    assert.equal(count(), n);
    if (pin) assert.equal(pins(), n);
    console.log(
      JSON.stringify({
        broadcast: n,
        pin,
        ms: Math.round(performance.now() - t),
        copies: count(),
        pins: pins(),
      }),
    );
  } finally {
    await mf.dispose();
  }
}
