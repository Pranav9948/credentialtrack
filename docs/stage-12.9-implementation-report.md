# Stage 12.9 — Secure Report Downloads: Implementation Report

Design: `docs/stage-12.9-design.md` (revision 2, decisions D1–D9 and Q1–Q6 approved 2026-12-07).
Status: **implemented, automated verification done, awaiting review.** Nothing committed, pushed or
deployed. No AWS or production-database changes. Migration 0039 was applied **only** to the
isolated test database `credentialtrack_test`.

---

## 1. Summary

Report exports (CSV, PDF and evidence-pack ZIP) are downloaded through one server function used by
both the page link and a new API endpoint. Every request:

1. passes a quick in-memory pre-filter (an optimization only);
2. runs **T1** in PostgreSQL: the shared rate limit (30 per user, 300 per organization, per 10
   minutes, for every app instance) and a **fresh** authorization (requester only);
3. checks the file in storage (exists, right size) with a **5-second timeout**, outside any
   database transaction;
4. signs a short link that ends at the **earlier** of 5 minutes or the export's expiry;
5. runs **T2** in PostgreSQL: authorizes **again** and records
   `report.export_download_link_issued`;
6. returns the link **only after T2 has committed** (fail closed).

The browser downloads the file straight from storage. Next.js never streams the file (D3).

## 2. Decisions as implemented

| Decision                 | How it is implemented                                                                                                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1 requester only        | `app.report_export_download_reason` refuses anyone except `requested_by_user_id` (reason `not_requester`). Owners and admins get the same not-found answer as everyone else.                                       |
| D2 + user limit          | `report_download_attempts` + `app.authorize_export_download`: exact 10-minute sliding window, per-organization transaction advisory lock, 30 per user, 300 per organization. Shared by the page route and the API. |
| D3 signed URLs, no proxy | `FileStorage.createDownloadLink` (S3 presigned URL / local signed token); 302 or `{url, expiresAt}`. No file bytes pass through Next.js (local dev route unchanged in purpose).                                    |
| D4 scope                 | Report export downloads only. Certificate downloads deliberately unchanged (§11).                                                                                                                                  |
| D5 friendly errors       | Page: 303 back to the exports list or "My report" with `?download=unavailable / busy / limited` and an amber banner. API: 404 / 429 / 503 with fixed plain messages.                                               |
| D6 audit events          | `report.export_download_link_issued`, `..._denied`, `..._rate_limited`, `..._storage_unavailable` (§5). No "downloaded" event.                                                                                     |
| D7 link expiry           | `downloadLinkExpiry(now, notAfter)` = min(now + 300 s, export expiry), whole seconds; under 1 s left → refused. T2 also rejects links longer than the export or than 305 s.                                        |
| D8 no revoked state      | Reasons kept apart internally: `not_requester`, `organization_inactive`, `membership_inactive`, `role_not_permitted`, `expired`, `not_ready`, `not_found`.                                                         |
| D9 same answer           | Every inaccessible export → the same not-found (page: `unavailable` notice; API: 404 "Export not found.").                                                                                                         |
| Storage timeout          | 5 s (`STORAGE_CHECK_TIMEOUT_MS`) on the storage check; 5 s on each clean-up delete; 5 s `lock_timeout` on the limiter.                                                                                             |
| In-memory limiter        | Kept as a pre-filter (60 per 10 min per process); PostgreSQL is authoritative (§10.3, deviation 1).                                                                                                                |
| Old function             | `app.report_export_download` (0036) is no longer callable by the app role (no callers remain in `src/`). The function itself is unchanged.                                                                         |

## 3. Download flow in detail (`src/server/exports/download.ts`)

- No storage configured → 503. Malformed id → not found (no database call).
- **T1** (`SET LOCAL lock_timeout = '5000ms'`, then `app.authorize_export_download`). A limiter that
  does not answer in time (`55P03` / `57014`) → 503 "Downloads are temporarily unavailable". Other
  database failures → the existing export error mapping (unreachable database → 503).
- `rate_limited` → logged at info (`userId`, `orgId`, `limit`; no URL) → 429 / `limited` notice.
- `denied` → not found.
- `allowed` → key and format checked again in the app; then `head("files", key, {tags: false,
signal: AbortSignal.timeout(5000)})`:
  - no file → `file_missing` → not found;
  - size differs from the recorded size → `file_mismatch` → not found;
  - timeout → `timeout` → 503; any other error → `error` → 503.
- `createDownloadLink({..., notAfter: expires_at})`: under one second left → not found; other
  failure → `link_failed` → 503.
