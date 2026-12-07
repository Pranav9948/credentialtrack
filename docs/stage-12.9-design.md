# Stage 12.9 — Secure Report Downloads: Architecture and Security Design

Status: **design, revision 2: your decisions D1–D9 recorded; waiting for approval to
implement.** No source file, migration, package, database, container or AWS resource was
changed while preparing it. Stage 12.8 is **not** approved: its normal production build and
its manual browser checks are still pending.

Everything below was checked against the **current code**, not only the earlier reports.

---

## 0. Decisions recorded (review of revision 1)

| #   | Decision                | Recorded outcome                                                                                                                                                                                                                                                                      |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Download ownership      | **Option A approved.** R2 stays: only the requester downloads. Owners and admins see the organization export list (metadata) but cannot download another user's export; they request their own. No manager-download migration. The requester-only rule is not changed or weakened.    |
| D2  | Organization-wide limit | **Approved with conditions:** 300 per organization per 10 minutes, enforced **across all app instances** (PostgreSQL, §6), never process memory; if the limiter cannot be consulted → safe temporary error (no bypass); limited requests audited without links or secrets.            |
| D3  | Streaming               | **Signed storage URLs.** File contents are not proxied through Next.js.                                                                                                                                                                                                               |
| D4  | Scope                   | **Downloads only** (reports and evidence packs). Export creation and listing endpoints unchanged.                                                                                                                                                                                     |
| D5  | Friendly errors         | **Approved.** Browser-facing messages are friendly; raw database, storage or internal messages are never shown.                                                                                                                                                                       |
| D6  | Audit names             | **Finalized in §7:** `report.export_download_link_issued`, `report.export_download_denied`, `report.export_download_rate_limited`, `report.export_download_storage_unavailable`. No event called "downloaded". **A link is issued only if its audit row is committed** (fail closed). |
| D7  | Expiry cap              | **Approved:** optional `notAfter` on `createDownloadLink`; link expiry = min(issue + 5 min, export `expires_at`). Existing callers unchanged.                                                                                                                                         |
| D8  | Revocation wording      | **Clarified:** no "revoked" export state. Four distinct causes: export expired; user's role no longer permits it; membership or organization not active; file missing from storage (§4, §10).                                                                                         |
| D9  | Expired response        | **Approved:** an expired export gets the same not-found response as every other inaccessible export.                                                                                                                                                                                  |

**Consequence of D2 and D6 (needs your approval): migration 0039 is required**, but not for
manager downloads. It is needed for two things the existing schema cannot do:

1. **A rate limit shared across instances.** There is no shared rate-limit store today: every
   limiter in the code is in process memory (`src/server/rate-limit.ts`,
   `upload-limits.ts`). PostgreSQL is the only shared infrastructure every instance already
   uses. Convex holds only anonymous progress snapshots by design, so it is not suitable.
2. **Recording "link issued" separately from authorization.** The current function
   `app.report_export_download` (0036) writes `report.export_downloaded` in the **same call**
   that authorizes. Moving storage calls out of the transaction, and not recording
   "downloaded", needs an authorize step that records only refusals and a separate step that
   re-authorizes and records the issued link.

Details in §9. No package is needed.

---

## 1. Existing architecture findings (verified in code)

Most of the download path **already exists**. It was built early in Stage 12.5 so that the
first CSV used the single audited path. Stage 12.9 therefore hardens it, adds the API
endpoint, and adds the shared limit, timeouts, audit changes and tests.

