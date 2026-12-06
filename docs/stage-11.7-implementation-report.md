# Stage 11.7 — Certificate Document and Storage: Implementation Report

Status: **implemented and verified, awaiting approval.** Nothing has been committed, pushed or
deployed. Stage 11.8 has not been started.

Date: 2026-12-06. HEAD: `7fce8b6` (unchanged). Migration added:
`drizzle/0031_certificate_documents.sql`.

---

## 1. Recovered previous work

The previous session ended after the pdf-lib package was installed and before any implementation.
The following was recovered without resetting, stashing, cleaning or reinstalling anything:

- Branch `main`, HEAD `7fce8b6`, nothing staged. All Stage 11.2–11.6 work was present and untouched
  (63 entries in `git status`).
- The only Stage 11.7 change was `"pdf-lib": "1.17.1"` in `package.json` plus 43 lines in
  `package-lock.json`.
- No node, vitest or Next.js process was still running, so nothing needed stopping.
- The four design decisions were recovered from the previous session's recorded answers:
  1. **PDF library:** pdf-lib only, with the built-in Helvetica fonts. No fontkit and no embedded
     Unicode font.
  2. **Public page details:** status, certificate number, title, holder's full name, issuing
     organisation, issue date, expiry date and, if revoked, the revocation date.
  3. **Who may download:** the learner (their own certificate) and owner/admin/coordinator.
     Assessors may see a certificate but not download it. A revoked certificate can still be
     downloaded by managers but not by the learner.
  4. **When the PDF is made:** on the first download. Issuing stays a database-only step; later
     downloads reuse the stored PDF.

## 2. Dependency audit findings

