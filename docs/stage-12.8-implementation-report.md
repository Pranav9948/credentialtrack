# Stage 12.8 — Evidence Packs: Implementation Report

Status: implemented; all automated tests pass (2,713/2,713). The normal production build ran out
of memory after compiling (§15). **Waiting for review.** Nothing is committed,
pushed or deployed. Migration 0038 has been applied **only** to the isolated test database
(`credentialtrack_test` on localhost:5433).

## 1. Summary

An evidence pack is one ZIP file with one enrollment's training record. It can be created by:

- **staff** (owner, admin, coordinator) from the learner progress page
  `/org/[slug]/enrollments/[enrollmentId]/progress` (button "Create evidence pack");
- **the learner**, for each of their own enrollments, from **My Report** `/org/[slug]/my-report`.

The pack is built in the background by the **existing export worker** (Stage 12.6): same queue,
claim, lease, retries, failure codes, storage, 7-day retention and requester-only download. Staff
see it in "My exports"; learners see it in a new "Evidence packs" section on My Report.

## 2. ZIP library and licence

`fflate@0.8.3` (MIT licence, no dependencies), installed with an exact pin. `package.json` and
`package-lock.json` changed only for this package. No other package was added or upgraded.

## 3. Structure (fixed entry names only)

| Entry                                       | When                                                                    |
| ------------------------------------------- | ----------------------------------------------------------------------- |
| `evidence-pack/learner-summary.pdf`         | always                                                                  |
| `evidence-pack/approved-training-hours.csv` | always                                                                  |
| `evidence-pack/assessment-attempts.csv`     | always                                                                  |
| `evidence-pack/course-completions.csv`      | always                                                                  |
| `evidence-pack/certificate.pdf`             | only if a non-revoked certificate exists and its stored PDF is verified |
| `evidence-pack/manifest.json`               | always (last)                                                           |

No README and no revoked-hours file (as decided). Entry names must match
`^evidence-pack/[a-z0-9]+(-[a-z0-9]+)*.(pdf|csv|json)$`: no absolute paths, no `..`, no
backslashes, no sub-folders, no duplicates, no user text. The ZIP is deterministic (every entry
dated with the generation time, deflate level 6, no comments or extra fields).

Download file name: `credentialtrack-evidence-pack-<organization slug>-<YYYY-MM-DD>.zip`. The
slug is cleaned to `a-z 0-9 -`. No learner name, email or certificate number appears in it.

## 4. PDF and CSV contents

All files use the existing writers: the Stage 12.7 PDF writer (`ReportPdfWriter`) and the
Stage 12.5 CSV writer (`CsvBuilder`: UTF-8 BOM, CRLF line endings, quoting and formula-injection
protection).

