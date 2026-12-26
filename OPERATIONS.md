# Storage and operations

## Decision and consistency

D1 is the proposed production target, pending separate approval. The registry is append-only, settings are small and counters need transactional updates. D1 fits these access patterns and avoids maintaining MongoDB connections from many short-lived Workers. MongoDB retains richer BSON, GridFS, existing operational evidence and rollback compatibility. A D1 database cannot directly read those records. A production database switch, file export or transfer of active jobs needs a separate decision after staging and quota validation.

Each deployment has one bot, one D1 database and two SQLite-backed DO namespaces. Keep a stable bot identity, Worker name, routing formula, class names and bindings during upgrades. V1 creates Actor and V2 creates Join. They use transactional key/value storage backed by SQLite. The D1 schema lives in migrations/0001.sql. Use additive tags and numbered migrations for future changes. Drain before incompatible changes to stored steps or shard counts.

| Source | Data and access pattern | Destination |
| --- | --- | --- |
| users | Numeric BSON IDs, legacy CSV _id/id, registered and compound registered/_id index | users.uid unique decimal text, immutable integer sequence. Only a private Start registers someone. |
| settings | String-keyed documents, nested arrays, flags, UTF-16 entities, dates, Telegram IDs, ObjectId references, owner menus, bot and digest keyed photo | One versioned config row, bootstrap file for menu and photo references. A stale revision cannot overwrite another owner's change. |
| stats | global counters, temporary counting array | Integer counters with atomic SQL triggers. Read counters as text to avoid JavaScript rounding. |
| join_updates | Numeric updates, phase/due index, expiry TTL | 32 shards by update ID modulo 32. Ordered due keys, receipt keys and reviews. |
| receipts, ui_replies | Numeric IDs, command phases, outcomes, state/lane/_id index, state index, TTL and per-user last reply | User actor with ordered inbox, active receipt and current UI. Old panels must be reopened. |
| broadcasts, broadcast_pages, broadcast_reviews | Owner ID, source, markup, generation, page/index, inline IDs, copy/pin checkpoints, deadline, cancellation, review TTL and generation index | Owner actor, immutable registry cutoff, 128-recipient keyset pages, copy proofs, report and cancel marker. Legacy jobs and reports are archived, never silently restarted. |
| cooldowns, runtime | Scope or lease IDs, deadlines and TTL on cooldown expiry | Dedicated limits actor. No leases or polling offsets in webhook mode. Resolve old waits before switch. |
| joinbot_media.files and .chunks | GridFS metadata, BSON dates, ObjectId, length, chunkSize, binary chunks, filename/uploadDate and files_id/n indexes | Offline byte archive, canonical metadata and SHA-256. No binary body in D1. |

A Telegram request is acknowledged after its actor commits the receipt and alarm in one transaction. Malformed input fails before acceptance. Unsupported chats and unauthorized ordinary messages have no work to schedule. A user actor takes up to 256 queued commands and one reserved cancellation. Join shards take up to 512 each. Backpressure returns 503. A cancellation marker is written on acceptance, independently of the progress reply. A Telegram call already in flight may finish. Queued commands sort by update ID. A missing earlier update cannot be inferred from gaps across users. Already overtaken private input is held for review instead of applying it to the wrong page.

The actor owns each pending effect. D1 effects.id makes the SQL trigger idempotent. Approval outcome and optional welcome snapshot are read in one D1 batch. The actor checkpoints the result before deleting the D1 guard. A lost response can be read again. Telegram has no cross-store transaction. The actor records intent before sending and saves the returned message ID before advancing. Interrupted or ambiguous mutations go to review, including an interruption just before a send. Verified 429s persist a millisecond deadline and a pending gate publication. Global, method, chat and shared message scopes use the maximum known deadline. An unlabelled limit may have a different scope. Alarm and service delays are possible.

