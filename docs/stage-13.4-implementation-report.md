# Stage 13.4 – Edge state (DynamoDB) implementation report

| Item       | Value                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------- |
| Status     | Implemented, approved and **committed locally** (2026-12-15). Not pushed, not deployed   |
| Date       | 2026-12-14; status updated 2026-12-15                                                    |
| Commit     | `56bb847` (together with Stage 13.3)                                                     |
| Design     | [`stage-13-integrations-design.md`](stage-13-integrations-design.md) Sections 7, 9, 11.3 |
| Migrations | none (no database change)                                                                |
| Packages   | `@aws-sdk/client-dynamodb` (approved; recorded as `^3.1189.0`)                           |
| AWS        | nothing created or called; the adapter is tested with a mocked SDK client                |

## 1. What was built

| File                                         | Purpose                                                                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `src/server/integrations/edge/store.ts`      | `EdgeStore` interface, key builders, window/TTL maths, input checks, `EdgeUnavailableError`                            |
| `src/server/integrations/edge/fake.ts`       | In-memory `FakeEdgeStore`: refused in production, bounded (10 000 items), atomic per process                           |
| `src/server/integrations/edge/dynamodb.ts`   | DynamoDB adapter: low-level client, one conditional write per operation, 1 s timeout, 2 SDK attempts, error codes only |
| `src/server/integrations/edge/policy.ts`     | The outage policy (one table, one place) and the three helpers the ingest service uses                                 |
| `src/server/integrations/edge/config.ts`     | Driver selection: fake by default outside production; production must be `dynamodb`; configurable limits               |
| `src/server/integrations/webhooks/ingest.ts` | Rate limit and duplicate fast path after the signature check; 429 `rate_limited`; mark accepted after commit           |
| `src/server/integrations/webhooks/local.ts`  | The local adapter gets its edge store from `edge/config.ts`                                                            |

## 2. Key design and TTL

One table, partition key `pk` (String), no sort key, TTL attribute `expiresAt` (epoch seconds),
set in **every write that creates an item**. Items never hold payloads, personal data, an
organization id or the raw delivery id.

| Item         | Key                                              | Attributes                                                         | TTL (`expiresAt`)             |
| ------------ | ------------------------------------------------ | ------------------------------------------------------------------ | ----------------------------- |
| Delivery     | `DLV#<integration uuid>#<sha256(delivery id)>`   | `status` RECEIVED/ACCEPTED, `bodySha256`, `eventId`, `firstSeenAt` | first seen + 7 days           |
| Rate counter | `RL#<integration uuid>#<bucket>#<minute number>` | `hits`                                                             | end of the minute + 2 minutes |

- Bucket: `wh` (webhooks), `r` (API reads), `w` (API writes). Minute number = ⌊epoch ms / 60 000⌋.
- Expiry is **checked in code** as well (DynamoDB deletes expired items only eventually): an expired
  delivery item counts as absent; an old rate window is never read because the minute is part of
  the key.
- `markAccepted` never changes `expiresAt`.
- The integration id must be a lower-case uuid (checked before any key is built), so no key can
  be injected with `#`.

## 3. Atomicity and concurrency

| Operation       | DynamoDB request                                                                                                      | Guarantee                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Count a request | `UpdateItem ADD #hits :one SET #exp = if_not_exists(#exp, :exp)` with `attribute_not_exists(#hits) OR #hits < :limit` | One conditional write: never more than `limit` per window, refusals not counted |
| First sighting  | `PutItem` (RECEIVED) with `attribute_not_exists(pk) OR #exp < :now`                                                   | Exactly one concurrent request sees `new`                                       |
| Seen before     | `GetItem` with `ConsistentRead: true`                                                                                 | Reads the latest committed state                                                |
| After commit    | `UpdateItem SET #s = :accepted, eventId = :e` with `attribute_exists(pk) AND bodySha256 = :h`                         | Only the recorded body is marked; a missing item is not created                 |

There is no read-modify-write in code. The fake changes its map without an `await` between check
and change, so requests in one process are serialized; it is not shared between processes.
**PostgreSQL stays authoritative**: `RECEIVED` never blocks, and the `(integration_id,
delivery_id)` unique key decides every duplicate the edge cannot answer.

## 4. Order in the ingest service

size → content type → headers and timestamp → integration (PostgreSQL) → secrets (KMS) →
**signature** → **rate limit** → **duplicate fast path** → JSON and schema → PostgreSQL insert
→ mark accepted (best effort).