**learner-summary.pdf** (A4 landscape, header with organization and generation time, "Page X of
Y" footer):

- learner and enrollment: learner, organization, program, cohort, enrollment status, enrolled,
  completed and withdrawn dates;
- progress and eligibility: requirements met, required, approved and pending hours, assessments
  passed, assessment status and eligibility;
- approved hours by category, with a total;
- course completions and assessment results tables;
- certificate: number, status, expiry and whether it is included in this pack.

Every figure comes from the existing report rows: `app.report_learners` for staff and
`app.my_report` for learners, plus the existing ledger, attempts, progress and certificate
loaders. Eligibility is PostgreSQL's decision; nothing new is calculated.

**approved-training-hours.csv** columns: Activity date, Category, Minutes, Hours, Description,
Approved on. **Approved entries only**: pending, rejected, withdrawn and revoked entries are left
out. Reviewer names and review notes are not included. The activity description is included (R10).

**assessment-attempts.csv** columns: Assessment, Attempt number, Date, Score, Maximum score,
Percentage, Result (pass or fail), Status (`recorded` or `voided`). Voided attempts are included
and marked `voided`. Void reasons, assessor notes, recorder identity and other learners' attempts
are never included.

**course-completions.csv** columns: Item ("Course: …" or "Module: …"), Type, Status (`active` or
`revoked`), Recorded on, Revoked on. Revoked completions are included and marked `revoked`.
Notes and revocation reasons are never included.

None of the files contains emails, internal ids, verification codes, storage keys, hashes of
other systems, or audit data.

## 5. Manifest (`manifest.json`)

```json
{
  "format": "credentialtrack-evidence-pack",
  "version": 1,
  "generatedAt": "2026-12-07T10:00:00.000Z",
  "hash": {
    "algorithm": "sha256",
    "covers": "the exact bytes of each listed ZIP entry as extracted (uncompressed); manifest.json is not listed"
  },
  "organization": { "name": "…" },
  "learner": { "name": "display name (never the email); 'Former member' if not visible" },
  "program": { "name": "…" },
  "cohort": { "name": "…" },
  "enrollment": { "status": "active | completed | withdrawn" },
  "certificate": { "included": true, "number": "…", "state": "valid | expired | revoked | none" },
  "files": [{ "name": "evidence-pack/…", "format": "pdf | csv", "bytes": 1234, "sha256": "…" }]
}
```

The certificate object is exactly `{ included, number, state }`. It never contains the
verification code, notes, reasons, storage keys or internal database ids.

## 6. SHA-256 convention

Each `files[].sha256` is the lower-case hex SHA-256 of the **exact bytes of that ZIP entry as
extracted** (the uncompressed content), and `bytes` is that entry's length. `manifest.json`
lists every other entry and does **not** list or hash itself. The tests extract every entry and
check each hash and size.

## 7. Size enforcement

| Limit                                               | Where                                                                                                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| ≤ 20 files, ≤ 25 MiB total uncompressed             | checked before zipping (`checkPackFiles`)                                                                                                           |
| each CSV ≤ 25 MiB, summary PDF ≤ 10 MiB / 200 pages | checked while building (existing writers)                                                                                                           |
| ZIP ≤ 25 MiB                                        | counted **while zipping**: the moment the output would pass 25 MiB, zipping stops, the partial output is dropped and the job fails with `too_large` |
| ZIP ≤ 25 MiB                                        | again by the worker (`EXPORT_LIMITS.maxBytes.zip`) before storing                                                                                   |
| ZIP ≤ 25 MiB                                        | again by PostgreSQL (`report_exports_file` CHECK and `app.complete_report_export`, migration 0037)                                                  |

The pack is built in memory, so an oversized pack is never written to storage and never marked
ready. This is tested.

## 8. Worker

- `EXPORT_BUILDERS.evidence_pack` is registered (`src/server/exports/builders.ts`). The CSV and
  PDF builders are unchanged.
- Shared worker core change: an optional `onReady(job, file)` hook in `WorkerDeps`, called once
  after a job is recorded ready, plus optional numeric `stats` on a built file. Its failure is
  logged with the error name and code only, and never changes the outcome. The web process and
  `npm run exports:worker` provide the hook (`exportWorkerDeps`). The Lambda handler still has
  its own empty registry, which is outside this stage.
- Requests always run in the background. An identical active request returns the existing
  export. The existing limits apply: 2 active exports per user, 5 per organization, 500 MB stored
  per organization.
- Retries, lease, stale handling, partial-file clean-up and 7-day retention are the existing ones
  (tested: a storage failure is retried and the partial file removed).
- **Environment:** the certificate module loads only when a pack is built. The export worker
  process therefore still starts without the web app's variables. Building an evidence pack
  needs `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_APP_NAME` (the certificate PDF prints its
  verification link). If they are missing, the pack fails as `internal` and is never retried as
  a storage problem.

## 9. Tenant isolation and authorization

- The browser sends only the enrollment id. The organization, user, role and scope come from the
  session: staff with `reports:view` get scope `organization`; a learner with `records:view-own`
  gets scope `own`; anyone else is refused.
- `app.request_report_export` (0036) checks again: the role from the database, the enrollment in
  the session's organization and, for a learner, their own enrollment that
  `app.learner_can_view_hours` allows. Unknown, foreign or other learners' enrollments get
  "not found".
- The worker checks again: `app.claim_report_export` re-checks the role and, for scope `own`,
  enrollment ownership (`permission_lost` otherwise). The builder then reads **as the requester**
  through the existing loaders, with RLS and the trusted functions. A forged job (wrong learner,
  wrong organization, assessor, staff role claimed by a learner) fails with `permission_lost`.
- Download: `app.report_export_download` allows the requester only (not owners or admins) and
  audits every attempt. Unchanged.

## 10. Audit

- `report.export_completed`: written by the database with the file, as for CSV and PDF.
- `report.evidence_pack_generated`: written after the pack is ready, as the requester, using the
  existing `audit_events` insert policy (no migration). Details:
  `{ report: "evidence_pack", format: "zip", scope, exportId, enrollmentId, bytes, files, hours,
attempts, completions, certificateIncluded, learnerSelf }`.

No names, emails, file contents, hashes, storage keys or verification codes appear in either
event (tested). Like `report.exported` (12.5), the second event is written right after the
completion, not in the same transaction. If writing it fails, the failure is logged and the pack
stays ready (known limitation L2).

## 11. Certificate behaviour

- **Which certificate:** the newest certificate of the enrollment that is not revoked. If every
  certificate is revoked, none is included and the manifest shows the newest one as `revoked`.
- **Expired:** included, and its state is shown as `expired`.
- **Revoked:** never included; no document is generated.
- **Never downloaded:** the **existing first-download path** is used. It was extracted from
  `downloadCertificate` into `ensureCertificateDocument` in
  `src/server/training/certificate-documents.ts`, and normal downloads and evidence packs now
  share it; there is no second generation implementation. The PDF is generated and recorded by
  `app.record_certificate_document`, which writes `certificate.document_created` atomically, and
  it is stored in the same transaction.
- **Verification:** the stored bytes are read through the existing storage abstraction (`head`,
  `readRange`) and are included **only** when their size and SHA-256 equal the values recorded
  in `certificate_documents`.
- **Missing stored file, or different bytes:** left out; the pack is still created, and the
  manifest shows `included: false`. Storage being unavailable is a temporary failure and is
  retried.

## 12. Snapshot consistency

`withDbContext` uses READ COMMITTED by default, and the existing loaders each open their own
transaction. To make every file agree, `withDbSnapshot(context, fn)` was added to
`src/server/db/context.ts`:

- it opens ONE **read-only REPEATABLE READ** transaction with the requester's RLS context;
- inside `fn`, every `withDbContext` call for the **same** user and organization reuses that
  transaction (through `AsyncLocalStorage`), so all the loaders read the same snapshot;
- a nested call with a **different** user, a different organization, a Cognito sub or no
  identity throws; snapshots cannot be nested; a user and an organization are required.

All the evidence-pack reads run inside it: report row, ledger, attempts, progress, completions,
certificates, organization name and learner name. The certificate document step runs afterwards
in its own transaction, because it may need to record a first-download document, and it checks
access again. Tested: the isolation level and read-only mode, and the refusals.

## 13. Migration 0038 (`drizzle/0038_certificate_document_file.sql`)

**Why it was needed (approved before creation):** the app role cannot read
`certificate_documents` at all, and `app.certificate_download` returns the storage key but not the
recorded hash. Without this function, the stored certificate PDF could not be checked against its
recorded SHA-256.

**What it adds (nothing else):** `app.certificate_document_file(p_org_id uuid, p_certificate_id
uuid) RETURNS TABLE (storage_key text, sha256 text, size_bytes integer)`.

- `LANGUAGE sql STABLE` (read-only), `SECURITY DEFINER`, owned by `credentialtrack_rls` (created
  under `SET ROLE credentialtrack_rls`, like the 0031 functions), `SET search_path = pg_catalog`.
- Returns a row only when `app.certificate_download_allowed(org, certificate)` is true (the same
  rule as certificate downloads: owner, admin or coordinator for any certificate of the session's
  organization; the learner for their own certificate unless revoked; assessors never), the
  document belongs to that organization and certificate, and a document exists.
- Never returns the verification code; writes nothing.
- `REVOKE ALL … FROM PUBLIC`; `GRANT EXECUTE … TO credentialtrack_app` only. The app role still
  has **no** privilege on the `certificate_documents` table (tested: `42501`).
- No table, column or policy changes. Migrations 0000–0037 are unchanged (`db:check:migrations`
  append-only check). The journal gained entry 38 and the `0038_snapshot.json` file.

Tested against `credentialtrack_test` only: rows only for allowed callers (coordinator, own
learner), none for another learner, an assessor or another organization, and exactly the three
columns.

## 14. Files changed

New:

- `drizzle/0038_certificate_document_file.sql`, `drizzle/meta/0038_snapshot.json`
- `src/server/exports/evidence-pack.ts`: data loading, files, manifest, builder, audit hook
- `src/server/exports/evidence-zip.ts`: ZIP, limits, entry-name rules, hashes (pure)
- `tests/db/evidence-pack.test.ts`: 29 real-database tests (fixtures `t128-*`)
- `tests/training/evidence-zip.test.ts`: 18 unit tests
- `tests/zip-entries.ts`: test helper that parses the central directory and checks CRC-32 with
  `zlib.crc32`
- `docs/stage-12.8-implementation-report.md`

Modified:

- `package.json`, `package-lock.json`: `fflate` 0.8.3 only
- `drizzle/meta/_journal.json`: entry 38
- `src/server/db/context.ts`: `withDbSnapshot`
- `src/server/training/certificate-documents.ts`: `ensureCertificateDocument` extracted (same
  behaviour)
- `src/lib/report-exports/worker.ts`: optional `onReady` hook and `stats`
- `src/server/exports/builders.ts`: `evidencePackBuilder`, registered
- `src/server/exports/local-worker.ts`: `onReady` set to the evidence-pack audit
- `src/server/exports/requests.ts`: `requestEvidencePack`
- `src/server/exports/download.ts`: ZIP download (content type `application/zip`)
- `src/server/exports/csv-reports.ts`: `exportFileName` accepts `evidence_pack` and `zip`
- `src/server/exports/service.ts`: `listMyLearnerExports` (learners)
- `src/app/org/[slug]/reports/export-actions.ts`: `createEvidencePackAction`
- `src/app/org/[slug]/enrollments/[enrollmentId]/progress/page.tsx`: "Evidence pack" section
  (staff with `reports:view` only)
- `src/app/org/[slug]/my-report/page.tsx`: per-enrollment buttons, export notice, list of the
  learner's packs with status, safe failure message and download
- Tests updated for the new registered type (expected lists gained `evidence_pack`):
  `tests/db/report-export-worker.test.ts`, `tests/training/report-pdf.test.ts`,
  `tests/scripts/export-worker-options.test.ts`

(Files listed for Stages 12.1–12.7 are unchanged by this stage, except where named above.)

## 15. Tests and quality gates

All checks were run **one at a time** because of earlier memory pressure.

Database used by every database test: `credentialtrack_test` on `localhost:5433` (checked
before running). Migration 0038 was applied there only.

| #   | Check                                                                     | Command                                                                  | Result                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Typecheck                                                                 | `npm run typecheck`                                                      | **passed** (exit 0; run twice, the second time after the last code fix)                                                                                                                                                                                                                                                                                                                                          |
| 2   | ZIP and manifest unit tests                                               | `npx vitest run tests/training/evidence-zip.test.ts`                     | **passed**, 18/18                                                                                                                                                                                                                                                                                                                                                                                                |
| 3   | Evidence-pack database tests, including 0038                              | `npx vitest run tests/db/evidence-pack.test.ts`                          | **passed**, 29/29                                                                                                                                                                                                                                                                                                                                                                                                |
| 4   | Certificate regression (6 certificate test files, run one file at a time) | `npx vitest run <file>`                                                  | **passed**, all tests (95 + 16 + 24 across the runs). A first run with parallel workers crashed from lack of memory, which is a machine problem; the same files then passed one at a time.                                                                                                                                                                                                                       |
| 5   | Worker and export regression (12 files, including the evidence tests)     | `npx vitest run --no-file-parallelism <files>`                           | First run: 1 real failure. The builder-list assertions expected no `evidence_pack`; the other failures in that file followed from it. Tests updated, then the 2 affected files rerun: **passed**, 36/36. An earlier run also found a real bug: the worker process crashed with "Invalid environment variables" because of an import. Fixed (D-8.4) and covered by `tests/scripts/export-worker-options.test.ts`. |
| 6   | Auth, authorization and tenant isolation                                  | covered by the full suite (row 8)                                        | **passed** (part of the 142 files)                                                                                                                                                                                                                                                                                                                                                                               |
| 7a  | Schema in sync with migrations                                            | `npx drizzle-kit generate`                                               | **passed**: "No schema changes, nothing to migrate"                                                                                                                                                                                                                                                                                                                                                              |
| 7b  | Migration metadata                                                        | `npx drizzle-kit check`                                                  | **passed**                                                                                                                                                                                                                                                                                                                                                                                                       |
| 7c  | Migration history, drift, append-only (0000–0037 unchanged)               | `npm run db:check:migrations`                                            | **passed**                                                                                                                                                                                                                                                                                                                                                                                                       |
| 8   | Full suite, sequential                                                    | `npx vitest run --no-file-parallelism` (with `REQUIRE_DATABASE_TESTS=1`) | **passed**: Test Files 142 passed (142), Tests **2713 passed (2713)**, 0 skipped, 237.9 s                                                                                                                                                                                                                                                                                                                        |
| 8b  | Three parallel full-suite runs                                            | –                                                                        | **NOT RUN**: the machine has about 2.5 GB free memory, and parallel test workers ran out of memory earlier in this stage. This is a resource limit, not a test result.                                                                                                                                                                                                                                           |
| 9   | ESLint                                                                    | `npm run lint`                                                           | **passed**: 0 errors, 2 warnings, both already there before this stage (`src/server/training/progress.ts`)                                                                                                                                                                                                                                                                                                       |
| 10  | Prettier                                                                  | `npx prettier --check .`                                                 | **passed** (exit 0, every file formatted; touched files were formatted with `--write` first)                                                                                                                                                                                                                                                                                                                     |
| 11  | Normal production build                                                   | `npm run build` (test DB stopped first, standard settings, 15 workers)   | **FAILED from lack of memory, not from code**: "✓ Compiled successfully", "Finished TypeScript", then "Collecting page data using 15 workers" → `FATAL ERROR: Zone Allocation failed - process out of memory` → "Next.js build worker exited with code: 134". Free RAM was about 2.5 GB. Run **once**; no retry and no workaround (`next.config.ts` hash unchanged).                                             |
| 12  | Leftover test data                                                        | query on `credentialtrack_test`                                          | **clean**: 0 `t128-` users, 0 `t128-` organizations, 0 `report_exports` rows. Nothing deleted.                                                                                                                                                                                                                                                                                                                   |

What the build result means: compilation and the build's own TypeScript check succeeded. The
step that crashed starts 15 Node workers at the same time. The same machine passed the normal
build in Stage 12.7 when more memory was free. A passing normal build still has to be shown,
on this laptop with Chrome closed, or in CI.

## 16. Known limitations

- **L1** The summary PDF has no visual check (no PDF renderer installed). Its text is read back
  by the tests.
- **L2** `report.evidence_pack_generated` is written right after the completion, not in the same
  transaction (the `report.exported` pattern). A failure is logged; the pack stays ready, and
  `report.export_completed` is always written.
- **L3** The staff summary row is found by reading the learner report filtered by the
  enrollment's program and cohort, in 100-row pages. This is fine for normal cohorts and bounded
  by the existing 100,000-row limit.
- **L4** Course and module names in the completions file come from the program's requirements
  (the learner cannot read the course tables). A completion of an item that is no longer required
  shows "Course (no longer required)", the same as the progress screens.
- **L5** The Lambda worker still has an empty builder registry. Packs are built by the local
  worker until the Lambda work in Stage 12.10.
- **L6** The worker needs `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_APP_NAME` to build an evidence
  pack (see §8).

## 17. Manual checks not performed

None of these was done (no browser session). Please check:

1. As a learner, open My Report and click "Create evidence pack" for an enrollment. The notice
   appears, and the pack shows Queued, then In progress, then Ready.
2. As a coordinator, open a learner's progress page and click "Create evidence pack". You are
   taken to My exports and the pack appears there.
3. The requester downloads the ZIP. The file name is `credentialtrack-evidence-pack-<org>-<date>.zip`.
4. Another user (another coordinator, an owner, the learner for a staff pack) opens the same
   download link: "Not found".
5. Open the ZIP with Windows Explorer or 7-Zip: it opens without errors and contains exactly the
   files in §3.
6. Check each file's size and SHA-256 against `manifest.json`, for example with
   `Get-FileHash -Algorithm SHA256`.
7. Open the CSVs in Excel: accents display correctly, and a description starting with `=` shows
   as text.
8. Open `learner-summary.pdf` and check the layout and the page numbers.
9. An enrollment with a revoked certificate: no `certificate.pdf`, and the manifest shows
   `revoked`.
10. An enrollment with an expired certificate: `certificate.pdf` is present, and the manifest
    shows `expired`.
11. A learner cannot create a pack for someone else. Not possible from the UI; the automated
    tests cover forged ids.
12. An oversized pack is refused. Not practical by hand; the automated tests cover it.

## 18. Deviations

- **D-8.1** Migration 0038 was added (approved before creation): one read-only function, no table
  changes.
- **D-8.2** The shared worker core gained an optional `onReady` hook and `stats` for the dedicated
  audit event. It needs no migration and changes nothing for CSV or PDF exports.
- **D-8.3** `withDbSnapshot` was added to the shared database context for one consistent
  snapshot. Existing callers are unaffected: outside a snapshot, `withDbContext` behaves exactly
  as before.
- **D-8.4** The evidence-pack module loads the certificate module only when a pack is built, so
  that the worker process keeps starting without the web app's environment variables.
- **D-8.5** The rule for turning a completion into "Course: …" or "Module: …" is repeated in
  `evidence-pack.ts` (`completionItem`) instead of being imported from `progress-format.ts`.
  Importing it would pull UI components into the worker. It is display wording only, not a
  calculation.
- **D-8.6** Learners see their packs on My Report (a new section) because the staff "My exports"
  page requires `reports:view`. This uses the same database function
  (`app.my_report_exports`).

## 19. Unresolved decisions

- Whether L2 (the audit event outside the completion transaction) is acceptable, or should be
  made atomic later with a database change.
- Whether three parallel full-suite runs are still wanted once the machine has more free memory
  (see §15).
- The normal production build must still pass: retry with more free memory (close Chrome) or
  confirm in CI. It failed here only from lack of memory, after compiling successfully.