| Check               | Result                                                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`      | `"pdf-lib": "1.17.1"` (exact version) is the only change                                                                            |
| `package-lock.json` | +43 lines; only `pdf-lib@1.17.1`, `@pdf-lib/standard-fonts@1.0.0`, `@pdf-lib/upng@1.0.1`, `pako@1.0.11` and a nested `tslib@1.14.1` |
| Dependency tree     | `npm ls pdf-lib` → `pdf-lib@1.17.1`, consistent                                                                                     |
| Lock file sources   | all from `registry.npmjs.org`                                                                                                       |

**The two high findings (convex and ws) are NOT caused by pdf-lib.** They existed before Stage
11.7:

- `ws@8.21.0` comes from `convex@1.51.0`. The committed `package-lock.json` at HEAD already contains
  `node_modules/ws`, and convex was already a dependency at HEAD.
- pdf-lib and its four dependencies do not use `ws` or `convex`.

**Impact:** the ws advisory is a memory-exhaustion denial of service through unbounded automatic
"pong" replies on a WebSocket connection.

- In this app, ws is used only by the Convex client in `src/server/realtime/convex.ts` (live
  progress), for the server's outgoing connection to the Convex deployment.
- To exploit it, an attacker would have to control the WebSocket server the app connects to, which
  is the Convex service.
- Risk is low, but it should be fixed by a planned Convex/ws upgrade in its own change.

As instructed, `npm audit fix` (with or without `--force`) was **not** run, and no unrelated package
was upgraded.

## 3. Implementation summary

- **PDF generation:** the server builds the certificate PDF with pdf-lib
  (`src/server/training/certificate-pdf.ts`). It is A4 landscape and shows:
  - the title, the holder's name and the issuing organisation;
  - the certificate number, issue date and expiry ("Does not expire" when there is none);
  - the public verification link and the verification code.

  The PDF never prints "valid" or "revoked"; the verification page always gives the current state.

- **Storage:** the first download records the document in PostgreSQL and stores the PDF through the
  existing Stage 9 storage layer, under the `"files"` area with a database-generated key. Later
  downloads reuse it. No new storage system was added. The local driver works now, and the S3
  driver uses the same interface.
- **Secure download:** `GET /org/{slug}/certificates/{certificateId}/download` reuses the materials
  pattern:
  1. it checks the session and organisation access;
  2. the database re-checks the permission every time;
  3. it redirects (302) to a 5-minute signed link, with `Cache-Control: no-store` and
     `Referrer-Policy: no-referrer`.

  Refusals look alike (404).

- **Public verification:** `/verify` (a form) and `/verify/{code}` (the link printed on the PDF).
  - Both are public, with no sign-in.
  - They show the state (valid / expired / revoked) and the minimum details.
  - There is a per-address rate limit, and pages are excluded from search engines and sent with no
    referrer.
- **UI:** a "Download PDF" link appears beside each certificate:
  - on the staff learner-progress page, for owner/admin/coordinator;
  - on the learner's My progress page, unless the certificate is revoked.

## 4. Database changes (migration 0031)

Generated by drizzle-kit from `src/server/db/schema.ts`, followed by a hand-written security
section (the same pattern as 0018 and 0030). Migrations 0000–0030 are unchanged; the migration
checker confirmed "existing migrations are unchanged".

### Schema changes

- **`certificates`** gains the unique constraint `certificates_organization_id_id_key` on
  `(organization_id, id)`. It is the target of the composite foreign key below. drizzle-kit wrote
  this statement last, so it was moved to the top of the new file so the key exists before the
  foreign key needs it.
- **New table `certificate_documents`**, one row per certificate, never changed:
  - `certificate_id`: primary key.
  - `organization_id`, with composite FK `(organization_id, certificate_id)` →
    `certificates(organization_id, id)` ON DELETE CASCADE. A document can never point to another
    organisation's certificate.
  - `storage_key`: unique. The CHECK requires `<organisation uuid>/<uuid v4>`, the same format as
    Stage 9's `STORAGE_KEY_PATTERN`.
  - `sha256`: CHECK requires 64 lowercase hex characters.
  - `size_bytes`: CHECK requires 1 byte to 1 MiB.
  - `created_by_user_id`: FK to users, ON DELETE SET NULL.
  - `created_at`.
  - Index `certificate_documents_organization_idx`.

### Privileges and RLS

- The app role has **no** privilege on `certificate_documents`: no SELECT, INSERT, UPDATE or
  DELETE.
- The helper role has SELECT and INSERT only, so even it cannot change or delete a row.
- RLS is enabled and forced, with only the `rls_helper_all` policy.

### Trusted functions

All functions:

- are owned by `credentialtrack_rls`;
- are `SECURITY DEFINER` with `SET search_path = pg_catalog`;
- have `REVOKE ALL … FROM PUBLIC`.

| Function                                                          | App may execute | Purpose                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.certificate_download_allowed(org, certificate)`              | no              | The single download rule (see §8). Used by both functions below.                                                                                                                                                                                                                                                                    |
| `app.certificate_download(org, certificate)`                      | yes             | One row for an authorised caller: number, title, holder name, organisation name, dates, current state, the document's storage key, and the verification code **only while no document exists** (needed to print it). No rows otherwise.                                                                                             |
| `app.record_certificate_document(org, certificate, sha256, size)` | yes             | Re-checks access, generates the storage key and inserts the row with `ON CONFLICT DO NOTHING`, so the first writer wins. Returns `(storage_key, created)`. Writes `certificate.document_created` in the same transaction. A simultaneous second caller waits on the primary key, then gets the winner's key with `created = false`. |
| `app.verify_certificate(code)`                                    | yes             | Public lookup. Normalises the code (any case, optional dashes or spaces; at most 64 characters; exactly 24 hex digits) and returns the minimum details, or no rows.                                                                                                                                                                 |

## 5. PDF generation and storage

### First download

The steps run in one READ COMMITTED transaction (`downloadCertificate` in
`src/server/training/certificate-documents.ts`):

1. `app.certificate_download` returns the details. If there are none, the request is refused and
   audited.
2. If there is no document yet:
   1. generate the PDF in memory with pdf-lib;
   2. check its size is under 1 MiB and compute its SHA-256;
   3. call `app.record_certificate_document`;
   4. if `created`, call `storage.put("files", key, pdf, { contentType: "application/pdf" })`.