| Area               | What exists                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | File                                                                       |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Download check     | `app.report_export_download(org, id)`: SECURITY DEFINER, `search_path = pg_catalog`. Session org = argument; session user set; row in that org; **requester only** (`not_requester`); requester's **current** role (`permission_lost`); `expired` (status expired, or ready and `expires_at <= now()`); `not_ready`. Writes `report.export_downloaded` / `report.export_download_denied {reason}` in the same transaction. Key returned only when allowed. No row for another org or an unknown id (no audit). | `drizzle/0036_report_exports.sql:570`                                      |
| Table protection   | `report_exports`: forced RLS, **no** app-role privileges or policy; trusted functions only. Key `<org id>/<uuid v4>` generated by PostgreSQL; CHECK prefix = `organization_id`; UNIQUE.                                                                                                                                                                                                                                                                                                                        | 0036                                                                       |
| Service            | `downloadExport`: storage off → 503; invalid id → refused; **one transaction** containing the DB check **and** `createDownloadLink`. A link failure rolls back the audit row.                                                                                                                                                                                                                                                                                                                                  | `src/server/exports/download.ts`                                           |
| Page route         | `GET /org/{slug}/exports/{exportId}/download`: session → `evaluateOrgAccess(…, "org:view")` → uuid → in-memory limiter 30 / 10 min per user → service → 302 (`no-store`, `no-referrer`). Refusals as **raw JSON** (404/429/503).                                                                                                                                                                                                                                                                               | `src/app/org/[slug]/exports/[exportId]/download/route.ts`                  |
| API route          | **None yet.**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | —                                                                          |
| Storage interface  | `createDownloadLink({key, fileName, contentType, disposition})`: fixed 5 min (`DOWNLOAD_LINK_SECONDS`); `head`, `readRange`, `delete` (idempotent). No timeout or `AbortSignal` anywhere in the storage layer.                                                                                                                                                                                                                                                                                                 | `src/server/storage/file-storage.ts`                                       |
| Local driver       | Link = AES-256-GCM + HMAC token, served by `/api/files/local/{token}` (signature, expiry, `head`, `FILE_RESPONSE_HEADERS`). Bearer capability; no session check at serve time; storage errors there are not caught. Signing is local crypto (no I/O). `head` = `fs.stat` + metadata file. Refused in production by config.                                                                                                                                                                                     | `local.ts`, `signed-tokens.ts`, `src/app/api/files/local/[token]/route.ts` |
| S3 driver          | Link = CloudFront signed URL (RSA via `node:crypto`, **local, no network**); `head` = `headObject` **+** `getObjectTags` (two network calls). S3 calls go through an injected `S3Operations` interface; **the AWS SDK is not installed**, so with `FILE_STORAGE_DRIVER=s3` storage currently resolves to `unavailable`. CloudFront URL must be `https://` (config check).                                                                                                                                      | `s3.ts`, `cloudfront.ts`, `config.ts:81`                                   |
| Timeouts elsewhere | External HTTP: `AbortSignal.timeout(5000)` (Cognito, logout). Database pool: connect 5 s, `statement_timeout` 10 s, `idle_in_transaction_session_timeout` 15 s.                                                                                                                                                                                                                                                                                                                                                | `src/server/auth/cognito-user.ts`, `src/server/db/client.ts`               |
| Rate limiting      | `createRateLimiter`: in-memory sliding window **per process**. No shared store exists.                                                                                                                                                                                                                                                                                                                                                                                                                         | `src/server/rate-limit.ts`                                                 |
| Audit              | App insert policy: actor = session user, org = session org (member). Action format `^[a-z]+(\.[a-z_]+)+$`. Existing names: `report.export_requested/started/completed/failed/expired/deleted`, `report.export_downloaded`, `report.export_download_denied`, `certificate.downloaded`, `certificate.download_denied`. Index `(organization_id, created_at)`.                                                                                                                                                    | `0006…sql:287`, `0001_tables.sql:79`                                       |
| Clean-up           | `app.expire_report_exports` (ready → expired + audit; queued > 24 h → failed; returns `export_id, organization_id, storage_key` of expired-not-deleted). `app.confirm_export_deleted(id, key)` (only expired, same key, once). `runExportCleanup`: delete → confirm; failures retried next run; never throws. `pg-store` **drops** `organization_id`.                                                                                                                                                          | 0036 `:704`, `:753`; `worker.ts:435`; `pg-store.ts:109`                    |
| Logging            | API wrapper logs status, duration, userId, orgId and error code (no URL, no body). Redaction covers JWT-like strings, `token=` parameters and 41+ character tokens. **Not** `Signature=`, `Policy=`, `Key-Pair-Id=`, `X-Amz-Signature=`, `X-Amz-Credential=`.                                                                                                                                                                                                                                                  | `handler.ts:278`, `redact.ts`                                              |
| HTTPS              | Production: HSTS header (`next.config.ts`); CloudFront base URL must be `https://`; local driver (same-origin relative links) is refused in production.                                                                                                                                                                                                                                                                                                                                                        | `next.config.ts:21`, `config.ts`                                           |
| Tests              | DB tests for requester-only, other org, owner/admin refused, not ready, expired before clean-up, lost role, clean-up retry, CSV/PDF/ZIP download. **Missing:** route/API tests, storage failure, missing file, timeouts, shared limits, link expiry clamp.                                                                                                                                                                                                                                                     | `tests/db/*`                                                               |

## 2. Current download flow (and its problems)

```
GET /org/{slug}/exports/{id}/download
  session → evaluateOrgAccess(org:view) → uuid → in-memory limit (per user, per process)
  BEGIN
    app.report_export_download  → denied: audit + 404 | allowed: audit "downloaded" + key
    storage.createDownloadLink   (inside the transaction)
  COMMIT → 302 to a 5-minute link
```

1. "Downloaded" is recorded when only a **link** was issued (D6).
2. A storage call happens **inside** a database transaction (requirement 1). Harmless today
   (signing is local), but a `head` check over the network would hold the transaction open.
3. A missing file still gets a link (and a "downloaded" row).
4. Storage errors are not mapped (500), not audited, and have no timeout.
5. A link can outlive the export by up to 5 minutes.
6. The limit is per process; there is no organization limit.
7. Unknown and other-tenant ids leave no audit trace.
8. Refusals show raw JSON in the browser.
9. No API endpoint.
10. Clean-up does not cross-check key prefix against organization.

## 3. Proposed secure download flow

```
 Browser: GET /org/{slug}/exports/{id}/download        API: GET /api/v1/orgs/{slug}/report-exports/{id}/download
 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
 1  Authenticate      session cookie (Cognito-backed; readSession / apiRoute)          → 401
 2  Resolve org/role  evaluateOrgAccess(slug, "org:view") from the DATABASE: active
                      membership, active organization; role from memberships, never
                      from the client                                                  → 403 suspended / 404
    Validate          exportId is a uuid; nothing else is accepted from the client     → 404
    Pre-filter        in-memory per-user limiter (protects the database only; not the
                      enforcement)                                                     → 429
    Storage on?       getFileStorage() configured                                       → 503
 ── Transaction T1 (short, NO network I/O) ──────────────────────────────────────────────────────────
 3  Shared limits     app.authorize_export_download(org, id):
    + fresh authz        a. take a slot: per user 30 / 10 min AND per org 300 / 10 min
    + status/expiry         (shared table, §6) → over: audit rate_limited (once/window) → 429
                         b. authorize exactly as 0036 (requester only, current role,
                            ready, now() < expires_at) → refused: audit denied {reason}
                            (also "not_found" for unknown / other-tenant ids) → 404
                         c. allowed: return key, type, format, size, expires_at
                            (NO success audit here)
    COMMIT
 ── Outside any transaction (bounded by timeouts, §10a) ─────────────────────────────────────────────
 5  Storage check     storage.head(key, {signal: 5 s})
                         null / size ≠ recorded → audit storage_unavailable {file_missing |
                                                  file_mismatch} → 404
                         timeout / error         → audit storage_unavailable {timeout | error} → 503
 6  Signed URL        createDownloadLink({…, notAfter: expires_at})  (local crypto, no I/O)
                         expiry = min(now + 5 min, expires_at); < 1 s left → treated as expired → 404
                         throws → audit storage_unavailable {link_failed} → 503
 ── Transaction T2 (short, NO network I/O) ──────────────────────────────────────────────────────────
 7  Re-authorize      app.record_export_download_link(org, id, link_expires_at):
    + audit              same checks as 3b again (fresh), plus link_expires_at ≤ expires_at
                         and ≤ now() + 5 min (+ 5 s clock allowance) → audit link_issued
                         refused now → audit denied {reason} → return false → URL DISCARDED → 404
    COMMIT              commit fails → URL DISCARDED → 503
 8  Respond           page: 302 Location: <url> (no-store, no-referrer)
                      API:  200 { data: { url, expiresAt } } (no-store)
```

