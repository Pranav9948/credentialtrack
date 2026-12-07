# Stage 12.2 — Report Data in the Database (Migration 0035): Implementation Report

Date: 2026-12-06. Status: **implemented and tested; UNCOMMITTED; waiting for approval.**
Design: [docs/stage-12-design.md](stage-12-design.md) (sections 4–9 and 21, approved).

## 1. Summary

Stage 12.2 adds the report data layer for Stage 12. It is one forward-only migration,
`drizzle/0035_report_functions.sql`, with **seven report functions** that the application may
call, plus **one private helper function** that it may not call. It also adds one test file,
`tests/db/reports.test.ts` (36 tests).

- PostgreSQL does all filtering, sorting, counting and paging. The server never loads all rows.
- Eligibility comes **only** from the existing `app.evaluate_eligibility`, called once per
  enrollment. Certificate state comes only from `app.certificate_state` and the existing
  expiry-window and days-remaining functions. Approved hours count status `approved` only.
  "Completed" means enrollment status `completed`.
- Owner, admin and coordinator may run the staff reports. Assessors and learners are refused
  (`42501`). A learner gets only their own enrollments, through `app.my_report`.
- No tables, columns, indexes, policies or table privileges were added. No existing function
  was changed. No UI, API routes, CSV, export jobs or packages were added.
- All gates pass:
  - focused tests: 36/36;
  - full suite: 3 parallel runs and 1 sequential run, 2,273/2,273 each;
  - fresh PostgreSQL 17.12: 36 migrations, 1,161 database tests, 63 functions match, security
    checks pass;
  - Prettier, TypeScript, ESLint and the drift checks.

Two real problems were found and fixed during testing (sections 10 and 11):

- **Validation order:** the certificate report checked the role before validating the filters.
- **Speed:** a performance problem at 5,000 enrollments, including a plan-cache slowdown.

## 2. Migration 0035 details

| Item           | Value                                                                                                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File           | `drizzle/0035_report_functions.sql` (774 lines)                                                                                                                               |
| Journal        | `drizzle/meta/_journal.json`: new entry idx 35, tag `0035_report_functions` (made with `drizzle-kit generate --custom --name=report_functions`)                               |
| Snapshot       | `drizzle/meta/0035_snapshot.json`: `prevId` = 0034's id. The schema content is identical to 0034 (checked as JSON with key order ignored). There is no schema change.         |
| Owner          | Functions are created under `SET ROLE credentialtrack_rls` … `RESET ROLE`, as in 0034                                                                                         |
| Privileges     | `REVOKE ALL … FROM PUBLIC` on all 8 functions. `GRANT EXECUTE … TO credentialtrack_app` on the 7 report functions only, which is the only `GRANT` statement in the file.      |
| Settings       | All 8 functions: `SECURITY DEFINER`, `STABLE`, `SET search_path = pg_catalog`. The 6 PL/pgSQL functions also have `SET plan_cache_mode = force_custom_plan` (see section 11). |
| Old migrations | 0000–0034 unchanged (`git diff` empty; `npm run db:check:migrations`: "existing migrations are unchanged")                                                                    |

## 3. Functions created

| Function                      | Language | Who can call it                                                   | Purpose                              |
| ----------------------------- | -------- | ----------------------------------------------------------------- | ------------------------------------ |
| `app.report_completion`       | PL/pgSQL | App role; managers only                                           | A. Organization completion           |
| `app.report_cohorts`          | PL/pgSQL | App role; managers only                                           | B. Cohort report                     |
| `app.report_learners`         | PL/pgSQL | App role; managers only                                           | C. Learner progress (per enrollment) |
| `app.report_hours_summary`    | PL/pgSQL | App role; managers only                                           | D1. Hours by enrollment × category   |
| `app.report_hours_entries`    | PL/pgSQL | App role; managers only                                           | D2. Individual hour entries          |
| `app.report_certificates`     | PL/pgSQL | App role; managers only                                           | E. Certificate report                |
| `app.my_report`               | SQL      | App role; the learner's own enrollments only                      | Learner's own report                 |
| `app.report_enrollment_facts` | SQL      | **Not** the app role. Only the functions above call it, as owner. | Private helper: facts per enrollment |

