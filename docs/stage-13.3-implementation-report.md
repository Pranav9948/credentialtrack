# Stage 13.3 – Webhook core: implementation report

| Item       | Value                                                                                                        |
| ---------- | ------------------------------------------------------------------------------------------------------------ |
| Status     | Implemented, approved and **committed locally** (2026-12-15). Not pushed, not deployed; no AWS commands run. |
| Date       | 2026-12-14; status updated 2026-12-15                                                                        |
| Commits    | `56bb847` (intake, together with Stage 13.4), `79adc33` (`webhook-to-enrollment` test)                       |
| Design     | [`stage-13-integrations-design.md`](stage-13-integrations-design.md) Sections 6.4, 7, 8                      |
| Migrations | **None.** The ingest database functions already exist in 0049 (`ingest_*`, ingest role only).                |
| Packages   | None added                                                                                                   |

## 1. What was built

| File                                                          | Content                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/integrations/webhooks/signature.ts`               | `generic_hmac_v1`: header parsing (`X-CT-Timestamp`, `X-CT-Delivery-Id`, `X-CT-Signature: v1=<hex>`, up to 5 values), ±300 s window, HMAC-SHA256 over `"{ts}.{deliveryId}." + raw body`, constant-time comparison, `signWebhook` helper.                                            |
| `src/server/integrations/webhooks/registry.ts`                | Verifier registry (by provider) and strict schema registry (by provider and event type): `ping`, `enrollment.requested`. Returns the event type and the validated `data` object, ids in lower case (corrected in 13.6 Gate 0, Section 5). Field paths only in errors, never values. |
| `src/server/integrations/webhooks/store.ts`                   | `IngestStore` port: exactly the three 0049 functions; PostgreSQL implementation over any `Queryable`.                                                                                                                                                                               |
| `src/server/integrations/webhooks/ingest.ts`                  | The ingest service (order below), decrypted-secret cache (≤ 5 min, zeroed on expiry), response mapping, safe logging.                                                                                                                                                               |
| `src/server/integrations/webhooks/local.ts`                   | Local adapter: off unless not production + fake driver + `INTEGRATIONS_INGEST_DATABASE_URL`; refuses any database role other than `credentialtrack_integration_ingest`; uses the approved `KmsDecryptor` (fake KMS locally).                                                        |
| `src/app/api/integrations/local/webhooks/[publicId]/route.ts` | Local stand-in for API Gateway + ingest Lambda (404 when off). Added to the guard-coverage allow-list with its reason.                                                                                                                                                              |

Ingest order in this stage (13.4 added the rate limit and the duplicate fast path after the signature
check, see the [13.4 report](stage-13.4-implementation-report.md), Section 4): size (413) → content type (415) → public id format and header/time checks (401,
before any database or KMS work) → integration active? (PostgreSQL) → usable secrets → KMS
decrypt (cached) → constant-time HMAC against every usable secret (401) → JSON (415) → strict
schema + allowed event type (422) → `app.ingest_record_event` (idempotent on integration + delivery id).

Responses follow design 7.2: 202 `pending`, 200 `duplicate` (same id), 409 `delivery_id_reused`,
401 `invalid_signature` (one message for every authentication problem), 413, 415, 422 with field
paths, 503 `temporarily_unavailable` with `Retry-After`.

## 2. Security review

| Topic             | How it is handled                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authority         | PostgreSQL decides: the integration and organization must be active and the secret usable, both when resolving and again inside `ingest_record_event`. A change in between gives 401 and stores nothing (tested).                                                                                                                                                    |
| Role separation   | Ingest uses only the ingest role's three functions; the test runs every query as that role and shows it cannot read tables or call admin functions. The web app role cannot run the ingest functions (0049 allow-lists, tests 22a–22c). The local adapter checks `current_user` before the first query.                                                              |
| Tenant isolation  | The organization comes from the integration row, never from the request. Secrets are decrypted with an encryption context of organization + integration + secret id. A ciphertext copied to another integration fails to decrypt; another integration's secret never verifies (tested in memory and in PostgreSQL). Cache keys include organization and integration. |
| Signatures        | HMAC-SHA256 over the exact raw bytes; `timingSafeEqual`; every secret is checked (no early exit); header problems are refused before any database or KMS call.                                                                                                                                                                                                       |
| Replay            | ±300 s timestamp window plus the PostgreSQL unique (integration, delivery id): a replayed delivery is a duplicate and is never processed twice.                                                                                                                                                                                                                      |
| Idempotency       | `ON CONFLICT DO NOTHING` in the database; same body → 200 with the original id, different body → 409. Six concurrent identical deliveries → one row, one 202 (tested against PostgreSQL).                                                                                                                                                                            |
| Personal data     | Strict schemas: unknown fields refused anywhere; `externalReference` limited to `[A-Za-z0-9_-]{1,64}`; 422 answers list field paths, never values.                                                                                                                                                                                                                   |
| Logs              | Integration id, delivery-id **hash**, event id/type, status, reason code, duration. Never: body, headers, signatures, secrets, delivery id (tested with `captureLogs`). Redaction (Stage 13.2 T9) also removes `whsec_…` and `signature` keys.                                                                                                                       |
| Secrets in memory | Decrypted only in the ingest process; cached ≤ 5 minutes per secret and zeroed on expiry; a revoked secret is never used even while cached, because only secrets that PostgreSQL returns as usable are looked up.                                                                                                                                                    |
| Local adapter     | Never in production (refused by config, as is the fake KMS); no session or cookies are used; the route reads at most 64 KB as declared by Content-Length.                                                                                                                                                                                                            |

## 3. Tests added

| File                                           | Tests | Covers                                                                                                                                                                                                                                                               |
| ---------------------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/integrations/webhook-signature.test.ts` | 34    | Valid signature, wrong secret, changed body, delivery id or timestamp, several signature values, window edges (±300 accepted, ±301 refused), 12 malformed header cases; strict schemas incl. personal data, unknown types, not-allowed types, no values in errors.   |
| `tests/integrations/webhook-ingest.test.ts`    | 20    | All response codes, duplicates and conflicts, concurrent duplicates, disabled integration / revoked secret, rotation, cross-tenant secret and copied ciphertext, cache TTL and revocation, database/KMS failures (503 vs 401) and retry, no secrets or body in logs. |
| `tests/integrations/webhook-local.test.ts`     | 3     | Adapter on/off rules (production refused), ingest-role guard, 404 when off.                                                                                                                                                                                          |
| `tests/db/webhook-ingest.test.ts`              | 10    | Real PostgreSQL as the ingest role: stored row and organization, duplicates, 6-way concurrency, cross-tenant, copied ciphertext, disabled / suspended / retiring / expired / revoked, race with a disable, 422/415 store nothing, no direct table access.            |