- A storage problem is recorded through `app.record_export_download_unavailable` in its own short
  transaction; if that recording fails, it is logged (codes only) and the answer is unchanged.
- **T2** `app.record_export_download_link(org, id, linkExpiresAt)`:
  - true → the link is returned;
  - false (access changed during the storage check, or the link is too long) → link discarded,
    not found;
  - error → link discarded; unreachable database → 503, anything else → 500.
- **No database transaction is open during any storage call** (tested: another session can take
  the limiter lock while the storage check is running).

## 4. Migration 0039 (`drizzle/0039_report_export_downloads.sql`)

Forward-only. Migrations 0000–0038 were not modified (file times confirm the last change to 0038
was during Stage 12.8; the append-only check passed).

**Table `report_download_attempts`**: `id uuid` (default `gen_random_uuid()`), `organization_id`
→ organizations (cascade), `user_id` → users (cascade), `attempted_at` (default now). Indexes:
(organization, attempted_at), (organization, user, attempted_at), (user_id) for the foreign key,
(attempted_at) for the purge. Forced RLS. **No privileges for the app role**; only
`credentialtrack_rls` (the owner of the trusted functions) may read, insert and delete.

**Functions** (all `SECURITY DEFINER`, `search_path = pg_catalog`, owned by `credentialtrack_rls`,
`EXECUTE` revoked from PUBLIC):

| Function                                                    | App role may call | Purpose                                                                                                 |
| ----------------------------------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------- |
| `app.report_export_download_reason(org, user, export_row)`  | no (internal)     | The one rule for T1 and T2; NULL = allowed                                                              |
| `app.authorize_export_download(org, export_id)`             | yes               | T1: limit + authorization; records refusals and limits only                                             |
| `app.record_export_download_link(org, export_id, link_exp)` | yes               | T2: re-authorizes, checks the link length, records `link_issued`                                        |
| `app.record_export_download_unavailable(org, export_id, r)` | yes               | Storage-failure event; only five fixed reasons; only for the caller's **own** export (cannot be forged) |
| `app.purge_report_download_attempts(batch 1..10000)`        | yes               | Clean-up: removes attempts older than 10 minutes                                                        |

T1, T2 and the storage-failure function return nothing (or false) when the session has no user or
when the organization argument is not the session's organization.

`REVOKE EXECUTE ON FUNCTION app.report_export_download(uuid, uuid) FROM credentialtrack_app` — done
after all callers were moved to T1/T2.