"Managers" means owner, admin and coordinator, the roles with the existing `reports:view`
permission.

**Names compared with design §21:** all seven names are exactly as designed.

- `report_enrollment_facts` is an extra private helper, so that the learner report and
  `my_report` share one implementation.
- **Proposed names for the follow-up export work (not created):** a worker-only page limit of
  1,000 (design §6/§21) is deferred to the export stage, as you decided (maximum 100 rows per
  page).

## 4. Function signatures

```sql
app.report_completion(p_org_id uuid, p_program_id uuid, p_cohort_id uuid)
app.report_cohorts(p_org_id uuid, p_program_id uuid, p_cohort_id uuid, p_cohort_status text,
                   p_sort text, p_limit integer, p_offset integer)
app.report_learners(p_org_id uuid, p_program_id uuid, p_cohort_id uuid, p_learner text,
                    p_enrollment_status text, p_assessment_status text, p_eligibility text,
                    p_certificate_status text, p_sort text, p_limit integer, p_offset integer)
app.report_hours_summary(p_org_id uuid, p_program_id uuid, p_cohort_id uuid, p_learner text,
                         p_category text, p_sort text, p_limit integer, p_offset integer)
app.report_hours_entries(p_org_id uuid, p_program_id uuid, p_cohort_id uuid, p_learner text,
                         p_category text, p_status text, p_submitted_from date,
                         p_submitted_to date, p_approved_from date, p_approved_to date,
                         p_sort text, p_limit integer, p_offset integer)
app.report_certificates(p_org_id uuid, p_status text, p_program_id uuid, p_learner text,
                        p_number text, p_issued_from date, p_issued_to date,
                        p_expires_from date, p_expires_to date, p_sort text,
                        p_limit integer, p_offset integer)   -- same arguments as certificate_register
app.my_report(p_org_id uuid)
app.report_enrollment_facts(p_org_id uuid, p_enrollment_ids uuid[])   -- private
```

**Returned shape:**

- Statuses and enums are returned as `text`.
- Dates are `date` values, the UTC calendar day.
- Instants are `timestamptz`.
- Counts are `integer`, except `approved_minutes_total` in the cohort report, which is `bigint`.
- Every paged function returns `total_count`, the number of matching rows before paging.

**Ids returned:** `enrollment_id`, `program_id`, `cohort_id`, `certificate_id` and
`hour_entry_id`, for dashboard links only. They are never user ids, and the export stage must
leave them out.

## 5. Organization completion report

`app.report_completion` returns one `summary` row for the scope, then one `program` row per
program in scope, ordered by program name. Programs with no enrollments show zeros.
Columns: `row_kind`, `organization_name`, `program_id`, `program_name`, `program_status`,
`total_learners` (distinct users), `total_enrollments`, `active_enrollments`,
`completed_enrollments`, `withdrawn_enrollments`, `eligible_enrollments`, `eligible_learners`,
`certificate_holders` (distinct learners with a certificate whose state is `valid`),
`certificates_valid`, `certificates_expired`, `certificates_revoked`, `completion_percent`,
`generated_at`.

- `completion_percent = floor(100 × completed / (enrollments − withdrawn))`. It is NULL when
  that denominator is 0.
- Scope: the whole organization, or one program and/or one cohort. A cohort that doesn't belong
  to the chosen program gives an empty scope (the summary is all zeros).
- Certificates are those of the enrollments in scope.

## 6. Cohort report

`app.report_cohorts` returns one row per cohort. Statuses: `all`, `planned`, `active`,
`completed`, `cancelled`. Sorts: `start_desc`, `name_asc`, `program_asc`.