3. Create the 5-minute download link with file name `certificate-<number>.pdf`, as an attachment.
4. Write the audit event `certificate.downloaded`, then commit.

### Behaviour guarantees

- **Atomicity:** if storing the PDF fails, the transaction rolls back. No document row and no
  audit event remain (tested). If the commit itself fails after a successful put, an unreferenced
  object is left behind. It is harmless because no row points at it.
- **Concurrency:** two simultaneous first downloads produce one row and one stored object, and
  both callers get the same document (tested deterministically and in parallel).
- **Determinism:**
  - The PDF dates are set to the issue date, and nothing in it is random, so the same input always
    gives identical bytes (tested).
  - The stored object's SHA-256 equals the recorded `sha256` (tested end-to-end through the local
    download route).
- **Fonts:** standard Helvetica and Helvetica-Bold (WinAnsi), no embedded font file. Characters
  outside that set are first simplified ("Ň" → "N"); otherwise they become "?" (e.g. "李" → "?").
  Control and bidirectional-override characters are removed. Long titles and names wrap to two
  lines and end with "...". Sample size: about 3 KB.
- **Immutability:** a document is never regenerated or changed, even if the holder's name later
  changes (see Limitations).

## 6. Public verification

- **Pages:** `src/app/verify/page.tsx` (form) and `src/app/verify/[code]/page.tsx` (result).
  - Not covered by the sign-in proxy, so they are public by design.
  - Rendered dynamically, never cached.
  - Metadata `referrer: no-referrer` and `robots: noindex, nofollow`.
  - The form uses GET to `/verify`. A well-formed code is redirected to `/verify/{canonical code}`;
    a malformed one is refused without a database query.
- **Shown:** state (Valid / Expired / Revoked with a matching headline), certificate title,
  holder's name ("Name not recorded" if empty), issuing organisation, certificate number, issue
  date, expiry date (or "Does not expire") and, if revoked, the revocation date.
- **Never shown:** ids, emails, the requirements snapshot, the revocation reason, or which
  organisation's database matched.
- **Not found:** malformed, unknown and NULL codes all give the same "No certificate matches this
  code" answer.
- **Codes:** they remain 96 random bits from `gen_random_uuid()` (Stage 11.6, unchanged), so
  guessing one is not practical.
- **Abuse protection:** at most 30 checks per 10 minutes per client address (`verificationLimiter`
  in `src/server/rate-limit.ts`).
  - The address is the **last** `X-Forwarded-For` entry, which the AWS load balancer adds;
    anything the client sent before it is ignored.
  - Without the header (local development), everyone shares one bucket.
  - Over the limit, the page shows "Too many checks", with no database query.
- **No logging:** the code is never logged or audited. The app has no request-URL logging, the
  proxy does not run on `/verify`, and the verification function writes no audit event.

## 7. Security review