Edge state is used only **after** the signature was verified: unauthenticated requests cannot
use up an integration's limit, and an edge outage can never skip authentication. A fast-path
duplicate still needs a valid signature, an active integration and an active secret (all checked
in PostgreSQL on every request).

## 5. Outage and fallback policy

| Edge operation      | Edge unavailable (error, timeout, throttling, full fake)                           |
| ------------------- | ---------------------------------------------------------------------------------- |
| Webhook rate limit  | **503** `temporarily_unavailable`, `Retry-After: 30`, nothing stored (fail closed) |
| API write limit     | 503 (fail closed) – used from Stage 13.7                                           |
| API read limit      | allowed and logged as degraded (R3) – used from Stage 13.7                         |
| Duplicate fast path | skipped; PostgreSQL decides (202 / 200 / 409 as usual)                             |
| Mark accepted       | ignored and logged; the next duplicate is answered by PostgreSQL                   |

- There is **no in-memory fallback in production**: the fake is refused there, an unset driver is
  misconfigured, and `dynamodb` never falls back. "Allow" for reads means "not counted".
- The policy is data (`OUTAGE_POLICY`) and is tested as such.
- Programming errors (invalid input) are never turned into allow/skip.

## 6. Security review

| Check                           | Result                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Source of truth                 | PostgreSQL only; edge loss changes speed, never results                                                  |
| Authentication bypass by outage | impossible: edge calls run after the signature and PostgreSQL checks; outage → 503 or PostgreSQL path    |
| Tenant isolation                | keys start with the PostgreSQL-resolved integration uuid; tests: limits and delivery ids per integration |
| Data minimization               | hashes, counters, uuids and times only; tests check no raw delivery id in items or requests              |
| Logs                            | error codes only, never AWS messages, delivery ids, bodies or signatures                                 |
| Fake in production              | refused by the constructor and by the configuration                                                      |
| Memory                          | fake bounded (expired items removed first, then "capacity" = outage)                                     |
| Slow edge                       | 1 s per call, 2 SDK attempts → quick 503 / skipped fast path                                             |
| Credentials                     | runtime role only (13.8 IAM: ingest PutItem/GetItem/UpdateItem; API UpdateItem on `RL#` keys)            |

## 7. Tests

| File                                        | Tests | Covers                                                                                                                 |
| ------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------- |
| `tests/integrations/edge-store.test.ts`     | 25    | Keys, windows; the same contract run on the fake and the DynamoDB adapter: concurrency, expiry, idempotency, isolation |
| `tests/integrations/edge-dynamodb.test.ts`  | 18    | Exact SDK requests (keys, conditions, TTL, ConsistentRead), error mapping, timeout, caller abort, client settings      |
| `tests/integrations/edge-policy.test.ts`    | 12    | The outage policy table, limited/allowed per bucket, skip/ignore, configuration rules                                  |
| `tests/integrations/webhook-ingest.test.ts` | +12   | 429 + Retry-After, quota only after authentication, isolation, fast path, outages, RECEIVED retry, 7-day expiry, bound |
| `tests/integrations/edge-dynamo-mock.ts`    | –     | Mocked SDK client: real command classes and `ConditionalCheckFailedException`, atomic writes, random interleaving      |
| `tests/db/webhook-ingest.test.ts`           | +1    | Real PostgreSQL: with the edge down, 6 concurrent duplicates still give one row; rate-limit outage → 503               |

## 8. Limitations

- Fixed one-minute windows allow up to 2 × limit across a window boundary (accepted in the design).
- Limits are per deployment (`INTEGRATIONS_RATE_LIMIT_*`). The column `integrations.rate_limits` exists
  since 0048 for per-integration values, but no code uses it yet.
- The fake is per process: local multi-instance setups do not share limits (development only).
- The real table, TTL setting, IAM and the gateway endpoint are created in 13.8; behaviour against
  real DynamoDB (and DynamoDB Local) was not tested here.
- No circuit breaker: during an outage every request waits up to the 1 s timeout before 503.
- The API rate limits (`api_read`, `api_write`) are implemented and tested in the policy but are
  only called once the external API exists (Stage 13.7, not started).

**Status on 2026-12-15.** Nothing in this stage changed afterwards. No DynamoDB table exists; the
adapter has only been tested with a mocked SDK client. Production needs `INTEGRATIONS_EDGE_DRIVER=dynamodb`
and the table from Stage 13.8.
