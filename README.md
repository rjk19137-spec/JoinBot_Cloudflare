# JoinBot on Cloudflare Workers

The deployment entry point is [src/index.ts](src/index.ts). One TypeScript Worker handles Telegram HTTPS webhooks, SQLite-backed Durable Objects, alarms and D1. No application polling, cron, Redis, external queue or paid service is configured.

**Status** — experimental. [Verification and limits](CLOUDFLARE_VERIFICATION.md) · [Data, cutover and rollback](OPERATIONS.md) · [Automated checks](../../actions)

The [pinned Python implementation](https://github.com/rjk19137-spec/JoinBot/tree/16d4dfbb10b99d9c64eb6b4903f68e72188a43af), both original image paths and the legacy tests remain in the tree for comparison and rollback. Cloudflare bundles TypeScript and its imports only. Do not create a Render service from the old blueprint or run the Python poller against a webhook token.

## Commands

| Audience | Command | Operation |
| --- | --- | --- |
| Private chats | /start | Show the welcome post and register the user. About and Back edit the post. |
| Owners | /settings | Open the Start and Join settings pages. |
| Owners | /setstart | Set or preview the caption, choose an image or GIF, edit four URL slots or toggle About. |
| Owners | /default | Reset Start caption, media and buttons. Preserve About and Join settings. |
| Owners | /joinmessage | Save, preview or remove the optional post-approval message. |
| Owners | /empty | Remove only the Join message. |
| Owners | /broadcast, /pbroadcast | Supply the source within 30 seconds. The second command also pins each successful copy. |
| Owners | /stats | View registration, approval, Start and broadcast counts. Uptime describes the current isolate. |
| Owners | /commands, /cancel | View commands or close setup and stop the owner's broadcast. |

Use `{user_name}`, `{mention}`, `{bot_name}`, `{bot_mention}` and `{chat}` in custom text. Internal English UI formatting never wraps a custom post. The original asset is a PNG with a legacy .jpg filename. The default uses a same-bot Telegram photo ID. Keep the broadcast source until completion or manual reconciliation.

## Local verification

Use Node 24.24.0 and npm with the committed lockfile. Python is only required for offline conversion and baseline checks.

```sh
npm ci
npm test
node Tests/bench.mjs
npx wrangler d1 migrations apply joinbot --local
python -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
python -m unittest discover -s Tests -p 'offline*.py' -v
```

The Worker tests intercept all Telegram traffic and provision disposable D1 and durable storage. The benchmark uses simulated responses. For the entire original suite, use CPython 3.15.3 and an isolated MongoDB 8.0 on loopback port 27081, with no real credentials. Run `JOINBOT_LOCAL_TEST=1 python -m unittest discover -s Tests -v`. The two GitHub workflows run checks only. No Cloudflare token is required.

## Isolated deployment after authorization

1. Use a dedicated test bot, empty Cloudflare Free account resources and a test group. Keep the production poller and database separate. Confirm intended access with `npx wrangler login` and `npx wrangler whoami`.
2. Run `npx wrangler d1 create joinbot-test`. Copy `wrangler.toml` to ignored `wrangler.local.toml`. Set a unique Worker name, database_name to joinbot-test and database_id to the returned ID. Enable workers_dev in that copy or configure a dedicated HTTPS route. Keep both namespace bindings and migration tags. Never reuse a namespace across bot identities.
3. Run `npx wrangler d1 migrations apply joinbot-test --remote --config wrangler.local.toml`. Inspect the target before confirming. The tracked config uses a placeholder and exposes no public route.
4. Create `private/` with mode 0700. Supply the six keys in [.dev.vars.example](.dev.vars.example) as strings in `private/secrets.json`, mode 0600. Use a random 32–256 character secret from letters, digits, underscore and hyphen. OWNER_IDS is a comma-separated list of positive private user IDs. BOT_USERNAME omits @. Never put credentials in shell arguments, tracked files or CI.
5. The operator script reads environment variables from a secure shell. Set EXPECTED_BOT_ID and BOT_TOKEN, then use `node scripts/telegram.mjs info` to check identity and webhook state. Supply BOT_DISPLAY_NAME and BOT_USERNAME accordingly. Reuse a verified DEFAULT_PHOTO_ID from the same bot and asset. If none exists, only with explicit approval, set OWNER_IDS and OWNER_CHAT_ID for a test owner who started the bot. Run `node scripts/telegram.mjs upload-default --confirm-$EXPECTED_BOT_ID` once. Read the reference from `private/default-photo.json`. An interrupted upload leaves a review marker. Check the owner's chat before any further action.
6. Validate with `npx wrangler deploy --dry-run --config wrangler.local.toml`. For an approved isolated deployment run `npx wrangler deploy --config wrangler.local.toml --secrets-file private/secrets.json`. Verify the resulting version and GET /health. Health checks configuration and D1 access. It cannot verify bot permissions.
7. Stop any receiver using that test token. Set WEBHOOK_URL to the exact HTTPS URL ending in /telegram and WEBHOOK_SECRET to the deployed value. Set OWNER_IDS and any FORMER_OWNER_IDS. Run the following explicitly, using only the authorized test bot.

```sh
node scripts/telegram.mjs menus --confirm-$EXPECTED_BOT_ID
node scripts/telegram.mjs set --confirm-$EXPECTED_BOT_ID
node scripts/telegram.mjs info
```

8. Check that the webhook matches and error dates and pending updates are clear. Promote the bot with permission to invite users. Test private Start, settings, join approval with and without prior Start, a small copy and pin, cancellation, and recovery after redeploy. Verify Telegram history and the D1 counters before considering any production change.

For removal use `node scripts/telegram.mjs remove --confirm-$EXPECTED_BOT_ID` with the same URL and identity variables. Pending updates are retained. Follow [the rollback procedure](OPERATIONS.md) before restarting any poller.

