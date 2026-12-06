# Stage 11.8 — Certificate Expiry Tracking: Implementation Report

Status: **implemented and verified, awaiting approval.** Nothing has been committed, pushed or
deployed. No AWS resource was created or changed, and EventBridge was not configured. Stage 11.9
has not been started.

Date: 2026-12-06. HEAD: `7fce8b6` (unchanged). Migration added:
`drizzle/0032_certificate_expiry.sql` (the journal's next number after 0031).

---

## 1. Architecture and design decisions

| Question                       | Decision                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where is the state calculated? | **In PostgreSQL, with the database clock** (`now()`), every time it is shown. The browser and the job never supply "now".                                                                                                                                                                                                                               |
| Store the state?               | **No.** `certificates.status` keeps only `valid` / `revoked` (Stage 11.6). "Expired" and "expiring soon" are calculated, so they can never go stale or contradict the expiry date.                                                                                                                                                                      |
| Persistent flags?              | **Yes, but only as a processing record** (`certificate_expiry_flags`): which threshold the scheduled job has already handled for each certificate. They make repeated runs safe (no duplicate flags or audit events) and give the future notification work something to build on. They are **never** used to decide what a certificate's state is (§5). |
| Who sees the lists?            | Owner, admin and coordinator (`certificates:issue`, the managers who issue and download any certificate). **Assessors do not**; they keep their existing Stage 11.6 view of a single enrollment's certificates.                                                                                                                                         |
| The job                        | A standalone Lambda module (`src/lambda/certificate-expiry.ts`) in the existing Stage 9.7 style. The logic is independent of AWS and testable; the database decides and writes. Deployment and scheduling are deferred to Stage 9.8.                                                                                                                    |

The existing design was kept: no new storage, the authentication and role model unchanged, and
issuance, PDF, download and verification untouched. The public verification page still shows
Valid / Expired / Revoked, because "expiring soon" is still valid.

## 2. Expiry calculation and exact boundaries

`expires_at` is a `timestamptz`, an exact instant. Stage 11.6 computes it as the issue instant plus
the programme's validity in UTC calendar months. All Stage 11.8 durations are **exact 24-hour
days measured between instants**, so the results are the same in every time zone and across
daylight-saving changes (tested in UTC, New York, Auckland, Kolkata and London).

| Rule                 | Exact definition                                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No expiry date       | Never expires, never "expiring soon", no days remaining.                                                                                                                                                                              |
| Expired              | At the instant `expires_at <= now()` (unchanged from 0030). A certificate expiring at 10:00:00 UTC is valid at 09:59:59 and expired at 10:00:00.                                                                                      |
| Days remaining       | `ceil((expires_at − now) / 24 h)`. Not yet expired gives 1, 2, …; one second left counts as 1 day. Expired gives 0 (expired less than a day ago), −1, −2, ….                                                                          |
| Expiring-soon window | **One** window per certificate, the narrowest that applies: **30** if `0 < expires_at − now ≤ 30 days` (1–30 days remaining); **60** if more than 30 and at most 60 days (31–60); **90** if more than 60 and at most 90 days (61–90). |
| Precedence           | revoked > expired > expiring soon > valid. A revoked certificate is never valid or expiring; an expired one is never expiring.                                                                                                        |

**Displayed states:** each certificate shows exactly one badge.

- **Valid:** valid, with no window.
- **Expiring soon:** valid, with a window.
- **Expired.**
- **Revoked.**

**No contradictory states:** a certificate 20 days from expiry is in window 30 only. The staff
lists "within 30 / 60 / 90 days" are **cumulative filters**, so "within 60" also lists it; the row
still shows its single badge and "Expires in 20 days".

**Database functions** (app may execute):

- `app.certificate_days_remaining(expires_at)`;
- `app.certificate_expiry_window(status, expires_at)`;
- the existing `app.certificate_state(status, expires_at)`.

Learner and staff certificate views (`listEnrollmentCertificates`, `listMyCertificates`) now return
`expiryWindow` and `daysRemaining` from these functions.

## 3. Database changes (migration 0032)

Generated by drizzle-kit, followed by a hand-written section (the same pattern as 0030 and 0031).
Migrations 0000–0031 are unchanged; the migration checker confirms this. Existing certificates and
their snapshots are untouched: no existing table was altered.

- **New enum `certificate_expiry_flag`:** `expiring_90` < `expiring_60` < `expiring_30` <
  `expired`. This order is used for "this or a later threshold".
- **New table `certificate_expiry_flags`:**
  - Columns: `certificate_id`, `organization_id`, `flag`, `expires_at` (copied when flagged),
    `days_remaining`, `flagged_at`.
  - **Primary key `(certificate_id, flag)`:** each threshold at most once per certificate.
  - **Composite FK `(organization_id, certificate_id)` → `certificates(organization_id, id)`,
    ON DELETE CASCADE:** a flag always belongs to its certificate's organisation.
  - **CHECK `certificate_expiry_flags_days`:** the flag must match its days (expired ≤ 0, 30 →
    1–30, 60 → 31–60, 90 → 61–90), so a flag can never contradict the numbers it was raised with.
  - Index `certificate_expiry_flags_organization_idx`.
- **Privileges:**
  - The app role has **no** privilege on the table.
  - The helper role has SELECT and INSERT only (no UPDATE or DELETE).
  - RLS is enabled and forced, with only `rls_helper_all`.
- **Trusted functions** (owner `credentialtrack_rls`, SECURITY DEFINER,
  `search_path = pg_catalog`, `REVOKE ALL FROM PUBLIC`, EXECUTE to the app role):

| Function                                                  | Purpose                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `certificate_days_remaining`, `certificate_expiry_window` | The calculation (§2).                                                          |
| `certificate_expiry_summary(org)`                         | Counts: active, no expiry, within 30 / 60 / 90 (cumulative), expired, revoked. |
| `certificate_expiry_list(org, filter, limit, offset)`     | One page of a list, with `total_count`.                                        |
| `flag_certificate_expiry(batch_size)`                     | The job's step (§5). Returns counts only.                                      |

**Access rules for the summary and list functions:**

- Only for the session's organisation and a signed-in user. Anything else returns no rows.
- Owner, admin and coordinator only. Other roles get error 42501.
- Invalid filters or pages get error 22023.
- They never return the verification code or the revocation reason.

**Defect found and fixed during testing:** `programs.name` is `citext`, but the list function
declared `text`, which raised error 42804. Migration 0032 was corrected (`p.name::text`) before
anything relied on it; it is new and unreleased (only 0000–0031 are frozen). The local test
database, which already had the first version applied, got only the corrected function, via
`CREATE OR REPLACE` with the same owner and grants. The fresh PostgreSQL 17 run (§10) applies the
corrected file from scratch.

## 4. Staff list functionality

**Page:** `/org/[slug]/certificates`, linked as "Certificates" in the org navigation for owner,
admin and coordinator.

- The page checks `certificates:issue`; the database checks the role and organisation again.
- **Tabs, each with its count:** Within 30 days · Within 60 days · Within 90 days · Expired ·
  Revoked · No expiry date.
- **Sorting:** expiring lists soonest first; expired most recently expired first; revoked most
  recently revoked first; no expiry newest first.
- **Each row shows:**
  - the holder's name, certificate title, programme and certificate number;
  - the state badge;
  - the issue date;
  - "Expires in N days (date)", "Expired N days ago (date)" or "Never expires";
  - the revocation date when revoked;
  - links to the learner's progress page and the PDF download.
- **Database pagination:** 25 per page, LIMIT/OFFSET in PostgreSQL, "Page X of Y · N
  certificates", Previous/Next links.
  - The summary and the page come from one REPEATABLE READ, read-only snapshot, so the counts
    and rows agree.
- **Validation:** an invalid filter or page falls back to the default list with a message and
  never reaches the database.
- **Empty states:** a specific message per list, and "There is nothing on this page" past the end.
- **Mobile and dark mode:** stacked cards (no wide table) that wrap on narrow screens, and dark
  classes for every badge and control.
- **Reused patterns:** OrgNav, Section, listClass, the Stage 10.8 query-string and pagination
  approach, and the Stage 11.7 download links.
- The learner (My progress) and staff (learner progress) certificate lists now show the same four
  badges and days remaining.

## 5. Expiry-flagging implementation

`app.flag_certificate_expiry(batch_size)`, with a batch size of 1–1000:

1. **Candidates:** valid certificates with an expiry within 90 days (or already expired), across
   all organisations, soonest first, up to the batch size.
2. **The flag:** the certificate's **current** (narrowest) threshold, and only if neither that nor
   a later threshold is flagged yet.
   - A certificate first seen 20 days before expiry gets `expiring_30` only, not 90 and 60 as
     well.
   - One first seen after expiry gets `expired` only.
   - Normal progression: `expiring_90` → `expiring_60` → `expiring_30` → `expired`, each at most
     once.
3. **Locking:** candidate rows are locked `FOR SHARE … SKIP LOCKED`. A certificate being changed
   at that moment (for example, revoked) is skipped and picked up by the next run.
4. **Write:** `INSERT … ON CONFLICT (certificate_id, flag) DO NOTHING RETURNING`, and **in the
   same statement** one audit event per row actually inserted.
   - Audit actions are `certificate.expiring_soon` (window 30/60/90) and `certificate.expired`.
   - The actor is NULL (system); the organisation is the certificate's own.
   - Details: certificateId, certificateNumber, flag, expiresAt, daysRemaining. **Never the
     verification code.**
5. **Return value:** counts only (flagged, expiring_90, expiring_60, expiring_30, expired).

**Guarantees:**

| Requirement                            | How                                                                                                                                                                                                                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idempotent / no duplicates             | Primary key + ON CONFLICT DO NOTHING; the audit event only for inserted rows. Tested with repeated and overlapping runs.                                                                                                                                                                            |
| Flags can't contradict the expiry date | `expires_at` never changes (certificates_guard), and the CHECK ties each flag to its days.                                                                                                                                                                                                          |
| Revoked stays revoked                  | Revoked certificates are never flagged. Flags never change `certificates`. A certificate revoked after an early flag keeps that flag as history and is never flagged again.                                                                                                                         |
| No flag without its audit event        | One statement: if the audit insert fails, the batch's flags roll back (tested with a failing audit trigger).                                                                                                                                                                                        |
| Tenant isolation                       | Each flag and audit event is written to the certificate's own organisation (composite FK; tested with two organisations). The function returns no ids or names.                                                                                                                                     |
| Stale flags                            | There is nothing to correct. A flag records that a fixed threshold of a fixed instant was processed, and no screen reads flags to decide a state. If a future stage ever allowed changing an expiry date, it would need to clear later flags in the same transaction; this is noted for that stage. |

## 6. Lambda architecture

`src/lambda/certificate-expiry.ts`, in the same style as the Stage 9.7 file processor: plain
TypeScript with injected dependencies and no AWS SDK.

- **`runExpiryFlagging(store, log, options)`:** the business logic, independent of AWS and pg. It
  calls `store.flagBatch(batchSize)` until a batch is not full.
  - Defaults: batch 500, at most 100 batches per run.
  - It will not start a batch with less than 15 seconds of Lambda time left (it uses
    `context.getRemainingTimeInMillis`).
  - It returns a summary: status complete/incomplete, the reason it stopped
    (done / max-batches / time / error), the number of batches, and totals.
- **`createPgExpiryStore(pool)`:** each batch is one statement (one READ COMMITTED transaction),
  and the result row is validated (the counts must add up).
- **`createHandler(deps)` / `handler`:** the Lambda entry point.
  - One pg pool per container: one connection, 5 s connect timeout, 60 s statement timeout,
    application name `credentialtrack-expiry-job`.
  - It connects with `DATABASE_URL` as the application role.
  - The event content is ignored.
- **Failures:**
  - A missing `DATABASE_URL` gives a clear configuration error.
  - A failed batch (connection failure, statement error) is logged and thrown as `ExpiryRunError`
    carrying what was already committed. The invocation fails and Lambda/EventBridge retries;
    committed batches stay, the failed batch rolled back entirely, and the next run continues.
- **Logging:** structured JSON lines (level, time, msg, counts).
  - Errors are logged by **name and code only**, never the message (pg messages can contain
    hosts or users).
  - Never certificate numbers, codes, names, ids, the database URL or storage keys (tested).
- **Deferred to Stage 9.8:**
  - packaging and deployment;
  - the EventBridge schedule (suggested: daily);
  - IAM, the VPC and production credentials (Secrets Manager);
  - optionally a dedicated database role for the job instead of the app role.

## 7. Local Lambda testing

The job was tested without AWS:

- **Unit tests** (`tests/lambda/certificate-expiry.test.ts`) use a fake store.
- **Database tests** (`tests/db/certificate-expiry.test.ts`) run the real pg store and handler
  against the local test database.

Time is controlled with the **database clock**: fixtures are placed relative to `now()`, and the
exact-boundary checks run inside one transaction where `now()` is fixed. There are no sleeps.

| Scenario                                                          | Covered by                                                                                                                                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expiring within 30 / 60 / 90 days                                 | flagging test (80 / 50 / 20 days → 90 / 60 / 30)                                                                                                                          |
| Already expired                                                   | flagging, and the late-first-look test (−100 days → `expired` only)                                                                                                       |
| No expiry; revoked (valid-dated and expired)                      | flagging test: never flagged                                                                                                                                              |
| Boundary dates                                                    | fixed-time test: +720 h → 30 (30 days); +720 h + 1 s → 60 (31); +2160 h → 90; +2160 h + 1 s → none; at now → expired (0). Calculation tests at ±1 s around each boundary. |
| Repeated invocation                                               | 3 extra runs: 0 new flags, still one audit event each                                                                                                                     |
| Overlapping invocations                                           | 3 parallel runs + 1: exactly 30 flags and 30 audit events for 30 certificates                                                                                             |
| Empty result set                                                  | complete, 1 batch, all counts zero                                                                                                                                        |
| Database connection failure                                       | unreachable server: `ExpiryRunError`, logs contain no password, host or URL                                                                                               |
| Partial failure                                                   | batch 2 fails: batch 1's 5 flags stay; the retry completes with no duplicates                                                                                             |
| Statement failure                                                 | failing audit insert: the whole batch rolls back (no flag without an audit event)                                                                                         |
| Multiple organisations                                            | flags and audit events in each certificate's own organisation                                                                                                             |
| Large result sets and batching                                    | 230 certificates, batch 50: the limit of 2 batches stops at 100 ("incomplete"); the next run finishes; flags = audit events = expected                                    |
| Time budget, batch limit, invalid options, missing `DATABASE_URL` | unit tests                                                                                                                                                                |

## 8. Security and tenant isolation

- Forced RLS on the new table; zero app-role privileges; the helper role insert-only.
- All 5 new functions are helper-role owned, SECURITY DEFINER, `search_path = pg_catalog`, with no
  PUBLIC EXECUTE.
- **Lists:** the session's organisation only. Another organisation's owner, a missing session,
  assessors and learners get nothing (or 42501). Tested.
- **Verification codes:** never in lists, flags, audit events or Lambda logs. Tests search the
  output for every code.
- **Permissions:** existing ones were not widened. Assessors gained nothing; the permission-matrix
  test now names the new page's roles explicitly (`certificateExpiry: owner, admin,
coordinator`).
- **Job execution rights:** `flag_certificate_expiry` is executable by the application role,
  because the Lambda connects as it.
  - Its only input is a bounded batch size.
  - It can only record true, idempotent facts.
  - It returns counts only.
  - A dedicated job role is a Stage 9.8 option.

## 9. Files created and modified (Stage 11.8)

### Created

- `drizzle/0032_certificate_expiry.sql`
- `drizzle/meta/0032_snapshot.json`
- `src/server/training/certificate-expiry.ts`: lists, summary and query parsing.
- `src/lambda/certificate-expiry.ts`: the scheduled job.
- `src/app/org/[slug]/certificates/page.tsx`: the staff expiry page.
- `tests/db/certificate-expiry.test.ts`
- `tests/lambda/certificate-expiry.test.ts`
- `tests/training/certificate-expiry.test.ts`
- `docs/stage-11.8-implementation-report.md`

### Modified

- `drizzle/meta/_journal.json`: the 0032 entry.
- `src/server/db/schema.ts`: the flag enum and table.
- `src/server/training/certificates.ts`: views gain `expiryWindow` and `daysRemaining`.
- `src/app/org/[slug]/_training/certificate-format.ts`: display state, wording, tabs and links.
- `src/app/org/[slug]/_training/certificate-ui.tsx`: four-state badge (`StateBadge`) and days
  remaining.
- `src/components/org-nav.tsx`: "Certificates" for managers.
- `src/server/training/ui-permissions.ts`: `certificateExpiry: "certificates:issue"`.
- `tests/orgs/training-permissions.test.ts`: the new page's roles.
- `tests/db/schema-integrity.test.ts`: the new table in both lists; FK count 58 → 59.

## 10. Test results

All runs below used the local test database (`credentialtrack_test`), except the fresh PostgreSQL 17
run.

| Run                                                                                                 | Result                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/db/certificate-expiry.test.ts` (new: structure, calculation, lists, flagging, job)           | **27 / 27 passed**                                                                                                                                                                                                         |
| `tests/lambda/certificate-expiry.test.ts` (new: job logic, fake store)                              | **13 / 13 passed**                                                                                                                                                                                                         |
| `tests/training/certificate-expiry.test.ts` (new: wording, query parsing, mapping, navigation)      | **9 / 9 passed**                                                                                                                                                                                                           |
| Focused set (the three above + `schema-integrity` + `training-permissions`)                         | **5 files / 120 tests passed**                                                                                                                                                                                             |
| Stage 11.6/11.7 certificate DB tests after 0032                                                     | 59 / 59 passed                                                                                                                                                                                                             |
| **Full suite** (`REQUIRE_DATABASE_TESTS=1 npx vitest run --maxWorkers=1`)                           | **119 files / 2,114 tests passed, 0 failed** (Stage 11.7: 116 / 2,064)                                                                                                                                                     |
| **Fresh PostgreSQL 17** (`postgres:17`, 17.12, RDS-like non-superuser master, `deploy-migrate.mts`) | **33 / 33 migrations** (0000 → 0032), exit 0                                                                                                                                                                               |
| Function bodies on the fresh database                                                               | **all 49 checked functions MATCH** their last definition in the migration files (including the 5 new ones); owner `credentialtrack_rls`, definer, `search_path=pg_catalog`                                                 |
| Security checks on the fresh database                                                               | **PASSED**: 23 / 23 tables RLS enabled and forced; 86 / 86 SECURITY DEFINER functions correct; expected app EXECUTE for the new functions; no app-role privileges on `certificate_documents` or `certificate_expiry_flags` |
| Database tests against the fresh database                                                           | **53 files / 1,065 tests passed**. The fresh database recorded 9,176 transactions (confirming it was used); the container was then removed.                                                                                |
| Drift                                                                                               | `drizzle-kit generate`: "No schema changes"; `drizzle-kit check`: "Everything's fine"; `db:check:migrations`: "Migration checks passed (history, drift, append-only)", existing migrations unchanged                       |
| Type check (`npm run typecheck`)                                                                    | **0 errors**                                                                                                                                                                                                               |
| Prettier (`prettier --check .`)                                                                     | **all files formatted**                                                                                                                                                                                                    |
| ESLint                                                                                              | **0 errors**; 2 warnings, both already present (`_e` in `progress.ts`)                                                                                                                                                     |

**Changes to existing tests** (from the schema change; none weakened):

- `schema-integrity` lists the new table and counts 59 foreign keys (+1).
- `training-permissions` adds the new page with exactly owner, admin and coordinator.

**Issues found by the new tests and fixed:**

- The citext defect (§3).
- Three test-fixture mistakes:
  - a parameter type;
  - alphabetical instead of enum ordering;
  - one cleanup missing an organisation.

  Leftover fixture rows from that failed run were deleted from the local **test** database only.

## 11. Build result

- `npm run build` with the **normal** configuration (project database stopped to free memory): **exit 0**. "Compiled successfully", 44 / 44 pages generated.
- The low-memory workaround was **not** needed. `next.config.ts` was not touched; its SHA-256 is unchanged (`32f12b85…7f6b4d`).
- New route in the build output: `◐ /org/[slug]/certificates` (static outline; the list is rendered per request).

## 12. Dependency changes

None. No package was installed, upgraded or removed. The Lambda uses `pg`, which is already a
dependency. The pre-existing convex/ws advisory (Stage 11.7 report §2) is unchanged.

## 13. Manual browser checks (Stage 11.8): NOT PERFORMED

These need a person with a browser and test data; none has been performed. The database fixtures
from the tests show what to prepare. Expiring and expired certificates need dates prepared by a
developer, since real issuance always starts a fresh validity period.

| #   | Check                | Steps                                                                                                                                                      | Status        |
| --- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1   | Valid display        | Learner and staff pages: a certificate expiring in more than 90 days shows a green "Valid" badge and "Expires YYYY-MM-DD".                                 | NOT PERFORMED |
| 2   | Expiring soon        | A certificate 20 days from expiry shows an amber "Expiring soon" badge and "Expires in 20 days (date)", on My progress and the staff progress page.        | NOT PERFORMED |
| 3   | Expired              | A certificate past its expiry shows an orange "Expired" badge and "Expired N days ago (date)".                                                             | NOT PERFORMED |
| 4   | 30-day list          | Certificates → "Within 30 days": only certificates expiring within 30 days, soonest first, correct count.                                                  | NOT PERFORMED |
| 5   | 60-day list          | "Within 60 days" includes the 30-day ones plus 31–60 days.                                                                                                 | NOT PERFORMED |
| 6   | 90-day list          | "Within 90 days" includes everything up to 90 days; with more than 25, the Next/Previous links work.                                                       | NOT PERFORMED |
| 7   | Staff permissions    | Owner/admin/coordinator see "Certificates" in the navigation. An assessor and a learner don't, and opening `/org/{slug}/certificates` directly is refused. | NOT PERFORMED |
| 8   | Dark mode            | All badges, tabs and links are readable in dark mode.                                                                                                      | NOT PERFORMED |
| 9   | Narrow mobile screen | At about 360 px wide, tabs wrap, cards stack, and long names and numbers wrap without horizontal scrolling.                                                | NOT PERFORMED |

**Outstanding from earlier stages (status unchanged):**

- Stage 11.6: 7 manual browser checks, **BLOCKED** (see the Stage 11.6 report, Section 17).
- Stage 11.7: 6 manual browser checks, **BLOCKED / not yet performed** (see the Stage 11.7 report,
  §17).

## 14. Known limitations

1. **No notifications yet.** Flags and audit events record the thresholds, but nothing is emailed;
   notifications are a later stage.
2. **The job is not deployed or scheduled** (Stage 9.8). Until then, flags are only written when
   the job is run manually. The **screens do not depend on it**: they always calculate the state
   live.
3. **Job role.** The job uses the application role; a dedicated least-privilege role is a Stage
   9.8 decision.
4. **Day counts are exact 24-hour periods** from now, not calendar days in the viewer's time zone.
   A certificate expiring tomorrow morning may show "Expires in 1 day" in the evening. The page
   states that days are 24-hour days.
5. **Pagination uses LIMIT/OFFSET**, capped at an offset of 100,000 rows. That is fine for the
   expected sizes; keyset pagination would be needed for far larger organisations.
6. **No expiry-date changes.** If a future stage allows changing an expiry date or reinstating a
   certificate, it must also handle the flags (see §5).
7. **Revoked and expired fixtures in tests are prepared by the test administrator**, because the
   revocation feature is not built yet.

## 15. Git status

Nothing committed, staged, pushed or deployed. All Stage 11.2–11.7 work is preserved. See the final
`git status` in the handover message.