- **Columns:**
  - cohort details and program;
  - `total_learners`, and `active_learners` / `completed_learners` / `withdrawn_learners`
    (counted by enrollment status);
  - `requirements_total` (active requirements of the program);
  - `avg_requirements_met` (numeric, 1 decimal, over **non-withdrawn** enrollments; NULL if there
    are none);
  - `approved_minutes_total` (approved entries of every enrollment in the cohort, including the
    history of withdrawn ones);
  - `assessments_required`;
  - `assessment_passes` (required assessments passed, summed over non-withdrawn enrollments);
  - `eligible_learners`;
  - the three certificate counts.
- **Performance:** the page is chosen first, from cohort columns only. Statistics are worked out
  only for the cohorts on that page.

## 7. Learner progress report

`app.report_learners` returns one row per **enrollment**.

**Columns (design §5C):**

- learner and course: `learner_name`, `learner_email`, `program_name`, `cohort_name`;
- enrollment: `enrollment_status`, `enrolled_on`, `completed_on`, `withdrawn_on`,
  `withdrawal_reason` (never the note);
- hours: `required_minutes` (from the `min_hours` requirement; NULL if there is none),
  `approved_minutes`, `pending_minutes` (status `submitted`);
- progress: `requirements_met`, `requirements_total`, `assessments_passed`,
  `assessments_required`, `assessment_status` (`none_required` / `passed_all` / `in_progress`),
  `eligibility_status` (the `reason` from `evaluate_eligibility`);