The Telegram [temporary contact window](https://core.telegram.org/bots/api#chatjoinrequest) lasts at most five minutes and can end with processing or another administrator's contact. JoinBot first confirms approval, then attempts the optional message. A user who never started the bot may be unreachable. The request, approval and welcome are different outcomes.

## Offline rehearsal

Never point a test at a production URI. The converter accepts an existing, authorized, uncompressed, single-database mongodump directory. It opens no network connection. Keep private data and outputs outside Git on encrypted storage. Retain the full frozen dump and MongoDB metadata as the rollback source.

```sh
umask 077
python scripts/migrate.py /secure/disposable-dump /secure/new-rehearsal --bot-id "$EXPECTED_BOT_ID"
```

The destination must be new. Validate manifest.json against the source inventory, independent record counts and checksums. The archive preserves raw BSON and index metadata byte for byte. Matching grid-N.bin and grid-N.json files contain the original payload and metadata. The converter checks sequence, lengths and orphan chunks. stage.sql is tested twice against a disposable SQLite database. The script retains 64-bit decimal IDs and signed integer counters. It deduplicates valid CSV IDs and extracts enabled Start slots without changing labels or styles.

A nonzero exit disqualifies all outputs. Examine blockers, including pending receipts, active jobs, cooldowns, inconsistent statistics and media without a usable reference. Old task state must remain in the backup. An active job cannot be imported automatically. Inspect the raw dump for pending runtime waits and application-specific collections separately. Check the supplied bot ID against getMe and the dump provenance. File IDs are bot-specific. The converter cannot prove that a supplied ID belongs to a token. A different bot requires a fresh authorized provisioning exercise. No production re-upload is implicit.

Use a disposable empty local D1 database for the next rehearsal. Apply the schema as in README, then use `npx wrangler d1 execute joinbot --local --file /secure/new-rehearsal/stage.sql`. Compare registry IDs, JSON, counters, file references, and button positions. Repeat against the same isolated, quiescent target and compare again. Never apply the stage file to a running or populated service. It cannot merge two live databases. If staging fails, retain evidence and start with a new empty target.

## Incident handling

- Inspect Cloudflare request, CPU, row, storage and error analytics and Telegram webhook status on demand. Watch 429, 503, quota errors and queue growth. The service has no idle scan.
- A durable actor schedules another alarm on handled errors. The platform retries an unhandled alarm failure only a limited number of times. During quota exhaustion writes and alarm scheduling themselves can fail. Stop admitting traffic if necessary, preserve accepted work, restore capacity and verify recovery. Telegram retains updates for a limited period, so a prolonged outage can lose unaccepted requests.
- For an authorized repair, set a separate random RECOVERY_SECRET of at least 32 characters as a temporary Wrangler secret. POST application/json to /recover over HTTPS with the X-Recovery-Secret header and a body such as `{"target":"join:0"}`. Valid targets are join:0 through join:31, limits and user followed by a colon and a private user ID. This requests a bounded wake-up and returns the queue depth, prior alarm, broadcast state and first 20 review records. It cannot clear reviews or force an early mutation. Remove the secret after repair. Restrict responses to authorized operators. Find affected users from authorized incident records. There is no automatic global sweep.
- Compare operation time, update ID, source, destination, message IDs and phase against authorized Telegram history. Missing evidence stays unresolved. Do not clear storage or retry uncertain sends. Use /cancel to close an owner's broadcast review, preserving evidence. Completed receipt keys and copy proof pages expire after 48 hours. Open reviews require manual retention management. Live UI state and the latest owner report persist. Telegram may reject message deletion.

## Cutover and rollback

1. Obtain explicit approval for data access, transfer, deployment and receiver switch. Inventory bot identity, menus, storage, active jobs, deadlines and versions. Verify an encrypted backup restore on disposable infrastructure. Confirm the free plan can support the actual workload.
2. Freeze administrative writes. Drain or explicitly cancel old jobs, resolve all uncertain sends, preserve every source message and wait out active cooldowns. Stop the poller, confirm its last accepted offset and take the final consistent backup. Never run both receivers for a token.
3. Repeat validation against an empty approved target. Account for every collection and verify counts and settings. Deploy the approved version with webhook registration still off. Verify health, menus and bindings. Register manually without dropping pending updates, then check identity, counters and duplicate handling.
4. For rollback, freeze writes, remove the webhook without dropping updates and drain already accepted DO work. Removing the webhook does not stop alarms. Capture the Worker version, D1 export, current DO state, review records and clocks. Keep the Worker and namespaces intact. Prefer reverting to a compatible Worker version sharing the schemas.
5. Before returning to Python, reconcile new users, settings, counters, receipt IDs, unfinished work and remaining deadlines into a tested MongoDB restore under separate authorization. There is no automatic reverse-sync or safe old-poller resume with outstanding DO tasks. Leave the poller stopped until reconciliation is complete. Restore the pinned snapshot only with the verified data, then check single receiver ownership. Never delete D1, actor storage or the old dump during rollback.

