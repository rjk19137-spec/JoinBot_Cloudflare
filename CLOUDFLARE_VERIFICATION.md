# Cloudflare verification · 26 December 2026

**Release decision** — ready for an authorized isolated trial only. No live Telegram, Cloudflare deployment, webhook change, production export or database transfer was performed. Live performance, alarm latency, deletion permissions, non-starter contact and rollback remain release gates.

## Provenance and checks

[Source](https://github.com/rjk19137-spec/JoinBot/commit/16d4dfbb10b99d9c64eb6b4903f68e72188a43af) and [destination starting point](https://github.com/rjk19137-spec/JoinBot_Cloudflare/commit/08e86e46f71717a2e47aaa20aaa81a748047f91f) share tree a170d85507cd520f8963fd3c248b8da551efd9ae. All 19 paths, sizes and blob IDs matched. Both default_start.jpg paths retain the same 1,369,968 bytes and blob 4fe13f8b60451cb7452dc07179cf06019eac71cd.

- Local Python 3.12 ran 15 of 63 tests. The executor could not start mongod. [Python CI with MongoDB 8](https://github.com/rjk19137-spec/JoinBot_Cloudflare/actions/runs/51920048638) independently ran all 63 successfully on Python 3.15.3.
- Local Node 24.24.0, TypeScript 7.1.2, Wrangler 4.177.0, workerd 2026-12-17, Miniflare 5.20261217.1 and Workers types 5.20261223.1. Compatibility date matches workerd. npm lockfile pins transitive dependencies. No production npm library. The CLI dry-run bundled both SQLite classes and the D1 binding. Wrangler applied 0001.sql locally.
- 79 Node test results including the workerd suite parent and six additional offline Python tests. These group several original behaviors and replace poller-specific checks. Counts alone do not imply one-for-one equivalence. The two test harnesses exercise real local alarms and controlled cold instances with simulated failure points. The latter substitutes storage and network adapters around the built code.
- [Same-runner benchmark evidence](https://github.com/rjk19137-spec/JoinBot_Cloudflare/actions/runs/51920048604) at 3700901ae1d8eee48622e0cada414f36ded291cf. Subsequent tests also check recovery, proof expiry, storage and concurrent owners. See the final commit's checks for the most recent measurements.

## Burst results

Each row is one burst. Approval and welcome columns are p50 / p95 / p99 elapsed milliseconds from burst start. CPU milliseconds and peak KiB compare Python and the Node harness. JSON bytes are outgoing / incoming simulated Telegram payloads. The Python process dispatches batches of 100 in memory. The Worker receives HTTPS-shaped requests via Miniflare in groups of 40, persists actor state and uses intercepted network responses. Both model 2 ms approval and 1 ms welcome service. Node process metrics exclude workerd subprocess CPU. Neither environment reproduces edge latency or Telegram capacity.

| Joins | Python approval | Worker approval | Worker welcome | CPU Py / Node | Peak KiB Py / Node | API calls | Worker bytes |
|---:|---|---|---|---|---|---:|---|
| 1 | 4.713 / 4.713 / 4.713 | 26.1 / 26.1 / 26.1 | 46.8 / 46.8 / 46.8 | 4.13 / 42 | 55920 / 195908 | 2 | 98 / 94 |
| 10 | 8.209 / 10.673 / 10.673 | 62.3 / 64.7 / 64.7 | 89.1 / 90 / 90 | 20.07 / 60 | 56176 / 197700 | 20 | 984 / 940 |
| 50 | 20.694 / 34.95 / 35.039 | 224.1 / 399.5 / 400.1 | 271.6 / 424.8 / 425.1 | 65.65 / 221 | 56432 / 204612 | 100 | 5000 / 4700 |
| 100 | 31.827 / 63.613 / 64.308 | 337.2 / 477.9 / 480 | 417.6 / 636.1 / 636.7 | 123.49 / 268 | 56944 / 214844 | 200 | 10124 / 9400 |
| 500 | 166.427 / 398.938 / 440.008 | 1688.4 / 2930.2 / 2932.7 | 2036.4 / 3061.7 / 3098.9 | 596.44 / 927 | 57584 / 273596 | 1000 | 51000 / 47000 |
| 1000 | 431.85 / 893.644 / 947.734 | 3545 / 5531.5 / 6027.9 | 3888.8 / 5831.9 / 6132.3 | 1160.71 / 1431 | 57840 / 334308 | 2000 | 103324 / 94000 |

The Worker simulation was slower at each tested load. At 1,000 joins approval p95 increased from 893.644 to 5,531.5 ms. Welcome p95 increased from 1,011.772 to 5,831.9 ms. The Node harness also consumed more memory. GNU time recorded 8.71 s user CPU, 1.94 s system and 334,436 KiB peak for the full Worker benchmark process tree. These values cannot be used as per-invocation Cloudflare usage. The 1,000-join Python case used 2,158 DB operations, 1,117,938 outgoing and 472,012 incoming BSON bytes. Telegram JSON totals were 99,324 / 104,000 bytes. Wire overhead and internal Cloudflare network bytes remain unmeasured.

In a separate local trial, replacing one object per update with 32 shards reduced observed 1,000-join approval p95 from 5,607.7 to 3,297.5 ms. It also reduced welcome p95 from 7,246.7 to 3,384.3 ms. One run per design is insufficient to establish a stable speedup. The shared cooldown actor, D1 writes and emulator bridges remain potential bottlenecks.

The Python socket harness measured 733 / 3,190 MongoDB and 628 / 268 API bytes during 52 idle seconds, including two polls. Under 100 joins it recorded 191,081 / 70,256 MongoDB and 54,301 / 39,011 API bytes. The Worker test observed zero outbound Telegram calls during a fresh two-second idle sample. One-shot expiry alarms can run later. No interval, long poll, idle keepalive or recurring scan is configured.

## Free plan budget

Verified against [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/). Recheck the account before rollout.

| Dimension | Free allowance |
|---|---|
| Workers | 100,000 requests/day, 10 ms CPU per HTTP request, 128 MB memory, 50 subrequests per invocation |
| SQLite DO | 100,000 requests including alarms/day, 13,000 GB-s/day, 5M reads and 100,000 writes/day, 5 GB total |
| D1 | 5M rows read and 100,000 written/day, 5 GB total, 500 MB per database, 10 databases |

A local D1 metadata sample for approval, snapshot and cleanup returned six rows read and three written. A first Start effect with unique registry insertion and cleanup returned four reads and five writes, excluding the separate settings lookup. A local single-join DO instrumentation sample recorded one admission, one processing alarm of 25 ms and SQLite footprint growing from 4,096 to 12,288 bytes with three retained keys. This includes allocation overhead. The sample excludes the shared gate and future cleanup. Do not extrapolate storage linearly. Duration depends on residency and hibernation. At 128 MB, 25 ms corresponds to about 0.0032 GB-s of active time alone.

For an isolated successful join with welcome, plan one inbound request, one admission, two gate calls, one processing alarm and one later expiry alarm. Four joins per alarm and batched cleanup can reduce the alarm count. Per join, two Telegram requests, two gate requests and three SQL statements are below the invocation limit even in groups of four. A conservative logical write model counts three intake keys, two intent/receipt pairs, one accounting snapshot, three completion writes or deletes, two expiry deletions and two alarm sets, totaling 15. The first modeled bottleneck is DO writes at about 6,666 joins/day without other use. Billing and concurrent alarm coalescing need live confirmation.

| Daily joins | Worker requests | Estimated DO requests / writes | D1 reads / writes | 30-day DO writes |
|---:|---:|---:|---:|---:|
| 100 | 100 | 500 / 1,500 | 600 / 300 | 45,000 |
| 1,000 | 1,000 | 5,000 / 15,000 | 6,000 / 3,000 | 450,000 |
| 5,000 | 5,000 | 25,000 / 75,000 | 30,000 / 15,000 | 2,250,000 |
| 10,000 | 10,000 | 50,000 / 150,000 | 60,000 / 30,000 | 4,500,000 |

Daily limits cannot be pooled across a month. Treat 5,000/day as an illustrative ceiling with a quarter of logical writes reserved, not a throughput guarantee. Without welcomes subtract a gate call, a Telegram request and two checkpoint writes. Per retry add a gate publication, recheck, mutation attempt, scheduling and checkpoint writes. Reserve at least 12 extra logical writes for a simple refusal and wake, then measure repeated waits. A 1,000-user broadcast uses eight nonempty recipient pages plus a terminal lookup, 1,000 copies and up to 1,000 pins. Four mutations per alarm require at least 250 or 500 processing alarms respectively, plus reporting and cleanup. Allow roughly three checkpoint writes and one gate call per mutation before pagination, reports, proofs, cancellation or retries. Sum all bots and other Workers on the same account. Storage retention, duration or shared usage can bind earlier. Investigate usage before reaching 75% of any allowance.

## Owner rules

| Rule | Implementation and evidence |
|---:|---|
|1|Shared heading builder and page format assertions.|
|2|Small caps, Add and Back prefix assertions.|
|3|Italic prompt helper and success replies after confirmation.|
|4|Direct and nested route checks.|
|5|Edit first and replace after known edit rejection. Live deletion can fail.|
|6|Private chat checks, owner checks on actions and jobs, public Start and About.|
|7|No polling. See idle measurements and alarm costs.|
|8|Reusable page and keyboard builders in src/ui.ts.|
|9|Separate text-only input and feedback sends.|
|10|Failed replacement, storage outage and ordered cleanup tests.|
|11|Tracked page prompts, previews, label IDs and Back cleanup.|
|12|Same ID navigation and narrow replacement fallback.|
|13|External style, case and markup tests.|
|14|Fixed parent destinations by page and root.|
|15|Sharded bounded alarms. Regression measured above.|
|16|No runtime packages. Shared journal, renderer and menu data.|
|17|Workerd, controlled faults, offline fixtures and resource samples. Live measurements outstanding.|
|18|Cancellation marker, stopped jobs and review retained across restarts.|
|19|Entity spanning two substitutions, media IDs, markup and GridFS byte tests.|
|20|Server-side copy and reusable file IDs. Manual upload only.|
|21|Meaningful first lines tested at 48 characters or longer. Telegram controls actual width.|
|22|English internal text, separate custom renderer.|
|23|Chat Picker is inapplicable and absent.|
|24|Repeated waits through 99,999 seconds, lost acknowledgements, restart, separate pin and report tests. Unknown outcomes require review.|

## Original behavior coverage

Original test numbers use declaration order in test_production.py (1–49) then test_rules.py (50–63). The original suite still runs unchanged. The new checks are grouped by observable behavior.

| Cases | Worker equivalent |
|---|---|
|1–3, 8–11, 21, 24, 38–40, 44, 58|Controlled deadlines, gate scope, HTTP ambiguity, lost D1 acknowledgement, confirmed-only accounting, private-data minimization and URL validation.|
|4–7, 13, 20, 25, 33, 37, 49|Authorization, readiness, atomic admission failure, legacy ID fixtures, malformed request, concurrent admission, interrupted flight and late-input review. Polling lease, offset, conflict and shutdown mechanisms are replaced by webhook admission and alarms.|
|12, 23, 27, 43, 63|Bursts, owner input under load, concurrent settings revision conflict, ordered label and URL submission, duplicate webhook race.|
|14–18, 22, 29, 31–32, 34–36, 46, 48, 50–57, 59|All commands and current panel actions, stale and cross-owner rejection, menu scopes, successful replacement before cleanup, recovered panel, failed prompt, legacy split, slots, custom media and entity preservation. Legacy file-ID repair requires authorized provisioning.|
|19, 26, 28, 30, 41–42, 45, 47, 60–62|Recipient snapshot cutoff, pagination, saved copy before pin, ambiguous copy/pin/report, cancellation during waits, queued commands, completion notice recovery and retained reviews.|

Live proof requires a disposable deployment and test bot. In particular the tests do not demonstrate exactly-once Telegram mutations, real quota exhaustion, recovery from all possible eviction points, exact wall-clock wakeup, a production import or a reverse migration.