| Requirement                      | How it is met                                                                                                                                                                                                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Minimal personal info publicly   | Only name, organisation name, number, title and dates. No email or ids. Verified by a test that checks the exact column list and that no id, email or code appears.                                                                                      |
| Codes cryptographically random   | Unchanged from 0030 (`gen_random_uuid()` / `pg_strong_random`).                                                                                                                                                                                          |
| No codes in logs or audit events | A test scans the whole organisation's audit trail for the code (with and without dashes), the storage key and the link token: none present.                                                                                                              |
| Storage keys private             | Generated by PostgreSQL, unreadable by the app role, never in a URL, response or audit event (tested). Local links are encrypted tokens; S3 uses hashed object names (Stage 9).                                                                          |
| No cross-organisation access     | Every function requires `p_org_id = app.current_org_id()`. A composite FK ties documents to their organisation. A test confirms another organisation's owner gets nothing, whether naming their own or the other organisation.                           |
| Role and status rules            | One SQL rule (`certificate_download_allowed`), re-checked by both functions on every download.                                                                                                                                                           |
| Short-lived links                | Stage 9 `DOWNLOAD_LINK_SECONDS` = 5 minutes; the redirect itself is `no-store`.                                                                                                                                                                          |
| Revoked/expired consistency      | The state always comes from `app.certificate_state` (0030). Revoked always wins; expired is derived from `expires_at`.                                                                                                                                   |
| Snapshots immutable              | Certificates are unchanged (0030 guard). Document rows can't be updated or deleted, even by the helper role (tested).                                                                                                                                    |
| Abuse protection                 | Public verification: per-address limit. Downloads: per-user limit of 30 per 10 minutes, returning 429.                                                                                                                                                   |
| No existence leaks               | The download route gives one identical 404 body for: unknown id, malformed id, another organisation's certificate, an assessor, another learner, and a revoked certificate requested by its learner (tested). Verification gives one "not found" answer. |
| Auth unchanged                   | Cognito and session handling untouched. The download route uses `readSession` + `evaluateOrgAccess` as materials does.                                                                                                                                   |

## 8. Download permissions

| Caller                                                                        | Valid | Expired | Revoked     |
| ----------------------------------------------------------------------------- | ----- | ------- | ----------- |
| Owner / admin / coordinator (same organisation)                               | ✔     | ✔       | ✔ (records) |
| The learner (own certificate, active learner membership, active organisation) | ✔     | ✔       | ✘           |
| Assessor                                                                      | ✘     | ✘       | ✘           |
| Another learner, another organisation, signed out                             | ✘     | ✘       | ✘           |

A learner whose membership is disabled cannot download (tested). The UI links follow the same
rule (`certificateDownloadHref`), but only for convenience: the database decides.

## 9. Audit

All audit events below are written in the same transaction as the action. None contains the
verification code, the storage key or the link.

| Event                          | Written by                        | Details                                                                                         |
| ------------------------------ | --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `certificate.document_created` | `app.record_certificate_document` | certificateId, certificateNumber, sizeBytes, sha256                                             |
| `certificate.downloaded`       | download service                  | outcome "granted", role, certificateNumber, state, generated (true only for the first download) |
| `certificate.download_denied`  | download service                  | outcome "not-available", role                                                                   |

Public verification is not audited: there is no signed-in actor, and auditing it would store
lookups in the issuing organisation's trail.

## 10. Tests and exact results

All test runs below are against the local test database (`credentialtrack_test`), except the
fresh PostgreSQL 17 run in §11.

| Run                                                                                          | Result                                                                            |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `tests/db/certificate-documents.test.ts` (new)                                               | **24 / 24 passed**                                                                |
| `tests/training/certificate-documents.test.ts` (new) + `tests/training/certificates.test.ts` | **26 / 26 passed** (16 new)                                                       |
| `tests/db/certificates.test.ts` (Stage 11.6)                                                 | 35 / 35 passed                                                                    |
| `tests/db/schema-integrity.test.ts`                                                          | 7 / 7 passed                                                                      |
| **Full suite** (`REQUIRE_DATABASE_TESTS=1 npx vitest run --maxWorkers=1`)                    | **116 files / 2,064 tests passed, 0 failed, 0 skipped** (Stage 11.6: 114 / 2,024) |

### What the new database tests cover

- **Structure:** function owners, SECURITY DEFINER, search_path, no PUBLIC EXECUTE, and app
  EXECUTE rights.
- **Privileges:** forced RLS; zero app privileges, including column level; the helper role can't
  UPDATE or DELETE.
- **Constraints:** the cross-organisation FK and the key, hash and size formats; one document per
  certificate.
- **Permission matrix:** every role, other learners, other organisations, no session; revoked
  and expired; disabled membership.
- **Code exposure:** the code is returned only before the document exists.
- **First download:** generate, record and store; SHA-256 of stored and served bytes; file name;
  link contains no key or code.
