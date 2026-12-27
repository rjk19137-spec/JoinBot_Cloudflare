// Cloudflare Builds supplies the target as non-secret deploy arguments.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function configure(name, uuid, database = "joinbot") {
  if (!/^[a-z][a-z0-9-]{0,60}[a-z0-9]$/.test(name || "") ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(uuid || "") ||
      !/^[a-zA-Z0-9_-]+$/.test(database))
    throw Error("Invalid Worker name or D1 target");
  return readFileSync("wrangler.toml", "utf8")
    .replace(/^name = .*/m, "name = " + JSON.stringify(name))
    .replace(/^database_name = .*/m, "database_name = " + JSON.stringify(database))
    .replace(/^database_id = .*/m, "database_id = " + JSON.stringify(uuid));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  writeFileSync("wrangler.local.toml", configure(...process.argv.slice(2)));