**Why this order:**

- No database transaction is open during network I/O. T1 and T2 hold no locks across the
  storage call, and each runs within the existing 10 s `statement_timeout`.
- **The URL is returned only after T2 commits.** Every issued link therefore has a committed
  `report.export_download_link_issued` row, re-authorized at the last possible moment (D6:
  fail closed).
- Refusals are committed in T1 or T2, so they are never lost to a later rollback.

**Authorization races between steps:**

| Change happens…                              | Effect                                                                                                                                                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| before T1                                    | refused at the route gate (membership / organization) or in T1                                                                                                                                                                                                           |
| between T1 and T2 (during the storage check) | **T2 re-checks** role, membership, organization status, requester, status and expiry → refused, URL discarded, `denied` audited                                                                                                                                          |
| concurrently with T2                         | T2 reads the latest committed state (READ COMMITTED). A change committed after T2's read is ordered **after** issuance, so it is the "after issuance" case below. (Locking the membership row would only move the same boundary.)                                        |
| after T2 (link already issued)               | **Unavoidable window:** the link works for ≤ 5 min and never past `expires_at`, whoever holds it (§5). Clean-up never deletes a file before `expires_at`, and the link never outlives `expires_at`, so a valid link never points at a deleted file because of retention. |

## 4. Authorization matrix (D1 = A, R2 unchanged)