- **Reuse:** later downloads use the same unchanged document.
- **Audit:** the events and their details, and the absence of secrets.
- **Refusals:** identical, and nothing created.
- **Rollback:** on a storage failure. No storage configured → "unavailable".
- **Races:** one with held transactions and a lock wait; one through the service in parallel.
- **Input checks:** `record_certificate_document` re-checks access and validates its input.
- **PDF bytes:** non-Latin names, and deterministic regeneration.
- **Route:** 302 with no-store/no-referrer; 401; identical 404s; per-user 429.
- **Verification:**
  - exact public columns and no secrets;
  - case, dash and space variants;
  - malformed, unknown, NULL, over-long and injection-shaped codes;
  - revoked (date, no reason) and expired;
  - service mapping;
  - same answer for every caller.

### Changes to existing tests

These follow from the schema change; no test was weakened.

- `tests/db/certificates.test.ts` test 13 now expects the new unique constraint in the list.
- `tests/db/schema-integrity.test.ts` adds `certificate_documents` to both table lists and raises
  the FK count from 56 to 58 (two new FKs).
- `tests/db/schema-guards.ts` adds an allowlist entry for
  `certificate_documents_created_by_user_id_users_id_fk`, with the same reason as the Stage 11.6
  `issued_by` and `revoked_by` FKs.

## 11. Migration, database security and drift verification

### Fresh PostgreSQL 17

Throwaway container `postgres:17` (17.12) on port 5545, simulating RDS with a non-superuser master
role, migrated by `scripts/db/deploy-migrate.mts`:

- **32 / 32 migrations** applied (0000 → 0031), exit 0. The app role was verified, with RLS forced
  on all tables.
- **Function bodies:** all 44 checked functions (including the 4 new ones) match their last
  definition in the migration files, each with 1 version, owner `credentialtrack_rls`, security
  definer and `search_path=pg_catalog`.
- **Security checks: PASSED.**
  - All 22 public tables have RLS enabled and forced.
  - 81 / 81 SECURITY DEFINER functions are helper-role owned, `search_path=pg_catalog`, with no
    PUBLIC EXECUTE.
  - Expected app EXECUTE rights for the new functions.
  - `certificate_documents` has no app-role privileges.
- **Database tests against the fresh database:** **52 files / 1,038 tests passed**. The fresh
  database recorded 8,909 transactions, confirming the run really used it.
- The container was then removed.

### Drift

- `drizzle-kit generate` → "No schema changes, nothing to migrate".
- `drizzle-kit check` → "Everything's fine".
- `npm run db:check:migrations` → "Migration checks passed (history, drift, append-only)".

## 12. Type check, formatting, lint and build

- `npm run typecheck` (typegen + `tsc --noEmit`): **0 errors.**
- `prettier --check .`: **all files formatted.**
- `eslint`: **0 errors.** 2 warnings, both already present (`_e` in `src/server/training/progress.ts`).
- Build: **exit 0**, see §15.

## 13. Limitations

1. **Fonts:** only Western European characters print exactly; others become "?" (decision 1).
   Supporting every script needs `@pdf-lib/fontkit` plus a font file, which would need approval.
2. **Name changes:** the PDF keeps the holder's name from its first download, while the
   verification page shows the current name.
3. **Missing objects:** if a stored PDF is lost outside the app (e.g. the local storage folder is
   deleted), the document row still points to it and the link fails. There is no automatic
   regeneration yet.
4. **Orphaned objects:** a cascade delete of an organisation or enrollment removes the document
   rows but not the stored objects. The same is true for materials. A storage clean-up job belongs
   to the storage infrastructure stage (9.8).
5. **Rate limits:**
   - they are per process (not shared between instances) and reset on restart, like the upload
     limit;
   - locally, all clients share one verification bucket;
   - in production, the address relies on the load balancer adding `X-Forwarded-For`.
6. **URLs:** the verification code is part of the `/verify/{code}` URL by design, because it is
   printed on the PDF. Infrastructure access logs (load balancer, CDN) would record it. Our app
   does not, and `no-referrer` prevents leaking it to other sites. Access-log retention is a
   Stage 9.8 infrastructure decision.