- certificate: `certificate_number`, `certificate_status` (`none` / `valid` / `expired` /
  `revoked`, from the enrollment's **latest** certificate), `certificate_expires_on`.

**Learner name and email** follow the existing screens (users RLS, `app.shares_current_org`).
They are shown while the learner has a membership row in the organization. Once the person has
left, both are NULL (the UI can show "(former member)"), and the learner search can't find them.

## 8. Training hours report

- **`app.report_hours_summary`** returns one row per enrollment × category, only for categories
  that have entries.
  - Columns:
    - `submitted_minutes`: every status except `withdrawn`;
    - `approved_minutes`: `approved` only;
    - `pending_minutes`: `submitted`;
    - `rejected_minutes`;
    - `withdrawn_minutes`;
    - `revoked_minutes`.
  - `withdrawn_minutes` is included because design §4 lists withdrawn minutes; the §5D table did
    not. Revoked minutes never count as approved.
  - Sorts: `learner_asc`, `program_asc`, `approved_desc`.
- **`app.report_hours_entries`** returns one row per hour entry.
  - Columns: learner, program, cohort, `activity_date`, `category`, `minutes`, `status`,
    `submitted_at` (`created_at`), `reviewed_at`, `reviewer_name`, `revoked_at`.
  - `reviewer_name` is NULL when nobody has reviewed the entry, or when the reviewer is no longer
    a member (the same "(former member)" rule).
  - **Never returned:** description, review note, revocation reason.
  - Sorts: `activity_desc`, `submitted_desc`, `learner_asc`.

## 9. Certificate report

`app.report_certificates` **wraps the existing `app.certificate_register`** using
`WITH ORDINALITY`, so its filters, order and total are exactly the register's. There is no
second implementation.

- **Added:** `learner_email` (same membership rule as above) and one combined `status`: `valid`,
  `expiring_30`, `expiring_60`, `expiring_90`, `expired` or `revoked`.
- **Dates:** `issued_on`, `expires_on` and `revoked_on` (UTC dates).
- **Days remaining:** `days_remaining` is NULL for revoked certificates.
- **Holder name:** the register's `holder_name`, unchanged (existing Stage 11 behaviour).
- **Never returned:** verification code, revocation reason, snapshot.

## 10. Filtering and sorting

- Every filter value is checked against a fixed list. An unknown or NULL value raises `22023`.
- Limits:
  - search text: at most 100 characters;
  - certificate number: at most 40 characters.
- A date range whose "from" is after its "to" raises `22023`.
- **Validation happens before any session or role check.** The same invalid input gets `22023`
  for an owner, a learner or no session at all, so it never depends on who is asking. **Defect
  found and fixed:** `report_certificates` checked the role first, so a learner got `42501` for
  an invalid filter. It now lets the register validate first.
- **Text search** is a literal, case-insensitive "contains" match on name or email. `%`, `_` and
  `\` are escaped (as in 0034), so `%` matches nothing and `ben_` matches only "Ben_Learner".
  Blank text means no filter.
- **Dates are whole UTC days:** "from" means `>=` 00:00 UTC that day; "to" means before 00:00 UTC
  the next day. They were tested at the exact boundary (23:59:59.999 / 00:00:00) under three
  session time zones: UTC, Pacific/Kiritimati (+14) and America/Adak (−10).
- **Approval date range:** only `approved` entries can match. A revoked entry, which keeps its
  old approval time, and a rejected entry never match.
- **Program and cohort ids** from another organization, or unknown ids, give exactly the same
  result as an id with no data (tested as identical).
- **Sorting:** every sort ends with names and then an id as tie-breakers, so the order is always
  stable.

## 11. Pagination

- `p_limit` must be 1–100 and `p_offset` 0–100,000; anything else raises `22023`. A limit of 100
  and an offset of 100,000 (empty page) are accepted.
- `total_count` comes from a window count. A page past the end returns no rows (as in 11.10).
- **Paging over ties:** 230 learners with identical names and identical dates were paged as
  100 + 100 + 30 for every sort, with no duplicates and no gaps. The same was checked for
  230 hour entries.
- **Learner report: page first.** If the request has no eligibility, assessment or certificate
  filter and doesn't sort by eligibility, the page is chosen from enrollment columns first, and
  only those rows (at most 100) are evaluated. Otherwise every enrollment in scope must be
  evaluated before filtering, sorting and paging, because those values only exist after
  evaluation.
- **Plan-cache defect found and fixed.** PL/pgSQL switches to a cached "generic" plan after five
  calls on the same connection. On 5,000 enrollments, the same eligibility-filtered call went
  from about 1.2 s (calls 1–5) to about 3.4 s (call 6 onwards). Pooled app connections would have
  hit this.
  - Fix: `SET plan_cache_mode = force_custom_plan` on the 6 PL/pgSQL functions, so each call is
    planned for its own filters.
  - After the fix, 8 calls in a row stayed between 1.18 and 1.32 s.

**Timings at 5,000 enrollments, 20,000 hour entries and about 1,000 certificates** (fresh
PostgreSQL 17.12, application role, median of 3 calls, page size 25):

| Call                                       | Before fixes | Final    |
| ------------------------------------------ | ------------ | -------- |
| Learner report, first / last page          | 10.9 s       | 23–52 ms |
| Learner report, name search                | 10.5 s       | 16 ms    |
| Learner report, eligibility filter or sort | 10.5 s       | 1.2 s    |
| Completion / cohort report                 | 3.0 s        | 1.2 s    |
| Hours summary / entries                    | 2.6 / 0.9 s  | 78/61 ms |
| Hours entries with a one-day date filter   | 5–22 ms      | 10 ms    |
| Certificate report                         | 8 ms         | 5 ms     |

"Before" was measured on the local test database, "final" on the fresh one. On the local test
database the final learner-report pages took 37–88 ms.

**What changed for speed:**

- one set-based facts call per page, instead of three function calls per row;
- a plain join on memberships for names, instead of a function per row;
- the learner report picks the page first when it can;
- per-call plans.

The remaining roughly 1.2 s for "all enrollments" reports is the 5,000 calls to
`evaluate_eligibility` (about 0.22 ms each, seen in `auto_explain`). This is accepted under the
"once per enrollment, no second calculation" rule.

## 12. Indexes and justification

**No new index.** `EXPLAIN (ANALYZE)` on the 5,000-enrollment data:

| Query                                          | Plan                                     | Time              |
| ---------------------------------------------- | ---------------------------------------- | ----------------- |
| Hour entries submitted on one day (org)        | Seq Scan, 20,000 rows, Sort              | 1.3 ms            |
| Approved hour entries on one day (org)         | Seq Scan, 20,000 rows, Sort              | 1.1 ms            |
| Enrollments of the org with status completed   | Seq Scan, 5,000 rows                     | 0.4 ms            |
| Per-enrollment hour lookups (inside the facts) | Index Scan `hour_entries_enrollment_idx` | 0.003 ms per loop |

The candidate indexes from design §21 are therefore **not justified**:

- `hour_entries (organization_id, created_at)`;
- `hour_entries (organization_id, reviewed_at) WHERE status = 'approved'`;
- `enrollments (organization_id, status)`.

Re-check them with production-sized data (section 21). The schema-integrity index guard is
unchanged at 54.

## 13. Authorization matrix

Every cell below is tested in `tests/db/reports.test.ts` as the real application role.

| Caller                                                                 | Staff reports (6)           | `my_report`             |
| ---------------------------------------------------------------------- | --------------------------- | ----------------------- |
| Owner / admin / coordinator of the organization                        | ✓ rows                      | no rows (not a learner) |
| Assessor                                                               | `42501`                     | no rows                 |
| Learner                                                                | `42501`                     | ✓ own enrollments only  |
| Signed-in user with no membership                                      | `42501`                     | no rows                 |
| No session / user but no org / org but no user                         | no rows                     | no rows                 |
| Another organization's id, an unknown id, or a NULL id                 | no rows (no existence leak) | no rows                 |
| Owner of organization B asking for organization R                      | no rows                     | —                       |
| Former learner (membership row removed)                                | —                           | no rows                 |
| App role calling the private helper `report_enrollment_facts` directly | `42501` permission denied   |                         |

- **Organization id:** an id passed by the browser is never trusted on its own. Every function
  requires `p_org_id = app.current_org_id()` and a user in the session.
- **Learners:** `my_report` also requires the enrollment to be the user's own and allowed by
  `app.learner_can_view_hours`, the same rule as their hours, progress and certificates.

## 14. Tenant isolation results

- Three organizations: R (fixed data), B (the other tenant), L (230 learners).
- No R report ever contains B's rows. B's hour entry id never appears in R's results.
- Passing B's program or cohort id while signed into R gives the same result as an unknown id:
  completion gives the all-zero summary, and the other reports give no rows.
- In the certificate report, B's program id gives no rows.
- A learner of B can't see R's enrollments through `my_report`. Neither can R's learner while
  naming B.

## 15. Existing-screen calculation comparisons

For every enrollment in organization R, the learner report row is checked against the existing
sources:

| Report value                                | Existing source                                                    | Result      |
| ------------------------------------------- | ------------------------------------------------------------------ | ----------- |
| `eligibility_status`                        | `app.evaluate_eligibility(...).reason`                             | equal (5/5) |
| `requirements_total` / `requirements_met`   | count of requirement rows / rows with `met`                        | equal       |
| `assessments_passed`                        | `pass_assessment` rows with `met`                                  | equal       |
| `approved_minutes`                          | hours ledger `getEnrollmentHourLedger(...).totals.approvedMinutes` | equal       |
| `enrollment_status`                         | ledger enrollment status                                           | equal       |
| `certificate_status` / `certificate_number` | `app.certificate_state` of the latest certificate                  | equal       |
| Certificate report rows, order, total       | `app.certificate_register` (13 filter/sort combinations)           | identical   |

**The reports also agree with each other.** The completion totals match the learner rows:
enrollments, eligible and completed counts. The program rows add up to the summary. The approved
minutes in the cohort report, hours summary and learner report are equal, and so are the pending
minutes. The certificate counts match the certificate report.

**Regression check:** revoking an approval through the existing `app.hours_revoke_approval` (in
a rolled-back transaction) lowers approved minutes from 600 to 400, requirements met from 3 to 1,
and eligibility to `requirements_not_met`. The completion report's eligible count drops to 0.

No business rule was changed to make numbers match.

## 16. Focused test results

`tests/db/reports.test.ts`: **36 tests, 36 passed** (about 5–6 s locally).

**Coverage:**

- function security;
- the authorization matrix;
- exact values for all reports;
- private fields never returned;
- every filter, invalid input and limit;
- UTC boundaries in 3 time zones;
- stable sorting;
- paging over 230 tied rows;
- comparisons with the existing sources;
- the regression check.

**Test defects fixed while getting there** (no assertion was weakened):

- `pg` turns `date` into local-time JavaScript dates, so the test pool now reads `date` columns
  as `YYYY-MM-DD` text.
- A NULL organization id was being swapped for the default.
- `generated_at` differs between two calls, so it is left out of the equality check.
- A query had an unused parameter.
- A privilege query couldn't see column-level grants. It was replaced by a check of the
  migration text plus `has_table_privilege`.

The three paging tests have an explicit 60 s timeout. On a brand-new database without statistics
the learner paging test took 7.1 s, more than Vitest's default of 5 s. That was a timeout, not a
wrong result.

## 17. Full test suite results

Run on the local test database with the **final** migration and tests:

| Run                           | Files     | Tests         | Result | Duration |
| ----------------------------- | --------- | ------------- | ------ | -------- |
| Parallel 1                    | 125 / 125 | 2,273 / 2,273 | pass   | ~67 s    |
| Parallel 2                    | 125 / 125 | 2,273 / 2,273 | pass   |          |
| Parallel 3                    | 125 / 125 | 2,273 / 2,273 | pass   |          |
| Sequential (`--maxWorkers=1`) | 125 / 125 | 2,273 / 2,273 | pass   | 187 s    |

That is 2,237 before plus 36 new. There were no resource failures (`spawn UNKNOWN` or exit 134)
in these runs.

**Earlier interrupted run:** the very first focused run in this stage was cut short when the
computer ran out of memory and Docker stopped the database container (exit 255, no PostgreSQL
error). That was a resource failure, not a test result. It left test data with the `t122-`
prefix (3 organizations and 243 users) in `credentialtrack_test`. Before re-running, those rows
were deleted using the test's own clean-up statements; nothing else was touched.

## 18. Fresh PostgreSQL 17 results

Throwaway container `postgres:17` (17.12) on port 5545, removed afterwards. Migrations applied
with `scripts/db/deploy-migrate.mts`, using the same role setup as RDS.

| Check                                     | Result                                      |
| ----------------------------------------- | ------------------------------------------- |
| Migrations applied                        | 36 of 36; last = `0035_report_functions`    |
| Function bodies match the migration files | 63 functions MATCH (55 before + 8 new)      |
| SECURITY DEFINER functions in `app`       | 100 (92 + 8)                                |
| Security checks                           | PASSED (44 checks, 0 failures)              |
| Database tests (`tests/db`, sequential)   | 57 files, 1,161 / 1,161 passed (1,125 + 36) |
| 5,000-enrollment timings                  | section 11                                  |

## 19. RLS and trusted-function security results

- All 8 functions are owned by `credentialtrack_rls`, are `SECURITY DEFINER` with
  `search_path = pg_catalog`, and can't be run by PUBLIC.
- The app role may execute the 7 report functions but **not** the helper.
- **No table privilege, policy, table or index was added.** The test checks that the migration
  text has exactly one `GRANT`, which is `EXECUTE ON FUNCTION … TO credentialtrack_app`, and no
  `CREATE` / `ALTER` / `DROP` of tables, policies, indexes or roles. It also checks that the app
  role still has no `UPDATE`, `DELETE` or `TRUNCATE` on the report source tables.
- All tables still have RLS enabled and forced (security script).
- **Security script change (scratchpad only, not in the repository):** it required every
  definer function's settings to be exactly `search_path=pg_catalog`. It now also accepts exactly
  `search_path=pg_catalog, plan_cache_mode=force_custom_plan` and nothing else. The
  `search_path` protection is unchanged. The new functions were also added to its lists and to
  the function-comparison script.

## 20. Known limitations

1. **Some reports take about 1.2 s at 5,000 enrollments.** This applies to the completion
   report, the cohort report and the learner report when filtered or sorted by eligibility. It
   grows roughly linearly, because `evaluate_eligibility` runs once per enrollment (the approved
   rule). The dashboard (12.3/12.4) should show a loading state; large exports belong to the
   background export stage.
2. **The learner identity rule hides former members.** Their enrollments still appear, with NULL
   name and email, and a name search can't find them. This matches the existing screens.
   Exception: the certificate report keeps the register's holder name for former members
   (existing Stage 11 behaviour); only the email is hidden.
3. **`total_count` isn't returned for a page past the end** (no rows), the same as
   `certificate_register`.
4. **Some time-based values move with the clock.** `generated_at`, `days_remaining`, the
   expiring windows and the minimum-duration requirement use the database clock at the time of
   the call.
5. **Raw `pg` returns `date` columns as JavaScript `Date` in local time.** The Stage 12.3 service
   layer must read them as text (the test shows how).
6. **The worker page size of 1,000** (design §21) is not implemented. The maximum is 100, as you
   decided.

## 21. Deferred work

- **Stage 12.3 and later:** service layer, API routes, dashboard screens, CSV/PDF export, the
  `report_exports` table (0036), the background export worker and its page limit, evidence
  packs, and the ZIP package. None of this was started.
- **Indexes:** re-check the three candidate indexes with production-sized data or
  `pg_stat_statements` after go-live.
- **Faster eligibility for large organizations** (for example a cached verdict per enrollment)
  would be a separate change to the eligibility design. It needs explicit approval, because the
  rule is "no second eligibility calculation".
- Everything in `docs/application-completion-report.md` (D1–D15) is unchanged.

## 22. Changed files

| File                                       | Change                                               |
| ------------------------------------------ | ---------------------------------------------------- |
| `drizzle/0035_report_functions.sql`        | new: the migration                                   |
| `drizzle/meta/0035_snapshot.json`          | new: drizzle snapshot (no schema change)             |
| `drizzle/meta/_journal.json`               | modified: +1 entry (idx 35)                          |
| `tests/db/reports.test.ts`                 | new: 36 tests                                        |
| `docs/stage-12.2-implementation-report.md` | new: this report                                     |
| `docs/stage-12-design.md`                  | new in 12.1 (already untracked), not changed in 12.2 |

**Not changed:**

- migrations 0000–0034 and their snapshots;
- `package.json` and `package-lock.json`;
- `src/` (no UI or API);
- authentication;
- AWS, CDK and Docker files;
- `tests/db/schema-guards.ts` (no index added).

## 23. Git status

```text
## main...origin/main
 M drizzle/meta/_journal.json
?? docs/stage-12-design.md
?? docs/stage-12.2-implementation-report.md
?? drizzle/0035_report_functions.sql
?? drizzle/meta/0035_snapshot.json
?? tests/db/reports.test.ts
```

- **HEAD:** `51968b5`, the same as `origin/main`.
- **Not done:** no commit, push or deployment.
- **No dependency installed.** No AWS or production resource was touched.
- **Databases and containers:**
  - The `saas_*` containers and the development database `credentialtrack` were not touched.
  - Only `credentialtrack_test` and a throwaway container (since removed) were used.
  - The `saas_*` containers were found already stopped when the stage resumed; they were left as
    they were.

## 24. Manual checks still required

1. **Results:** run each report function as a real owner, admin and coordinator in a running
   environment. Check that the numbers look right against the existing screens: progress page,
   hours ledger and certificate register.
2. **Refusals:** check that an assessor and a learner are refused, and that a learner's
   `my_report` matches their My progress and My certificates pages.
3. **Speed:** time the completion and cohort reports on the largest real organization before
   designing the 12.3 dashboard's loading behaviour.
4. **Indexes:** repeat the `EXPLAIN` checks (section 12) on production-sized data before go-live.

None of these manual checks have been done.