Roles come from the database at T1 **and** T2 (`report_export_requester_allowed`: active
membership in an active organization with the role the export's scope needs). The session's
role is only a first gate.

| Caller ↓ / export →                                            |                            Own, ready, not expired                             | Own, expired | Own, queued/running/failed |       Another user's, same org        | Another org's / unknown id |
| -------------------------------------------------------------- | :----------------------------------------------------------------------------: | :----------: | :------------------------: | :-----------------------------------: | :------------------------: |
| Owner / admin / coordinator (role still held)                  |                                       ✓                                        | ✗ `expired`  |       ✗ `not_ready`        | ✗ `not_requester` (owners/admins too) |       ✗ `not_found`        |
| Learner (own-scope exports, evidence packs of own enrollments) |                                       ✓                                        |      ✗       |             ✗              |           ✗ `not_requester`           |       ✗ `not_found`        |
| Assessor (cannot create exports)                               |                                       –                                        |      –       |             –              |           ✗ `not_requester`           |       ✗ `not_found`        |
| Requester whose **role** no longer permits the scope           |                             ✗ `role_not_permitted`                             |      ✗       |             ✗              |                   ✗                   |             ✗              |
| Requester whose **membership** is disabled                     | ✗ at the route gate (404); if it changes after the gate: `membership_inactive` |              |                            |                                       |                            |
| Requester whose **organization** is suspended                  | ✗ at the route gate (403 "suspended"); after the gate: `organization_inactive` |              |                            |                                       |                            |
| Deleted requester (`requested_by_user_id` NULL)                |                              nobody can download                               |              |                            |                                       |                            |

Every ✗ gives the **same** response (D9): page → friendly "This download is not available."
notice; API → `404 "Export not found."`. The reason exists only in the audit row.

**D8 wording:** an export is never "revoked". The four causes are **expiry** (`expired`), **role
no longer permitted** (`role_not_permitted`), **membership or organization not active**
(`membership_inactive`, `organization_inactive`), and **file missing from storage**
(`storage_unavailable {file_missing}`, §10). The 0036 reason `permission_lost` is split into the
three explicit reasons in the new functions.

## 5. Signed URL design (D3, D7)

| Property        | Design                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mechanism       | Existing abstraction only: local = encrypted and signed token; S3 = CloudFront signed URL. No proxying of file bytes through Next.js (D3).                                                                                                                                                                                                                        |
| Lifetime (D7)   | `createDownloadLink({…, notAfter?: Date})`, **optional**: `expiresAt = min(now + DOWNLOAD_LINK_SECONDS, notAfter)`. If the result is under 1 s from now, the driver throws `LinkExpiredError`, which the service treats as `expired`. Materials and certificate callers pass nothing, so they behave exactly as today. Both drivers sign the clamped `expiresAt`. |
| HTTPS           | CloudFront base must be `https://` (existing check). Local links are same-origin and relative; the local driver is refused in production, and production sets HSTS.                                                                                                                                                                                               |
| Content         | Key never visible (encrypted / one-way object name). File name `credentialtrack-<report>-<org slug>-<date>.<ext>` (no personal data). Always `attachment`. Fixed content type per format.                                                                                                                                                                         |
| Credentials     | Signing secret / CloudFront private key only in server environment variables; AWS credentials from the task role. Never in responses, audit or logs.                                                                                                                                                                                                              |
| No logging      | The URL appears only in the `Location` header or the API JSON body; neither is logged (verified). It is never put in audit details, error messages or log fields.                                                                                                                                                                                                 |
| Scrubbing (new) | `redact.ts` gains patterns for `Signature=`, `Policy=`, `Key-Pair-Id=`, `Expires=` (CloudFront), `X-Amz-Signature=`, `X-Amz-Credential=`, `X-Amz-Security-Token=`, and the token segment of `/api/files/local/<token>`. Applied to every log line, error messages and stack traces included, so a URL inside a thrown error message is scrubbed too.              |
| Headers         | Page redirect: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`. API: `no-store`. File: `FILE_RESPONSE_HEADERS` (nosniff, no-store, sandbox, no-referrer).                                                                                                                                                                                               |

**Already-issued links cannot be revoked immediately.** A link is a bearer capability. Neither
the local token nor a CloudFront signed URL can be withdrawn individually (CloudFront can only
rotate the whole key group, which would break every link). Once issued, a link works for
whoever holds it until its expiry:

- at most 5 minutes;
- never past the export's expiry;
- even if the requester loses their role or membership in the meantime.

Limiting factors: the short life, issuance only to a freshly authorized user, the T2
re-check, no-referrer and no-store, and no logging. After expiry, the file is deleted by
clean-up.

## 6. Rate-limiting design (D2)

**Shared store: PostgreSQL** (the only infrastructure shared by every instance, already
required for every download). No new dependency.

| Limit            | Value        | Where                                                                                                                   |
| ---------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Per user         | 30 / 10 min  | **shared** (T1), plus the existing in-memory pre-filter (same numbers) to spare the database during a single-user flood |
| Per organization | 300 / 10 min | **shared** (T1)                                                                                                         |

- **Algorithm:** exact sliding window (a log of attempts). Table
  `report_download_attempts(organization_id, user_id, attempted_at)`, at most about 300 live
  rows per organization. Under a per-organization **transaction advisory lock** (the pattern of
  `app.lock_report_exports`), the function:
  1. deletes that organization's rows older than 10 minutes;
  2. counts the user's rows and the organization's rows;
  3. if either limit is reached, records nothing and returns `rate_limited`;
  4. otherwise inserts one row.

  Simultaneous requests on different instances cannot exceed either limit, because the lock
  serializes them per organization. A fixed-window counter was rejected because it allows
  twice the limit at a window boundary.

- **What counts:** every attempt that reaches T1: allowed, refused, or later failing in
  storage. Guessing ids costs budget. Refused-by-limit attempts are not recorded, so a blocked
  client recovers when the window passes.
- **Same budget everywhere:** page route and API call the same function.
- **Limiter failure → fail closed:** the limiter is part of T1. If PostgreSQL is unreachable, or
  the function errors or times out (10 s `statement_timeout`), the request gets **503
  "Downloads are temporarily unavailable. Please try again in a few minutes."** No link is
  issued and the limit is never bypassed. (The authorization lives in the same database, so a
  download is impossible in that state anyway.)
- **Audit of rejected requests:** `report.export_download_rate_limited {limit: "user" |
"organization"}`, target = the requested export id, written in T1. It is written **at most once
  per user per 10-minute window**: the function first checks for an existing such event by that
  user in that org in the last 10 minutes (index `audit_events (organization_id,
created_at)`). Every 429 is also logged at info level with `userId`, `orgId` and `limit` (no
  URL).
- **Purge:** besides the per-organization delete in step 1, the clean-up run calls
  `app.purge_report_download_attempts()`, which removes all rows older than 10 minutes in
  batches. User ids are therefore not kept for organizations that stopped downloading.
- **Known trade-off:** ten users of one organization at their personal maximum exhaust the
  organization budget. That is the purpose of the organization limit.

## 7. Audit-event design (D6)

Naming follows the existing convention `report.export_<subject>` (e.g. `report.export_completed`,
`report.export_download_denied`). Your suggested names are kept, with the `export_` prefix added
for consistency.

| Event                                            | Written in             | When                                                     | Details (only these)                                                                                                                             |
| ------------------------------------------------ | ---------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `report.export_download_link_issued`             | T2 (DB)                | a signed URL was created **and is about to be returned** | `report`, `format`, `linkExpiresAt`                                                                                                              |
| `report.export_download_denied`                  | T1 or T2 (DB)          | any authorization refusal                                | `reason`: `not_found` \| `not_requester` \| `role_not_permitted` \| `membership_inactive` \| `organization_inactive` \| `expired` \| `not_ready` |
| `report.export_download_rate_limited`            | T1 (DB)                | limit reached (once per user per window)                 | `limit`: `user` \| `organization`                                                                                                                |
| `report.export_download_storage_unavailable`     | after T1 (DB function) | storage check or signing failed after a successful T1    | `reason`: `file_missing` \| `file_mismatch` \| `timeout` \| `error` \| `link_failed`; `report`, `format`                                         |
| `report.export_expired`, `report.export_deleted` | clean-up (exist)       | retention                                                | `{}`                                                                                                                                             |

**Every row** carries `organization_id`, `actor_user_id` (the authenticated caller; NULL only for
clean-up), `target_type = 'report_export'`, `target_id` (the export id the caller asked for),
`created_at` and the outcome (action plus reason). For `not_found` the row is written in the
**caller's** organization and says only that this caller asked for an id that is not theirs.
It never names or touches another organization.

**Never stored:** signed URLs, tokens, signatures, storage keys or object names, file names,
file contents, hashes, names, emails, filter text, error messages (codes only).

**"Link issued" is not "downloaded".** The application never sees the file transfer (the
browser fetches the file from storage directly), so no "downloaded" event is recorded. Proof of
transfer would come from storage access logs (CloudFront/S3, Stage 9.8), not from this audit.
Existing rows named `report.export_downloaded` (written since 12.5) stay unchanged, because audit
rows are immutable. They are documented as meaning "link issued (before Stage 12.9)".

**Audit persistence failure — decision: fail closed.**

- The URL is returned only after `report.export_download_link_issued` is committed in T2. If T2
  fails for any reason (database down, statement timeout, insert error), the signed URL is
  discarded, never sent, and the response is 503. A signed URL that is never sent grants
  nothing.
- Refusal, limit and storage-failure events: if their insert fails, the response is still the
  same refusal or 503, and the failure is logged (codes only). No access is granted, so there
  is nothing left un-audited that could be abused.
- Why fail closed: **every link that leaves the server has an audit row**, which is the
  property an auditor needs. The cost is that a download fails while the database is
  unavailable, but then the authorization cannot run either.

The storage-failure event is written through a small trusted function (§9) rather than the
generic app insert. That function checks that the caller is the export's requester, so the
event cannot be forged against other people's exports. It accepts only the fixed reason codes.

## 8. Expired-file cleanup design

The existing retention mechanism (R5, 0036) is kept. Requirements and how they are met:

| Requirement                                 | How                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only expired exports                        | `app.expire_report_exports` returns only `status = 'expired' AND file_deleted_at IS NULL` rows, after moving due `ready` rows (`expires_at <= now()`) to `expired`. `app.confirm_export_deleted` accepts only expired rows (unchanged).                                                                                                                                                                                   |
| Key belongs to the organization's namespace | **Database:** key generated by PostgreSQL; CHECK `split_part(storage_key,'/',1) = organization_id`; UNIQUE. **New in the worker:** `pg-store.expire` keeps the returned `organization_id`, and `runExportCleanup` deletes only if `isStorageKey(key)` **and** the key's prefix equals that organization id. Otherwise: no deletion, `error` log `{exportId, code: "key_namespace_mismatch"}`, row left for investigation. |
| Only the exact file                         | `FileStorage.delete("files", key)` for exactly that key (validated pattern, no path escape, no prefix or wildcard deletion).                                                                                                                                                                                                                                                                                              |
| Idempotent                                  | Expiry is a guarded one-way transition; `delete` is idempotent; `confirm_export_deleted` records once and returns false afterwards. A crash between delete and confirm → the next run deletes again (no-op) and confirms.                                                                                                                                                                                                 |
| Retry recoverable failures                  | A failed or timed-out delete (§10a) leaves `file_deleted_at` empty and is retried on the next run. A fully failing batch stops the run (`storage-failing`).                                                                                                                                                                                                                                                               |
| Preserve records                            | Export rows and audit events are never deleted; only the file is removed. `report.export_expired` / `report.export_deleted` are written in the same transactions as the changes.                                                                                                                                                                                                                                          |
| Never other tenants' files                  | Keys come only from `report_exports` rows; per-row namespace check; materials keys are never returned by these functions.                                                                                                                                                                                                                                                                                                 |
| Downloads vs clean-up                       | Downloads refuse at `expires_at`. Links never outlive `expires_at`. Clean-up acts only after `expires_at`. So clean-up never removes a file a valid link still points to.                                                                                                                                                                                                                                                 |
| Also purges                                 | `report_download_attempts` older than 10 minutes (§6).                                                                                                                                                                                                                                                                                                                                                                    |
| Trigger                                     | Unchanged: local `after()` at most every 10 min per process; `npm run exports:worker`; Lambda schedule in 12.10.                                                                                                                                                                                                                                                                                                          |

## 9. Database changes — migration 0039 (required; needs approval)

`drizzle/0039_report_export_downloads.sql`, forward-only. Migrations 0000–0038 are untouched.
Functions are created as `credentialtrack_rls`, SECURITY DEFINER, `SET search_path =
pg_catalog`, `REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO credentialtrack_app` only.

**Table**

```sql
CREATE TABLE public.report_download_attempts (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  attempted_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX report_download_attempts_org_time_idx  ON … (organization_id, attempted_at);
CREATE INDEX report_download_attempts_user_time_idx ON … (organization_id, user_id, attempted_at);
REVOKE ALL ON public.report_download_attempts FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, DELETE ON public.report_download_attempts TO credentialtrack_rls;
ALTER TABLE … ENABLE ROW LEVEL SECURITY; ALTER TABLE … FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_helper_all ON … TO credentialtrack_rls USING (true) WITH CHECK (true);
```

(Defined in `schema.ts` as well, so drizzle-kit stays in sync; the custom SQL part holds the
security statements, as in 0036.)

**Functions**

| Function                                                                                                                                                                                                                | Purpose                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.report_export_download_reason(p_org_id, p_user_id, r report_exports) RETURNS text` (internal, not granted)                                                                                                         | The **single** authorization rule (same as 0036, with the three explicit reasons instead of `permission_lost`). NULL = allowed. Used by both functions below, so T1 and T2 can never disagree.                                                                                                                |
| `app.authorize_export_download(p_org_id uuid, p_export_id uuid) RETURNS TABLE (outcome text, reason text, storage_key text, report_type, format, size_bytes integer, completed_at timestamptz, expires_at timestamptz)` | T1. Session org = argument and session user set (else nothing). Advisory lock → limits (§6) → `rate_limited` (+ audit once per window). Row in the session org (`FOR SHARE`, released at commit) → reason → `denied` + audit (`not_found` when no row). Otherwise `allowed` + key etc., **no** success audit. |
| `app.record_export_download_link(p_org_id uuid, p_export_id uuid, p_link_expires_at timestamptz) RETURNS boolean`                                                                                                       | T2. Re-reads the row and re-applies the same reason function. Requires `p_link_expires_at <= expires_at` and `<= now() + interval '305 seconds'` (5 min + 5 s clock allowance). `true` + `report.export_download_link_issued`; otherwise `false` + `report.export_download_denied {reason}`.                  |
| `app.record_export_download_unavailable(p_org_id uuid, p_export_id uuid, p_reason text) RETURNS void`                                                                                                                   | Storage-failure event. Only for the session user's **own** export in the session org. `p_reason` must be one of the five codes (22023 otherwise). Never returns data.                                                                                                                                         |
| `app.purge_report_download_attempts(p_batch_size integer) RETURNS integer`                                                                                                                                              | Clean-up: delete attempts older than 10 minutes, at most `p_batch_size` (1..10000).                                                                                                                                                                                                                           |

**Existing function:** `REVOKE EXECUTE ON FUNCTION app.report_export_download(uuid, uuid) FROM
credentialtrack_app`. That leaves exactly one download path, and no remaining code can write
"downloaded". The function itself stays (forward-only; no edit to 0036). Existing tests that
call it are moved to the new functions (proposed decision Q1 in §16).

**Reused unchanged:** `my_report_exports`, `org_report_exports`, `expire_report_exports`,
`confirm_export_deleted`, `report_export_requester_allowed`, the guard trigger, retention, limits.

**Tests for 0039:**

- **Parity:** the new reason function gives the same allow/deny as 0036 on every fixture
  combination.
- **Privileges:** no app-role privilege on the table; only the four functions are executable.
- **Concurrency:** simultaneous T1 calls on separate connections never exceed either limit.

## 10. Storage failure handling

### 10a. Timeouts (required in 12.9)

What exists: no timeout or abort anywhere in the storage layer. The S3 calls are behind
`S3Operations` (AWS SDK not installed yet). Project convention for external calls:
`AbortSignal.timeout(5000)` (Cognito, logout). AWS SDK for JavaScript v3 accepts a per-call
`abortSignal` and HTTP handler `connectionTimeout` / `requestTimeout` settings. The adapter
that implements `S3Operations` (Stage 12.10, when the SDK is installed) must forward the signal.

| Operation                 | Design                                                                                                                                                                                                                                                                                                                                                                                               | Bound                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| File existence (`head`)   | `head(area, key, options?: { signal?: AbortSignal; tags?: boolean })`, **optional** (existing callers unchanged). The download passes `AbortSignal.timeout(STORAGE_CHECK_TIMEOUT_MS)` and `tags: false` (S3: one `headObject` call instead of two). S3 driver forwards `signal` to `S3Operations.headObject({…, signal})` (new optional field). The local driver races `fs.stat` against the signal. | **5 000 ms** total (project convention) |
| Signed URL generation     | Pure local cryptography in both drivers (HMAC/AES; RSA-SHA1 via `node:crypto`), no I/O, so a network timeout does not apply. Errors (bad key) are caught → `link_failed`.                                                                                                                                                                                                                            | synchronous, microseconds               |
| Storage delete (clean-up) | Same optional `signal` on `delete`; clean-up passes 5 s per file; a timeout counts as a failed delete (retried next run).                                                                                                                                                                                                                                                                            | 5 000 ms per file                       |
| Database steps T1 / T2    | Existing pool settings: connect 5 s, `statement_timeout` 10 s, idle-in-transaction 15 s.                                                                                                                                                                                                                                                                                                             | existing                                |
| Worst case per request    | ≈ T1 + 5 s + T2: bounded; no open transaction during the 5 s                                                                                                                                                                                                                                                                                                                                         |                                         |

A timeout or error is reported as `ExportStorageUnavailable` with code `timeout` or `error`
(the message is never shown). The service maps it to 503 and to the audit reason.

### 10b. Failure scenarios

| Scenario                                           | Response (page notice / API)                                       | Audit                                                                         | Log (codes only)                     |
| -------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------ |
| Storage not configured                             | "Downloads are temporarily unavailable." / 503                     | – (no export checked)                                                         | existing config warning              |
| Storage unreachable, error or timeout              | same / 503                                                         | `storage_unavailable {error \| timeout}`                                      | `warn {exportId, code}`              |
| File missing                                       | "This download is not available." / 404                            | `storage_unavailable {file_missing}`                                          | `warn {exportId}`                    |
| File size differs from the record                  | as missing (never serve a different file)                          | `storage_unavailable {file_mismatch}`                                         | `error {exportId}`                   |
| Signed URL generation fails                        | "temporarily unavailable" / 503                                    | `storage_unavailable {link_failed}`                                           | `error {exportId, code}`             |
| Export expired                                     | "not available" / 404 (D9)                                         | `denied {expired}`                                                            | –                                    |
| Not ready / failed                                 | 404                                                                | `denied {not_ready}`                                                          | –                                    |
| Role no longer permits / membership / org inactive | 404 (403 at the gate for a suspended organization, as every route) | `denied {role_not_permitted \| membership_inactive \| organization_inactive}` | –                                    |
| Database authorization unavailable                 | 503                                                                | none possible                                                                 | `error`                              |
| Audit for the issued link cannot be saved (T2)     | 503; URL discarded                                                 | none (that is the failure)                                                    | `error {exportId}`                   |
| Rate limit                                         | "Too many downloads. Please wait a few minutes." / 429             | `rate_limited` once per window                                                | `info {limit}`                       |
| Rate limiter unavailable                           | 503 (no bypass)                                                    | none possible                                                                 | `error`                              |
| Cross-tenant / guessed id                          | 404, identical body                                                | `denied {not_found}` in the caller's org                                      | –                                    |
| Manager downloading someone else's export          | 404                                                                | `denied {not_requester}`                                                      | –                                    |
| Clean-up delete fails or times out                 | – (background)                                                     | none until deleted                                                            | `warn {exportId}` → retried next run |
| Local file route storage error                     | 503 JSON "temporarily unavailable" (new catch; no stack or path)   | –                                                                             | `warn`                               |

**Never revealed:** another tenant's export existing. Unknown and other-tenant ids take the same
path (T1 → `not_found`) and give the same response as any other refusal. Storage and file
problems are only reachable **after** T1 allowed the caller for their own export.

## 11. API changes (D4)

| Method + path                                                        | Auth                                                                                  | Responses                                                                                                                                                             |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **New** `GET /api/v1/orgs/{slug}/report-exports/{exportId}/download` | `apiRoute({ org: { permission: "org:view", required: true } })`; the database decides | `200 { data: { url, expiresAt } }`; `404 "Export not found."` (every inaccessible case, D9); `401`; `403` suspended; `429`; `503` (storage, database, limiter, audit) |

- Same service, limits, audit and timeouts as the page route. Strict Zod `{slug, exportId}`; no
  query or body.
- Error bodies are the wrapper's friendly messages only. Internal errors carry only a request
  id.
- **Not changed:** export creation and listing (server actions and pages from 12.5–12.8). No
  list or creation endpoints are added (D4).

## 12. UI changes (D5)

- **Page route refusals → friendly notices.** Instead of JSON, the route redirects (303) to the
  user's own list. The target is chosen server-side from the session role: `reports:view` →
  `/org/{slug}/reports/exports`, learners → `/org/{slug}/my-report#evidence-packs`. It adds
  `?download=unavailable|busy|limited`, and the existing notice component shows:
  - `unavailable`: "This download is not available. It may have expired - you can request a new export."
  - `busy`: "Downloads are temporarily unavailable. Please try again in a few minutes."
  - `limited`: "Too many downloads. Please wait a few minutes and try again."

  The parameter is a fixed enum and is never echoed raw. A signed-out user is sent to sign-in
  (existing proxy behaviour).

- Lists: unchanged (Download link only when `downloadable`; "Expired - request a new export.").
  The owner/admin organization list stays metadata only (D1).
- No raw database, storage or exception text anywhere (D5).

## 13. Security threat analysis

| Threat                                                      | Control                                                                                                                                  | Residual risk                    |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Forged org / user / role                                    | Only `{slug, exportId}` accepted. Org, user and role from session plus database; DB compares argument org with session org at T1 and T2. | none known                       |
| Guessed or enumerated ids                                   | v4 UUIDs; uniform 404; shared per-user and per-org limits; `not_found` audited                                                           | none known                       |
| Cross-tenant download                                       | DB filters by session org; no row → 404; key prefix CHECK                                                                                | none known                       |
| Insider downloads another user's export (incl. owner/admin) | R2 `not_requester` at T1 and T2                                                                                                          | none (D1 = A)                    |
| Permission removed during the request                       | T2 re-authorizes after the storage step; URL discarded if refused                                                                        | ≤ 5 min after issuance (§5)      |
| Link outlives export                                        | `notAfter` clamp + T2 check `link_expires_at <= expires_at`                                                                              | none                             |
| Link leakage                                                | never logged (and scrubbed), no-referrer, no-store, HTTPS, short life, no personal data in it                                            | holder of a leaked link, ≤ 5 min |
| Unaudited link                                              | URL returned only after T2 commit (fail closed)                                                                                          | none                             |
| Rate-limit bypass via many instances                        | shared PostgreSQL limit under an advisory lock                                                                                           | none known                       |
| Rate-limit bypass when limiter fails                        | fail closed (503)                                                                                                                        | availability only                |
| Slow storage holding database resources                     | no transaction open during storage I/O; 5 s abort                                                                                        | none known                       |
| Clean-up deletes the wrong file                             | expired only; exact key; DB CHECK + worker namespace check; idempotent                                                                   | none known                       |
| Audit flooding                                              | limits bound refusals; rate-limited audited once per window                                                                              | none known                       |
| Clean-up functions callable without a session               | (existing, accepted: dedicated worker role deferred, completion-report D5) they only expire due rows and record matching deletions       | unchanged accepted risk          |
| Content sniffing / script execution                         | attachment, nosniff, sandbox CSP, fixed types, CSV formula protection                                                                    | none known                       |

## 14. Test plan

Fixtures `t129-*` in two organizations (owner, admin, coordinator, assessor, learners A and
B), `credentialtrack_test` only, local storage in a temporary folder, plus stub storages
(missing, wrong size, throwing, hanging past the timeout, throwing on signing).

**Database (`tests/db/report-download.test.ts`):**

1. Migration 0039: table, indexes, forced RLS, no app privileges, function privileges, `search_path`.
2. Reason parity with 0036 on all role / status / expiry / org combinations; old function no longer executable by the app role.
3. T1 allowed returns the key with **no** success audit; T2 writes `link_issued` with exactly `{report, format, linkExpiresAt}`.
4. Requester downloads CSV, PDF and evidence-pack ZIP: bytes equal the stored file; headers; safe names.
5. Same org, other user (every role, owners and admins included): 404, `denied {not_requester}`.
6. Other org's id with the caller's slug: 404, `not_found` in the caller's org, nothing in the other org; non-member slug: 404 at the gate.
7. Forged ids (random, malformed, other tenant's): identical 404 bodies.
8. Expired (before and after clean-up): 404, `denied {expired}`; not ready / failed: `not_ready`.
9. D8 causes: role changed → `role_not_permitted`; membership disabled between T1 and T2 → `membership_inactive` and URL discarded; organization suspended between T1 and T2 → `organization_inactive`.
10. Learner A cannot download learner B's exports or staff exports.
11. Clamp: export expiring in 60 s → `expiresAt == expires_at`; < 1 s → refused as expired; T2 refuses `link_expires_at > expires_at` or > now + 305 s.
12. Link expiry: injected clock; local token accepted before, refused after; tampered token refused.
13. Storage: missing → 404 + `file_missing`; wrong size → `file_mismatch`; throwing → 503 + `error`; hanging → 503 after ≈ 5 s + `timeout` (fake timers / short injected timeout); signing throws → 503 + `link_failed`. In **every** failure, no `link_issued` row exists.
14. Audit persistence: T2 forced to fail (injected store error) → 503, no URL in the response.
15. No transaction open during storage: a stub storage that inspects the pool / asserts no active transaction in its callback.
16. Shared limits: per-user 31st attempt → 429; per-org 301st across several users → 429; **two separate connections** racing at the boundary never exceed the limit; window slide (attempts aged in `replica()`) → allowed again; `rate_limited` audit once per window.
17. Limiter failure: function forced to error (revoked privilege in a test transaction or stubbed DB) → 503, no link.
18. Clean-up: only expired; exact key; namespace mismatch refused (stub store returning a foreign prefix); idempotent (run twice: one `expired`, one `deleted` each); delete timeout retried; materials and other tenants' files untouched; attempts purge.
19. Audit content scan: no URL, token, `Signature`, key, file name, email or hash in any new row.

**Routes / API (`tests/api/report-download-routes.test.ts`):**

20. Page: 302 with `no-store` / `no-referrer`; signed out → sign-in; suspended 403; each refusal → 303 to the correct list with the right fixed notice (staff vs learner).
21. API: 200 `{data:{url,expiresAt}}`; identical 404 bodies; 429; 503; unknown query 400; `no-store`.
22. Page and API share one budget.

**Storage unit tests:** `notAfter` clamp in both drivers (existing callers unaffected); `head`
`signal`/`tags` options; local route catches storage errors.

**Log tests (`tests/log/redact.test.ts`):** CloudFront and S3 signature parameters, the local
token path and a URL inside an error message are all scrubbed. Logs captured during a full
download contain no URL.

**Regression:** existing download, export, certificate and materials tests (tests of the old
function moved to the new functions, Q1). **Gates:** typecheck → new tests → regression →
full suite sequential (parallel ×3 if memory allows) → ESLint → Prettier → `drizzle-kit
generate/check` → `db:check:migrations` → normal production build.

## 15. Implementation stages

| Step   | Content                                                                                                              | Migration |
| ------ | -------------------------------------------------------------------------------------------------------------------- | --------- |
| 12.9.1 | Migration 0039 (table, functions, revoke) + `schema.ts` + DB tests 1–3, 16, 17                                       | **0039**  |
| 12.9.2 | Storage: `notAfter`, `head`/`delete` `signal` and `tags`, `S3Operations` optional `signal`, local route catch, tests | no        |
| 12.9.3 | Service: T1 → storage → T2 flow, timeouts, error mapping, audit of storage failures                                  | no        |
| 12.9.4 | Page route friendly redirects + notices; API route                                                                   | no        |
| 12.9.5 | Clean-up: namespace check, delete timeout, attempts purge                                                            | no        |
| 12.9.6 | Log redaction additions                                                                                              | no        |
| 12.9.7 | Remaining tests, quality gates, implementation report, manual checklist                                              | –         |

No packages and no AWS changes. The real S3 adapter (SDK, forwarding the signal, HTTP handler
timeouts) is built when the SDK is installed (12.10). The interface and the abort contract are
defined and tested in 12.9.

## 16. Open questions and deviations

**Questions for your approval:**

| #   | Question                                                                                                                                                                                                      | Recommendation |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Q1  | Migration **0039** as in §9: a shared limit table, new authorize/record functions, and revoking the app role's EXECUTE on the 0036 `report_export_download` (existing tests of it move to the new functions). | Approve        |
| Q2  | Audit names with the `export_` prefix (§7), to match the existing `report.export_*` convention.                                                                                                               | Approve        |
| Q3  | Split the 0036 reason `permission_lost` into `role_not_permitted` / `membership_inactive` / `organization_inactive` (D8).                                                                                     | Approve        |
| Q4  | Storage timeout 5 s (project convention for external calls), `tags: false` for the download check.                                                                                                            | Approve        |
| Q5  | Keep the in-memory per-user limiter as a pre-filter in front of the shared limits (protects the database; enforcement is in PostgreSQL).                                                                      | Approve        |
| Q6  | Certificate downloads (`certificate.downloaded`, same "link issued" semantics, Stage 11) are **not** changed in 12.9 (outside D4 scope); noted as a follow-up.                                                | Approve        |

**Deviations from the approved Stage 12 design:**

- **Migration 0039:** new table and functions (Stage 12 design §19 assumed the 0036 function
  alone).
- **Audit names:** design §14's `report.export_downloaded` is replaced by `…_link_issued`, and
  three new events are added.
- **Shared per-user and per-organization limits in PostgreSQL:** design §10 and §23 said
  limits are per process.
- **Optional `notAfter`, `signal` and `tags` on the shared storage interface.**
- **Page route redirects with notices:** design §17 described a plain handler.

Nothing in this document has been implemented.
