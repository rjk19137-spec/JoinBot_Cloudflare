import test from "node:test";
import assert from "node:assert/strict";
import { configure } from "../scripts/configure.mjs";

test("Worker configs isolate databases", () => {
  const a = "11111111-1111-1111-1111-111111111111";
  const b = "22222222-2222-2222-2222-222222222222";
  const first = configure("bot-one", a);
  const second = configure("bot-two", b, "second");
  assert.match(first, /^name = "bot-one"/);
  assert.ok(first.includes(a) && !first.includes(b));
  assert.ok(second.includes(b) && !second.includes(a));
  assert.match(second, /database_name = "second"/);
  assert.match(second, /class_name = "Actor"/);
  assert.match(second, /class_name = "Join"/);
  assert.throws(() => configure("bad/name", a));
  assert.throws(() => configure("bot-three", "invalid"));
  assert.equal(configure("bot-one", a), first);
});
