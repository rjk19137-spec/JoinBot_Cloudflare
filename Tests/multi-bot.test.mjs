import test from "node:test";
import assert from "node:assert/strict";
import { renderConfig } from "../scripts/multi-bot.mjs";

const bot = {
  id: "alpha",
  accountId: "c2ba0167eb0dc4854b32011d2099f969",
  workerName: "joinbot-cloudflare",
  databaseName: "joinbot",
  databaseId: "862b9a01-afa1-4736-9a69-563e3c4dc6d9"
};

test("renders one shared-source Worker config with isolated account and D1", () => {
  const config = renderConfig(bot);
  assert.match(config, /main = "src\/index\.ts"/);
  assert.match(config, /account_id = "c2ba0167eb0dc4854b32011d2099f969"/);
  assert.match(config, /database_id = "862b9a01-afa1-4736-9a69-563e3c4dc6d9"/);
  assert.match(config, /name = "ACTORS"[\s\S]*class_name = "Actor"[\s\S]*tag = "v1"[\s\S]*new_sqlite_classes = \["Actor"\]/);
  assert.match(config, /name = "JOINS"[\s\S]*class_name = "Join"[\s\S]*tag = "v2"[\s\S]*new_sqlite_classes = \["Join"\]/);
  assert.match(config, /migrations_dir = "migrations"/);
  assert.match(config, /crons = \["30 18 \* \* \*"\]/);
});

test("rejects invalid account and database identifiers", () => {
  assert.throws(() => renderConfig({ ...bot, accountId: "wrong" }));
  assert.throws(() => renderConfig({ ...bot, databaseId: "wrong" }));
});

test("rejects unsafe Worker names", () => {
  assert.throws(() => renderConfig({ ...bot, workerName: "../worker" }));
});