7. **Suspended organisations:** their certificates still verify, since verification describes the
   certificate. Downloads by learners stop, because `learner_can_view_hours` requires an active
   organisation.
8. **Storage limits:** certificate documents are not counted in the 2 GiB materials quota. Each is
   about 3 KB and limited to 1 MiB.
9. **S3:** the S3 driver still awaits the AWS SDK approval (Stage 9). Only the local driver has
   been exercised.
10. **Revocation:** there is no revocation feature yet. Tests revoke through the database guard's
    only allowed change.

## 14. Files created and modified (Stage 11.7)

### Created

- `drizzle/0031_certificate_documents.sql`
- `drizzle/meta/0031_snapshot.json`
- `src/server/rate-limit.ts`
- `src/server/training/certificate-pdf.ts`
- `src/server/training/certificate-documents.ts`
- `src/server/training/certificate-verification.ts`
- `src/app/org/[slug]/certificates/[certificateId]/download/route.ts`
- `src/app/verify/page.tsx`
- `src/app/verify/[code]/page.tsx`
- `src/app/verify/verify-ui.tsx`
- `tests/db/certificate-documents.test.ts`
- `tests/training/certificate-documents.test.ts`
- `docs/stage-11.7-implementation-report.md`

### Modified

- `package.json`, `package-lock.json`: pdf-lib.
- `drizzle/meta/_journal.json`: the 0031 entry.
- `src/server/db/schema.ts`: `certificate_documents`, plus the unique `(organization_id, id)` on
  certificates.
- `src/app/org/[slug]/_training/certificate-format.ts`: `certificateDownloadHref`,
  `VERIFICATION_HEADLINES`.
- `src/app/org/[slug]/_training/certificate-ui.tsx`: optional download link.
- `src/app/org/[slug]/enrollments/[enrollmentId]/progress/page.tsx`: managers' download links.
- `src/app/org/[slug]/my-progress/page.tsx`: the learner's download link.
- `tests/db/certificates.test.ts`, `tests/db/schema-integrity.test.ts`, `tests/db/schema-guards.ts`:
  see §10.

## 15. Build result

- `npm run build` (normal configuration, database stopped to free memory): **exit 0**, "Compiled
  successfully", 43/43 pages generated. The low-memory workaround was **not** needed this time.
- `next.config.ts` was not touched; its SHA-256 is unchanged (`32f12b85…7f6b4d`).
- New routes in the build output:
  - `ƒ /org/[slug]/certificates/[certificateId]/download` (dynamic);
  - `◐ /verify` and `◐ /verify/[code]` (static outline, dynamic result rendered per request).

## 16. Git status

Nothing committed, staged, pushed or deployed. All Stage 11.2–11.6 work is preserved. See the
final `git status` in the handover message.

## 17. Outstanding manual browser checks

The automated tests cover the behaviour, but these still need a person in a browser:

1. **Learner download:** sign in as a learner with a valid certificate. My progress → "Download
   PDF" → the PDF downloads, named `certificate-CT-….pdf`, and shows the right name, title,
   organisation, dates, link and code.
2. **Manager download:** as a coordinator, open the learner's progress page → "Download PDF" works.
   Downloading again gives the same file.
3. **Assessor:** no download link is shown. Opening the download URL directly returns 404.
4. **Verify link:** open the link printed on the PDF in a private window (signed out) → "This
   certificate is valid." with the minimum details only.
5. **Verify form:** enter the code at `/verify` in lower case without dashes → the same result. A
   wrong code → "No certificate matches this code."
6. **Expired/revoked display:** needs test data prepared by a developer, as there is no revocation
   feature yet.
7. **Stage 11.6 checks:** the 7 manual checks remain outstanding in the isolated environment
   `credentialtrack_stage116_manual`.

Local file storage must be enabled (`FILE_STORAGE_DRIVER=local` with a signing secret) for
downloads to work.
