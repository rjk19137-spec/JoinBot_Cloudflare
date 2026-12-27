# JoinBot on Cloudflare Workers

The deployment entry point is [src/index.ts](src/index.ts). One TypeScript Worker handles Telegram HTTPS webhooks, SQLite-backed Durable Objects, alarms and D1. A daily cron refreshes the Telegram identity. Setup uses a temporary cron to register the webhook.

Use the same branch for every bot. Each gets a distinct token, Worker, D1 database, signing secrets and two Durable Object namespaces. Two accounts can use the same Worker name. Bots in one account need different Worker names. Never share a token between active Workers.

[First deployment](#first-deployment) · [GitHub auto-deploy](#github-auto-deploy) · [Checks](#verify-the-deployment) · [Commands](#commands) · [Troubleshooting](#troubleshooting) · [Rollback](#rollback)

## First deployment

### 1. Prepare Telegram and Cloudflare

1. Create a bot with [BotFather](https://t.me/BotFather). Save the token privately. Collect numeric Telegram user IDs for the owners. Use private user IDs, without @ signs or channel IDs.
2. In the target Cloudflare account, open **Workers & Pages** and set up a **workers.dev** subdomain if the account has none. Copy the account ID. Create an API token scoped to this account with Workers Scripts edit and D1 edit permissions. Use a separate credential per account. Keep the Cloudflare API token on the deployment machine only.
3. Stop any old poller. If the token has another webhook, follow [Receiver changes](#receiver-changes) before continuing. The setup script refuses to replace a different webhook.
4. Use Node 24 and a Bash terminal. Clone once and install the pinned dependencies.

```bash
git clone https://github.com/rjk19137-spec/JoinBot_Cloudflare.git
cd JoinBot_Cloudflare
npm ci
npm test
```

### 2. Run setup

Run the following from the repository root. Hidden prompts keep tokens out of shell history. Use a fresh shell for each account.

```bash
read -rp "Cloudflare account ID > " CLOUDFLARE_ACCOUNT_ID
read -rsp "Cloudflare API token > " CLOUDFLARE_API_TOKEN
echo
read -rsp "Telegram bot token > " BOT_TOKEN
echo
read -rp "Owner IDs separated by commas > " OWNER_IDS
export CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN BOT_TOKEN OWNER_IDS
unset WORKER_NAME
npm run deploy:bot
unset BOT_TOKEN OWNER_IDS CLOUDFLARE_API_TOKEN
```

The default name is `joinbot-<numeric bot ID>`. For a custom name replace `unset WORKER_NAME` with `export WORKER_NAME=my-join-bot`. Use lowercase letters, digits and internal hyphens. Pick an unused name. The new database takes the same name. An existing managed Worker is treated as an update and keeps its own secrets.

[deploy-bot.mjs](scripts/deploy-bot.mjs) checks Telegram identity, finds the account subdomain, provisions D1 and applies numbered migrations. Wrangler installs the Worker and SQLite Durable Object classes. The script generates independent secrets, briefly uses a private temporary file and removes it on normal exit or handled failure. A temporary one-minute cron starts registration once per activation ID. Allow up to 17 minutes. The script restores the regular schedule after the check. If the process is killed, remove the temporary cron manually and keep the daily one.

Telegram receives the configured HTTPS URL, a secret header token and the three allowed update types. Pending updates are preserved. After a DNS rejection for a workers.dev name, activation can retry with a resolved IPv4 address while retaining the HTTPS hostname. Run setup again if that address changes.

### 3. Check bindings

| Worker setting | Purpose |
| --- | --- |
| `BOT_TOKEN`, `OWNER_IDS` | Encrypted secrets for this bot and its owners |
| `WEBHOOK_SECRET` | Random Telegram authentication secret, 32–256 URL-safe characters |
| `RECOVERY_SECRET` | Independent secret for authorized recovery requests |
| `WEBHOOK_URL` | `https://<worker>.<subdomain>.workers.dev/telegram` |
| `DB` | D1 binding for this bot, regardless of database name |
| `ACTORS`, `JOINS` | SQLite Durable Objects named Actor and Join, migration tags v1 and v2 |
| `30 18 * * *` | Daily bot identity refresh at 00:00 IST |
| `ACTIVATION_ID`, `ACTIVATION_CRON` | Setup controls. These can remain dormant after the temporary schedule is removed. |

In Cloudflare, check the Worker settings and D1 console. Registration discovers the Telegram username and display name. No source changes or manual webhook secret are needed for another bot. Repeat step 2 with the new credentials.

## Verify the deployment

1. Set `BASE` to the actual workers.dev origin without a trailing slash. The endpoints intentionally return an empty body. Both should return HTTP 200.

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/health"
curl -sS -o /dev/null -w '%{http_code}\n' "$BASE/ready"
```

2. In D1, run the following read-only query. Expect the intended username, `registered`, `matched = 1` and five migrations for this release. The pending count and Unix error date are snapshots from registration. A previous error can remain visible after recovery.

```sql
SELECT json_extract(i.doc, '$.username') AS bot, a.status,
       w.matched, w.pending, w.last_error, w.checked_at,
       (SELECT count(*) FROM d1_migrations) AS migrations
FROM bot_info i
LEFT JOIN bot_activation a ON a.id = i.id
LEFT JOIN webhook_check w ON w.id = i.id
WHERE i.id = 1;
```

3. Have every owner open the private bot and send `/start` then `/commands`. Ordinary users should see only `/start` in the default menu. Check `/settings` and `/stats` as an owner.
4. Add the bot to a test group or channel as an administrator with permission to invite users. Create an invite link requiring approval. Submit a request from a separate account, check the approval and compare the counters. An optional welcome may fail independently if Telegram restricts private contact.
5. Test broadcasts only with an isolated bot and consenting test recipients. Keep the source message available until the job completes.

## GitHub auto-deploy

Connect each existing Worker to this GitHub repository in Cloudflare Workers Builds. Choose branch `main`, repository root `/` and build command `npm test`. Configure the deploy command separately for each Worker. Replace all three arguments with that Worker's actual name, bound database UUID and database name from D1.

```bash
node scripts/configure.mjs WORKER_NAME D1_UUID D1_NAME && npx wrangler deploy --config wrangler.local.toml --keep-vars
```

The generated file is ignored by Git. The tracked `wrangler.toml` uses a dummy database ID for dry runs. Never deploy the template directly. Keep the variables and secrets on the Worker. Do not add Telegram tokens to GitHub, build commands or build logs. Inspect the build and deployment status after each push, then repeat the health checks.

For a manual update or new migrations, export only `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and `WORKER_NAME` for an existing managed Worker. Run `npm ci` and `npm run deploy:bot`. This reads the existing DB binding and keeps the stored secrets. Apply additive migrations before releasing code that requires them. A plain Git auto-deploy updates code only. Keep namespace bindings, migration tags and routing stable.

## Receiver changes

For a bot moving from a different receiver, first verify both identities, back up data, drain pending jobs and stop the old receiver. In a private shell set `BOT_TOKEN`, `EXPECTED_BOT_ID` and the **old** exact `WEBHOOK_URL`. Inspect it with `node scripts/telegram.mjs info`. Only if it matches, run `node scripts/telegram.mjs remove --confirm-"$EXPECTED_BOT_ID"`. This retains pending updates. Then run setup on the new account. Never copy Telegram file IDs across bots.

To rotate a token for the same bot, update the **BOT_TOKEN** secret on the existing Worker and rerun the manual update. To change owners, update **OWNER_IDS**, rerun setup and check command scopes. For a different bot create a fresh deployment. If a token appeared in plaintext or old deployment history, rotate it in BotFather.

## Troubleshooting

| Symptom | Checks and action |
| --- | --- |
| HTTP 503 on health | Verify the secret names, positive owner IDs, DB binding, migrations and config row with id 1. |
| Health succeeds but ready fails | Check bot_info, bot_activation and Worker logs. Correct the token or webhook conflict, then rerun the manual update. |
| Worker returns 403 on /telegram | Ensure the same webhook secret is registered and configured. A direct unauthenticated POST should be rejected. |
| Wrong or missing owner menu | Verify the numeric owner ID. That owner should privately send /start or /commands to retry. Check bot_menu for verified results. |
| Telegram rejects the welcome photo | Resend a valid photo or GIF to /setstart with this bot. A confirmed 400 on Start media falls back to text and buttons. |
| Join requests fail | Check invite permissions, pending status and competing administrators or bots. Check Telegram and Worker logs before retrying. |
| Worker deployment failed after D1 creation | Inspect the database before retrying. Use a new name if the previous target is populated and unbound. Never delete a live database to clear a migration error. |
| FloodWait or storage quota | Respect the recorded retry deadline. Check Worker CPU, D1 reads and writes, storage and Durable Object alarms before resuming traffic. |

## Commands

| Audience | Command | Operation |
| --- | --- | --- |
| Private chats | /start | Show the welcome post and register the user. About and Back edit the post. |
| Owners | /settings | Open the Start and Join settings pages. |
| Owners | /setstart | Set or preview the caption, choose an image or GIF, edit four URL slots or toggle About. |
| Owners | /joinmessage | Save, preview or remove the optional post-approval message. |
| Owners | /empty | Remove only the Join message. |
| Owners | /broadcast, /pbroadcast | Supply the source within 30 seconds. The second command also pins each successful copy. |
| Owners | /stats | View registration, approval, Start and broadcast counts. Uptime describes the current isolate. |
| Owners | /commands, /cancel | View commands or close setup and stop the owner's broadcast. |

Use `{user_name}`, `{mention}`, `{bot_name}`, `{bot_mention}` and `{chat}` in custom text. Internal English UI formatting never wraps a custom post. No image is bundled. With no configured media, /start sends text. Owners can set photos or GIFs using /setstart. An existing optional same-bot DEFAULT_PHOTO_ID remains compatible. Keep the broadcast source until completion or manual reconciliation.

## Local verification

Use Node 24.24.0 and npm with the committed lockfile. Python 3.15.3 is only required for offline conversion and its tests. The version pin and requirements live in scripts so Worker builds can skip Python.

```sh
npm ci
npm test
node Tests/bench.mjs
npx wrangler d1 migrations apply DB --local
python -m venv .venv
. .venv/bin/activate
python -m pip install -r scripts/requirements.txt
python -m unittest discover -s Tests -p 'offline*.py' -v
```

The Worker tests intercept all Telegram traffic and provision disposable D1 and durable storage. The benchmark uses simulated responses. The original Python comparison suite is available from the pinned snapshot above. CI checks Worker behavior, quality, matched Worker performance and offline migration. No Cloudflare token is required.

## Recovery and data

D1 keeps a unique user registry, versioned configuration, counters, effect guards, identity, menu and activation results. User actors serialize private commands and broadcasts. Join requests are distributed over 32 shards. Acknowledgment follows durable acceptance. Ambiguous Telegram mutations require review, since a missing response does not prove that nothing was sent.

To wake a stalled actor, use a separate recovery secret known to the operator. If the generated value is unavailable, rotate RECOVERY_SECRET in Worker settings to a fresh random secret of at least 32 characters. Keep it distinct from WEBHOOK_SECRET. Use an authorized HTTPS client to POST JSON to `/recover` with the `X-Recovery-Secret` header. Example body `{"target":"join:0"}`. Targets include join:0 through join:31, user followed by a colon and the private ID, limits, bot-info and bot-activation. Keep incident records private. Compare review records with Telegram history before taking action. The repair endpoint wakes existing work and cannot clear a review or guarantee delivery.

### Optional MongoDB rehearsal

The [Python snapshot](https://github.com/rjk19137-spec/JoinBot/tree/16d4dfbb10b99d9c64eb6b4903f68e72188a43af) is the reference for legacy storage. For a rehearsal, use a frozen single-database uncompressed mongodump on encrypted storage, outside Git. Use a new output directory and disposable local D1 only.

```bash
umask 077
python scripts/migrate.py /secure/disposable-dump /secure/new-rehearsal --bot-id "$EXPECTED_BOT_ID"
npx wrangler d1 migrations apply DB --local
npx wrangler d1 execute DB --local --file /secure/new-rehearsal/stage.sql
```

Stop on any converter error. Check the manifest, registry, settings, counters, media references, pending jobs and cooldowns. Retain the BSON and GridFS backup. Never run stage.sql against a populated or active service. Legacy jobs and ambiguous sends require reconciliation.

## Rollback

1. Freeze administrative writes. Save the current Worker version, D1 export, bindings, deadlines and open reviews. Keep the existing Durable Object namespaces.
2. Prefer a compatible previous Worker version with the same database schema, secrets and routing. Check the bindings before restoring. Removing a webhook does not stop alarms.
3. If switching receivers, retain pending updates, reconcile accepted work and verify a single active receiver before reopening traffic. Returning to Python requires a tested data restore and reconciliation of all changes since cutover.
4. Repeat the identity, readiness, menu, join and counter checks. Do not replay uncertain broadcasts or delete D1 and actor storage during rollback.
