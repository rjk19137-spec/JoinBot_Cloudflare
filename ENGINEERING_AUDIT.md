# Engineering hardening and acceptance report

Baseline: 53e3305a631de762e303d809e1bd64717467644a.
Original public Start and About headings are an explicitly approved exception
to the internal heading format. The 11-command menu and owner-only permission
boundary remain. Rule 23 (chat picker) is not applicable to JoinBot. No
new bot feature, paid service, polling loop or production data migration was
introduced.

## Changes and invariants

- HTTP ingress validates untrusted update structures. Typed Telegram transport
  distinguishes confirmed responses, rate refusals and uncertain outcomes.
  Logs contain method and error code, not tokens or raw upstream text.
- Command actors, join actors and queue helpers are separate modules. Existing
  Actor/Join class names, 32-shard routing, storage keys and database schema
  remain compatible.
- Per-recipient broadcast checkpoints remain durable. A confirmed FloodWait
  for one recipient is not lost because another recipient's result is unknown.
  Unconfirmed copies and pins are counted separately; review never blindly
  repeats an uncertain mutation. Cancellation prevents subsequent operations.
- Ambiguous aggregate commits reload durable state instead of overwriting it.
  Corrupt checkpoints and dangling active pointers are retained for review.
- Join accounting coalesces independent writes in one same-alarm D1 batch
  without caching mutable settings or introducing a waiting timer.
- Obsolete input labels are cleaned only after successful navigation or a
  replacement response. The public content and original headings are unchanged.
- Node tooling is pinned to the tested 24.24.0 version. The existing pinned
  runtime development dependencies are retained. Type checking, unused-symbol
  checks, Prettier and npm audit run in quality CI. No production npm dependency
  is added.
- /health tests configuration/database access; /ready additionally checks the
  persisted bot ID and webhook registration. Neither contacts Telegram.
  Readiness is not proof of a fresh live Telegram delivery.

## Rule acceptance checklist

| Rule | Implementation / evidence |
|---|---|
| 01–05 | Existing panel, button, prompt and navigation builders; public headings preserved |
| 06 | Owner check in ingress and handlers; menu reconciliation |
| 07 | Webhook + one-shot alarm architecture; existing daily identity refresh |
| 08–14 | Existing reusable pages, text prompts, send-before-delete and fixed Back routes; added label cleanup |
| 15–16 | Bounded gates, batch accounting, modular source, typed protocol and API response |
| 17 | Workerd integration, fault injection and matched CI; live tests still required |
| 18 | Cancellation markers and per-recipient recovery |
| 19–20 | Existing entities, custom markup and File IDs preserved |
| 21–22 | Internal English UI and existing width checks |
| 23 | Not applicable: no chat-picker workflow |
| 24 | Exact confirmed retry-after deadlines, persisted pending gates and conservative uncertainty review |

This is an implementation checklist, not a blanket certification that every
rule passes every live path. Tests do not establish exactly-once Telegram
delivery, or a guarantee of latency or uptime. The legacy dynamic content
adapter still uses the flexible Data type. Full type-safety conversion,
coverage/mutation thresholds, production profiling and a verified backup
restore require additional evidence. No production broadcast or join load
test was run.

## Release and rollback

The existing Cloudflare main build trigger should run npm test before its
Wrangler deploy command. Check the Git commit associated with the successful
Cloudflare build, deployed version and actual source. Check /health and /ready,
then verify private /start, About/Back and owner command/menu behavior using
authorized accounts. A rejected owner scope requires the owner to initiate
contact and an observed successful reconciliation. Do not delete a pending
receipt, production database or an ambiguous delivery proof to force readiness.

For rollback, first drain or reconcile active work. Restore the last verified
compatible Worker version, keep existing D1 and DO bindings and stored state,
and recheck the daily Cron and owner access. Do not roll back to a version
that cannot interpret a currently active job format. Wrangler code rollback
does not restore external data.
