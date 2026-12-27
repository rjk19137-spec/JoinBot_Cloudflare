# Deploy multiple JoinBots from one source tree

Every bot uses the same `src/index.ts`, tests and numbered SQL migrations. Each bot gets its own Cloudflare account, Worker name, D1 database, Durable Object namespaces, secrets and Telegram webhook. Never share a D1 database or Durable Object namespace between bot identities.

## One-time local setup

1. Copy `deploy/bots.example.json` to `private/bots.json`. The `private/` directory is ignored by Git.
2. For each bot, fill in its Cloudflare `accountId`, exact `workerName`, D1 `databaseName` and D1 `databaseId`. Keep each bot's `id` unique. Account and database IDs are identifiers, not API tokens.
3. Install dependencies with `npm ci`.

Example:
```sh
node scripts/multi-bot.mjs --bot bot-one --check
node scripts/multi-bot.mjs --bot bot-one --dry-run
```

## Apply and deploy one bot

Inspect the target account, Worker and D1 database before continuing. Back up any populated database. The following commands are deliberately separate and require an exact confirmation value.

```sh
# Apply only the repository's tracked migrations to the selected bot's D1.
node scripts/multi-bot.mjs --bot bot-one --migrate --confirm <EXACT_D1_DATABASE_ID>

# Deploy the same src/index.ts to the selected Worker.
node scripts/multi-bot.mjs --bot bot-one --deploy --confirm <EXACT_WORKER_NAME>
```

Repeat for each bot. Do not run both receivers for the same Telegram token. This script does not set Telegram webhooks and does not change secrets. Existing Worker secrets are left to Cloudflare's deployment behavior; add or rotate `WEBHOOK_SECRET` separately using Wrangler or the dashboard, without committing it.

## Isolation guarantees

The generated per-bot Wrangler config sets `account_id` and `database_id` from that bot's manifest entry while keeping the same entrypoint and migrations directory. It also carries forward both Durable Object bindings and their original migration history:

- `ACTORS` -> `Actor`, migration `v1`
- `JOINS` -> `Join`, migration `v2`

Each Worker deployment creates/uses its own account-scoped Durable Object namespaces. Do not rename the classes, binding names, Worker identity or migration tags on an existing deployment without a reviewed migration plan.

Generated configs live under `.wrangler-multi-bot/` and are ignored by Git. Never put bot tokens, webhook secrets or owner IDs in `private/bots.json` or tracked files.

## Important operational boundary

This automates repeatable configuration, migration and deployment; it does not make a production data migration safe by itself. The repository's existing operations policy still applies: obtain approval, back up and validate populated data, drain any old receiver, and ensure only one receiver owns a bot token. For the two currently provisioned empty D1 databases, verify the database contents before running `--migrate`. Deploying source does not automatically register a Telegram webhook.