**Fix made during verification:** the first version declared the export row variable in T1 and T2
as a generic `record`, which PostgreSQL cannot pass to the reason function ("cannot cast type
record to public.report_exports"). It was changed to `public.report_exports`. Because 0039 had
already been applied to the test database, it was undone **in `credentialtrack_test` only** (the
script refused any other database): the five functions and the table were dropped, the old
function's grant was restored, the 0039 row was removed from `drizzle.__migrations`, and
`npm run db:migrate:test` applied the corrected file. 0039 has never been applied anywhere else.

## 5. Audit events

| Event                                        | Written by                         | Details (only these)                                                                              |
| -------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `report.export_download_link_issued`         | T2                                 | `report`, `format`, `linkExpiresAt` (UTC, whole seconds)                                          |
| `report.export_download_denied`              | T1 or T2                           | `reason` (one of the seven codes in §2 D8)                                                        |
| `report.export_download_rate_limited`        | T1, at most once per user per 10 m | `limit`: `user` \| `organization`                                                                 |
| `report.export_download_storage_unavailable` | after T1, own export only          | `reason` (`file_missing`, `file_mismatch`, `timeout`, `error`, `link_failed`), `report`, `format` |

Every row has the caller's organization, the caller as actor, `target_type = 'report_export'` and
the requested id. A `not_found` row is written in the **caller's** organization and never touches
another tenant. Never stored: URLs, tokens, signatures, storage keys, file names, contents, names,
emails, error messages (a test scans every audit row for these).

**Fail closed:** no link leaves the server without its committed `link_issued` row. If a
refusal, limit or storage event cannot be written, the answer is still a refusal (no access is
granted) and the failure is logged.

Older rows named `report.export_downloaded` (Stages 12.5–12.8) are left unchanged; they meant
"link issued".

## 6. Storage changes

- `FileStorage.head(area, key, {tags?, signal?})` and `delete(area, key, {signal?})`; both drivers
  honour the abort signal (`abortable()` race; S3 also passes `abortSignal` to the SDK request).
  `tags: false` skips the S3 tag request.
- `createDownloadLink({..., notAfter?})`. Without `notAfter` the old behaviour is unchanged
  (certificates and materials still use it).
- `LinkExpiredError` when less than one second would remain.
- Local file route (`/api/files/local/[token]`): a storage read failure now returns a plain 503
  message instead of a stack trace / 500.
- Log redaction: S3/CloudFront signature parameters (`X-Amz-Signature`, `X-Amz-Credential`,
  `X-Amz-Security-Token`, `Signature`, `Policy`, `Key-Pair-Id`, `Expires`) and local download
  tokens are removed from logged text.

## 7. Clean-up safety (`src/lib/report-exports/worker.ts`, `pg-store.ts`)

- `expire` now returns each file's `organizationId`; a key that does not start with
  `<organizationId>/` is **not deleted**: error log `{exportId, code: "key_namespace_mismatch"}`,
  counted as a failure, row left for investigation.
- Each delete has a 5-second timeout; a timed-out delete is retried on the next run (tested).
- After each run: `app.purge_report_download_attempts(10000)` (logged as "Export download attempts
  purged"; a failure is logged and does not stop the run).
- Only exact keys are deleted; export rows and audit events are never removed.

## 8. UI and API

- Page route `GET /org/{slug}/exports/{exportId}/download`: 302 to the link (`Cache-Control:
no-store`, `Referrer-Policy: no-referrer`) or 303 back to `/org/{slug}/reports/exports` (staff) or
  `/org/{slug}/my-report#evidence-packs` (learners) with a fixed notice code. Only the three known
  codes are ever shown (`parseDownloadNotice`).
- API `GET /api/v1/orgs/{slug}/report-exports/{exportId}/download` → `{url, expiresAt}`; 404 "Export
  not found." for every inaccessible export; 429 at the limit; 503 when storage or the limiter is
  unavailable. No query parameters accepted.

Notices:

- `unavailable` — "This download is not available. It may have expired - you can request a new
  export."
- `busy` — "Downloads are temporarily unavailable. Please try again in a few minutes."
- `limited` — "Too many downloads. Please wait a few minutes and try again."

## 9. Files changed in Stage 12.9

New:

- `drizzle/0039_report_export_downloads.sql`, `drizzle/meta/0039_snapshot.json`
- `src/lib/report-exports/download-notices.ts`
- `src/app/api/v1/orgs/[slug]/report-exports/[exportId]/download/route.ts`
- `tests/db/report-download.test.ts` (28 tests), `tests/storage/download-links.test.ts`
- this report

Changed:

- `drizzle/meta/_journal.json`, `src/server/db/schema.ts`
- `src/server/storage/file-storage.ts`, `local.ts`, `s3.ts`
- `src/server/exports/download.ts` (rewritten), `src/server/exports/storage.ts`
- `src/lib/report-exports/worker.ts`, `src/lib/report-exports/pg-store.ts`
- `src/app/org/[slug]/exports/[exportId]/download/route.ts` (rewritten)
- `src/app/api/files/local/[token]/route.ts`
- `src/app/org/[slug]/_training/export-views.tsx`, `src/app/org/[slug]/reports/exports/page.tsx`,
  `src/app/org/[slug]/my-report/page.tsx`
- `src/server/log/redact.ts`
- Tests updated for the new behaviour: `tests/db/report-exports.test.ts`, `report-csv.test.ts`,
  `report-pdf.test.ts`, `evidence-pack.test.ts`, `schema-integrity.test.ts`,
  `tests/lambda/report-export-worker.test.ts`, `tests/scripts/export-worker-options.test.ts`

Stage 12.1–12.8 work was preserved; no Git reset, stash, clean or discard; no packages installed.

## 10. Requirements and deviations

### 10.1 Original Stage 12.9 brief: requirement status

| Brief requirement                        | Status                                         | Evidence                                                                                                                                   |
| ---------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Integrate existing storage abstraction   | Implemented and tested                         | `FileStorage` (S3 and local drivers) extended, not replaced (§6); `tests/storage/download-links.test.ts`                                   |
| Short-lived signed download URLs         | Implemented and tested                         | 5 minutes, capped at export expiry (D7, §3); local and S3 cap tests; CSV/PDF/ZIP download tests                                            |
| Authorize export owner downloads         | Implemented and tested                         | Requester downloads CSV, PDF and the learner's own evidence pack (§12)                                                                     |
| Authorize permitted manager downloads    | **Not implemented - superseded by D1** (§10.2) | Tests confirm owners, admins, coordinators, assessors and other learners are refused                                                       |
| Database authorization on every download | Implemented and tested                         | T1 before the storage check and T2 before the link is returned (§3); changes during the storage check refuse the link                      |
| Audit download events                    | Implemented and tested                         | Four approved events, fail closed (§5); audit privacy scan                                                                                 |
| Download rate limiting                   | Implemented and tested                         | Shared PostgreSQL limits 30/user and 300/organization per 10 minutes; race and limiter-lock tests                                          |
| Reject expired exports                   | Implemented and tested                         | `expired` refused even before clean-up; links never outlive the export                                                                     |
| Expired-file cleanup                     | Implemented and tested                         | Exact key, organization namespace check, 5 s delete timeout and retry, attempt purge (§7)                                                  |
| Handle unavailable file storage          | Implemented and tested                         | 5 s timeout; missing/mismatch/error/timeout/signing failure → friendly answer and audit; storage not configured → 503                      |
| Test unauthorized downloads              | Tested                                         | Every non-requester role, inactive membership/organization, removed role                                                                   |
| Test expired download links              | Tested                                         | Expired exports refused; a link past its end time is rejected (`tests/storage/download-links.test.ts`); under-1-second links refused       |
| Test cross-tenant download restrictions  | Tested                                         | Another tenant's export, guessed and forged ids, mismatched session organization → the same not-found; nothing written in the other tenant |

All "tested" statements refer to the passing runs in §13 (28/28 in `report-download.test.ts`,
full suite 2755/2755).

### 10.2 Deviation from the original Stage 12 brief: no manager downloads (approved D1)

The original Stage 12 brief listed "Authorize permitted manager downloads". This item is
**explicitly superseded by approved decision D1 (Option A: requester-only downloads)**, confirmed
again by the user on 2026-12-07. No manager download permission was added. The final rules are:

1. The original requester can download their own export, if it is ready and unexpired.
2. Organization owners cannot download another person's export.
3. Organization admins cannot download another person's export.
4. Coordinators cannot download another person's export.
5. Other learners cannot download another person's export.
6. Cross-tenant downloads are always denied.
7. Managers who need a report must request their own export.

Every refusal returns the same not-found answer (D9) and is audited internally as
`report.export_download_denied` with reason `not_requester` (or `not_found` for another
tenant). These rules are enforced in `app.report_export_download_reason` (migration 0039) and
covered by `tests/db/report-download.test.ts`.

### 10.3 Deviations from the Stage 12.9 design

1. **Pre-filter limit is 60, not 30.** With the same number as the database limit, the in-memory
   filter would refuse first and the database would never record `rate_limited`. At 60 it only
   protects against floods; the database limit (30 / 300) is always the one users hit.
2. **Limiter timeout uses `lock_timeout = 5 s`** (design: 10 s statement timeout). A waiting
   limiter now becomes a 503 after 5 s, matching the storage timeout. The general statement
   timeout still applies.
3. **T2 errors other than "database unreachable" return 500, not 503.** The link is discarded in
   both cases, so the security property (no un-audited link) is the same.
4. Migration 0039 was corrected and re-applied in the test database once (§4).

Note: `my_report` is a valid export type in the database, but no file is produced for it yet
(only CSV/PDF reports and evidence packs). If a `my_report` row ever became ready, the download
would refuse it as an unsupported format (500, no link). The learner's own downloads are tested
with an evidence pack.

## 11. Follow-up technical debt (deferred, approved)

**Certificate downloads** (`src/server/training/certificate-documents.ts`) were deliberately not
changed (D4). Compared with report downloads they still:

- record `certificate.downloaded` when a link is only **issued** (the transfer is never seen);
- run storage calls (document generation, `head`, signing) **inside an open database transaction**;
- have **no storage timeout**;
- use only the per-process in-memory `certificateDownloadLimiter` (no shared PostgreSQL limit,
  no rate-limit audit);
- use a fixed 5-minute link (no cap; certificates have no expiry, so this is less important).

Recommended: apply the 12.9 pattern (T1 / storage outside a transaction with timeout / T2
`link_issued`) in a later stage with its own migration and approval.

Other remaining items:

- `report.export_downloaded` rows written before 0039 keep their old name (audit rows are
  immutable).
- `report_download_attempts` rows live at most ~10 minutes plus the clean-up interval.

## 12. Tests added

`tests/db/report-download.test.ts` (real test database, fixtures `t129-*`, export lock held):

- 0039 security: app role cannot read the table or call the internal reason function or the old
  function; function ownership and privileges.
- Requester downloads (CSV, PDF, and the learner's own evidence pack ZIP): link content type,
  5-minute expiry, exactly one `link_issued`, no `export_downloaded`; staff and another learner
  cannot download the learner's pack.
- Refusals and tenant isolation: owner / admin / other coordinators / assessor / learners →
  not found + `not_requester`; another tenant, random and malformed ids → the same answer;
  nothing written in the other tenant; mismatched session/argument organization → no rows.
- D8 reasons: role, membership and organization removal told apart; expired and not ready.
- Changes during the storage check: membership disabled or organization suspended → T2 refuses,
  link discarded.
- Link cap: export expiring in 60 s → link ends with it; under 1 s → refused; T2 refuses too-long
  or invalid expiries.
- No transaction open during the storage call.
- Storage failures: missing, wrong size, error, timeout, signing failure → right answers and
  events; storage-failure event only for one's own export.
- Rate limits: 30 per user, 300 per organization, simultaneous requests cannot exceed them,
  rate-limit audit once per window, limiter lock held → 503.
- Page and API routes: 302 headers, 303 notices, the same 404 for every inaccessible export,
  429 and 503, one shared budget.
- Clean-up: deletes exactly the expired file; keeps rows, audit and other files; idempotent;
  namespace mismatch not deleted; timed-out delete retried; attempts purged.
- Audit privacy scan.

`tests/storage/download-links.test.ts`: expiry calculation, abort handling, local and S3 link
caps, S3 signal forwarding and hanging-request timeout, log redaction, notice parsing.

## 13. Verification results

All results below were actually observed on 2026-12-07. Only the isolated test database
`credentialtrack_test` (localhost:5433) was used.

| Check                                                                                                    | Result                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Focused unit tests (storage, S3, redaction, notices, worker)                                             | passed                                                                                                                                           |
| `npx drizzle-kit generate`                                                                               | "No schema changes, nothing to migrate"                                                                                                          |
| `npx drizzle-kit check`                                                                                  | "Everything's fine"                                                                                                                              |
| `npm run db:check:migrations`                                                                            | passed (history, drift, append-only)                                                                                                             |
| Migration 0039 on `credentialtrack_test`                                                                 | applied (after the fix in §4)                                                                                                                    |
| `npm run db:check` (runtime role restrictions)                                                           | passed                                                                                                                                           |
| `tests/db/report-download.test.ts` (authorization, rate limits, API, tenant isolation, expiry, clean-up) | **28 / 28 passed** (first runs: 16 failures from the 0039 bug, then 3 test mistakes - all fixed, see below)                                      |
| Export regression: `report-exports`, `report-csv`, `report-pdf`, `evidence-pack`, `schema-integrity`     | passed (expected test updates: new audit names, new table, FK count 62 → 64)                                                                     |
| Full suite, sequential (`--no-file-parallelism`)                                                         | **144 files, 2755 / 2755 tests passed** (235 s)                                                                                                  |
| Typecheck (`npm run typecheck`)                                                                          | passed                                                                                                                                           |
| ESLint (`npm run lint`)                                                                                  | 0 errors; 2 old warnings in `src/server/training/progress.ts` (not touched in 12.9)                                                              |
| Prettier (`npx prettier --check .`)                                                                      | passed after formatting 7 files changed in this stage; typecheck and the 191 affected tests re-run and passed after formatting                   |
| Normal production build (`npm run build`, unchanged `next.config.ts`, 15 workers)                        | **passed** (compiled in 8.9 s, 49 static pages; both download routes built). The database container was stopped during the build to free memory. |
| Leftover `t129-` test data / download attempts                                                           | none (0 rows)                                                                                                                                    |

Test failures found and fixed during verification:

1. Migration 0039: `record` variables could not be passed as `public.report_exports` (16 tests) -
   fixed in the migration (§4).
2. A test used a `my_report` export for a full download; no such file is produced. Changed to the
   learner's own evidence pack (with an enrollment fixture) - a real ZIP download.
3. A test meant "A's session asking about B" but its helper also switched the session to B.
   Changed to call with A's session and B's id: the function returns no rows.
4. A test rejected the word "down" in the 503 text and so matched "**Down**loads are temporarily
   unavailable". Tightened to `/\bdown\b|stack|Error:/`.

Environment note: during verification Docker stopped unexpectedly (all containers exited). Only
`credentialtrack-db-1` was started again with `npm run db:start`; the `saas_*` containers
restarted on their own through Docker's restart policy and were not touched.

## 14. Manual checks not performed

- Browser check: download a CSV, PDF and evidence pack from the exports page and from "My
  report"; confirm the file opens and the link stops working after 5 minutes.
- Browser check: the three banners (`unavailable`, `busy`, `limited`) look right on both pages.
- A real S3 presigned link (no AWS access in this stage): the `Expires` cap and the 5-second
  abort against a real bucket.
- Two real app instances sharing the limit (covered in tests by concurrent database sessions).
- Stage 12.8's pending items are still pending (normal production build, manual browser checks).