Stage 13.2 follow-up (same session): `tests/db/integrations-admin.test.ts` gained 2 tests for rotation
compensation (success and failure). The durable rotation design is a separate proposal:
[`stage-13.2-rotation-recovery-proposal.md`](stage-13.2-rotation-recovery-proposal.md) (at that time not
implemented; it has since been built as migration 0053).

## 4. Limitations

As written on 2026-12-14; the notes in bold show what has changed since.

- **Edge state (13.4):** no DynamoDB duplicate fast path and no per-integration rate limits yet;
  every delivery reaches PostgreSQL (still correct, because PostgreSQL is the duplicate check).
  **Done in Stage 13.4.**
- **Provider:** only `generic_hmac_v1` exists, so the service uses it directly.
  `ingest_resolve_integration` does not return `provider`; a second provider needs that column
  in the function's result (a small migration then).
- **Processing (13.5):** events are stored as `pending`; nothing processes them yet. **The processor was built
  in Stage 13.5 and runs locally only; it is not scheduled or deployed (13.8).**
- **Local adapter:** needs a local password for the ingest role (`CT_INTEGRATION_INGEST_DB_PASSWORD`
  and `db:bootstrap`) and the integration migrations in the development database. They are not applied
  there (**still so: decision D6 of the 13.6 plan is open**).
- The ingest Lambda entry point, API Gateway and real KMS decryption are Stage 13.8.

## 5. Correction (2026-12-15, Stage 13.6 Gate 0)

Intake stored the whole webhook envelope (`{"type", "data"}`) in `inbound_events.payload`, but the
event processor reads the ids at the top level. Every real `enrollment.requested` event would have
failed with `invalid_payload`. Intake now stores the complete validated `data` object; the type is in
its own column, as before. Ids sent in capital letters are stored in lower case. Nothing was deployed,
so no stored events were affected.

`tests/db/webhook-to-enrollment.test.ts` (7 tests) covers the complete flow from a signed webhook to
one enrollment. Without the fix 5 of the 7 failed; with it all pass. The signature, the body hash and the
strict validation did not change, and no migration was needed.

**Test isolation (13.6 Gate 1).** `tests/db/webhook-ingest.test.ts` now holds the shared processor queue
lock (`acquireProcessorQueueLock`), so the processor tests can never claim the events it commits.
