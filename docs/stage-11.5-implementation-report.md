# Stage 11.5 Implementation Report: Eligibility Engine

Status: implemented and verified. **Not committed, pushed or deployed.** Waiting for review.

Date: 2026-12-05 · Migration: `drizzle/0029_eligibility_engine.sql` (appended; 0000–0028
unchanged) · Design: `docs/stage-11-design.md` §17, decision 8.

---

## 1. Stage objective

Decide, in PostgreSQL, whether an enrollment is **eligible** for its programme's credential.
Explain the decision requirement by requirement in TypeScript, and show it on the staff and
learner screens. Prove with automated tests on real data that the explanation always agrees
with the database. No certificate is issued yet (Stage 11.6+).

## 2. Architecture and design decisions

| Layer          | Responsibility                                                                                                                                                                                                                                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **PostgreSQL** | `app.evaluate_eligibility` evaluates every active requirement and the enrollment status from database rows, and returns met / not met per requirement, the overall decision and a reason. It is **the only place that decides.**                                                                                                                           |
| **TypeScript** | `src/server/training/eligibility.ts` loads that result **in the same transaction** as the progress inputs and checks it against the existing calculator (`calculateProgress`): same requirements, same met / not met, same numbers, same overall answer. `eligibility-format.ts` turns the **database's** values into words. Neither changes the decision. |
| **UI**         | `EligibilityPanel` shows the database's verdict and the explanations. It calculates nothing. On a disagreement it shows **"Eligibility could not be confirmed"** and no verdict or checklist, and the server logs an error.                                                                                                                                |

Decisions (all from the approved design or existing conventions; none needed a new
architectural choice):

- **Withdrawn** → never eligible, even if every requirement is met.
- **Completed** → evaluated like active (design decision 8: completion is not required).
- **No active requirements** → **not eligible**, reason `no_requirements`. This is the same as
  progress ("No requirements configured", never complete) and prevents certificates for a
  programme that was never configured.
- No new API endpoint. Progress has no API today (it is shown through page loaders), so
  eligibility is added to those loaders.
- **Live progress is not changed.** Adding an "eligible" flag to the anonymous cohort snapshot
  would need either a second (TypeScript) decision or one database call per learner per publish.
  Eligibility is therefore always read fresh from PostgreSQL on page load (§11).

## 3. Database function signature and result structure

```sql
app.evaluate_eligibility(p_org_id uuid, p_enrollment_id uuid)
RETURNS TABLE (
  enrollment_id uuid, enrollment_status enrollment_status, eligible boolean, reason text,
  requirement_id uuid, kind requirement_kind, met boolean,
  current_value bigint, required_value bigint,
  hour_category hour_category, course_id uuid, module_id uuid, assessment_id uuid)
```

- **At least one row for every visible enrollment.** With N ≥ 1 active requirements there are N
  rows, one per requirement. With **zero** active requirements there is **exactly one sentinel
  row**: the enrollment-level columns are set and every requirement column is NULL (see §26).
- Every row carries the enrollment-level result (`enrollment_status`, `eligible`, `reason`),
  computed once by PostgreSQL and repeated on each row.
- **Not visible to the caller** (wrong organisation, another learner, unknown id, no session):
  **no rows.** The loaders treat this as "unavailable", and the staff page as 404.
- `reason` is one of `eligible`, `requirements_not_met`, `withdrawn`, `no_requirements`.
- **No personal data:** no names, emails, user ids, titles, notes, void reasons or audit data.
  A test checks this, including after a void with a reason.
- STABLE, so it can be read-only. The certificate function (11.6) will call it under its own
  locks.

## 4. Evaluation rules (all seven checks)

All values are **whole numbers**, and `met = current_value >= required_value`. There is no
floating point.

| Check                        | `current_value`                                                                                                             | `required_value`        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `min_hours`                  | SUM(minutes) of this enrollment's entries with status **`approved`**                                                        | `min_minutes`           |
| `category_hours`             | the same, **only in the requirement's `hour_category`**                                                                     | `min_minutes`           |
| `pass_assessment`            | 1 if an attempt of **exactly that assessment** has `status = 'recorded' AND passed` (Stage 11.3's generated column), else 0 | 1                       |
| `course`                     | 1 if an **active** completion of **exactly that course** exists, else 0                                                     | 1                       |
| `module`                     | 1 if an **active** completion of **exactly that module** exists, else 0                                                     | 1                       |
| `minimum_programme_duration` | elapsed **milliseconds** = `now()` − `enrollments.created_at` (both truncated to whole ms), never negative                  | `min_days × 86 400 000` |
| enrollment status            | `withdrawn` → not eligible; `active` / `completed` → decided by the requirements                                            | —                       |

- **Hours:** submitted, rejected, withdrawn and revoked entries never count, using the same
  status rule as the ledger.
- **Every count is limited to the same organisation, the same enrollment and the same learner**
  (`learner_user_id = enrollment.user_id`). So nothing can be counted from another learner,
  enrollment, programme or organisation.
- **Duration and time zones:**
  - The clock is the transaction's `now()`, never a browser date.
  - `timestamptz − timestamptz` counts days as exact 24-hour periods, so there are no time zones,
    DST or calendar days.
  - Truncating both instants to whole milliseconds makes the boundary identical to the
    application's (JavaScript dates have millisecond precision).
  - Met **exactly at** enrollment + N × 24 h. The 1–3 650-day range is still enforced by the 0028
    CHECK.

## 5. Overall eligibility rule

`eligible = status <> 'withdrawn' AND (number of active requirements) > 0 AND every requirement
is met`. The reason is checked in this order: `withdrawn`, `no_requirements`, `eligible`,
`requirements_not_met`.

## 6. TypeScript explanation implementation

- `progress-calc.ts` (existing calculator) now also returns `elapsedMs` for duration items, so
  that value can be compared exactly. No other change was needed: Stage 11.4 already covered all
  six kinds with the same rules.
- `eligibility.ts`:
  - `loadEligibility` calls the function with the **session's** organisation id.
  - `toEvaluation` parses the rows (bigints exactly; refuses unknown reasons or non-integers).
  - `checkEligibilityConsistency` compares the two results.
  - `eligibilityFor` loads, checks and logs any disagreement (ids and kinds only).
- `_training/eligibility-format.ts`:
  - `eligibilityHeadline`: "Eligible"; "Not eligible" with "Enrollment withdrawn — not eligible."
    / "No requirements are configured…" / "N of M requirements met."; or "could not be
    confirmed".
  - `explainItem` / `eligibilityChecklist`: name, current, required, met and a sentence, for
    example:
    - "Approved hours: 85h of 100h — 15h more approved time needed."
    - "Practical / on-the-job hours: 20h of 20h."
    - "Not passed yet — needs a passing attempt that has not been voided."
    - "Pending — the course completion has not been recorded yet."
    - "Enrolled for 18 of 30 days — 12 days to go."

## 7. Consistency-test approach and results

- **Real data, both sides, one transaction.** Every database case builds real rows through the
  real services (log/approve/reject/withdraw/revoke hours, record/void attempts,
  record/revoke completions, withdraw/complete enrollments). It then loads the staff page data,
  which calls the PostgreSQL function **and** runs the calculator on the same snapshot.
- The test requires:
  - `problems = []` and `consistent = true`;
  - the learner's own page data to give the same decision;
  - **plus** explicit expected values, so both sides agreeing on a wrong answer would still fail.
- Cases covered, all agreeing:
  - hours at exactly 120/120 and one minute below (119);
  - pending, rejected, withdrawn and revoked entries;
  - category hours, other categories and another learner's hours;
  - assessment fail, pass at exactly the pass mark, void, a later pass, another learner, and the
    same learner's other enrollment;
  - course and module: other course/module, other learner, revoked completions;
  - duration below and above;
  - withdrawn after all requirements are met; completed;
  - no requirements; all six kinds combined, then one approval revoked.
- **Duration boundary:** inside one database transaction, the enrollment date is set to
  exactly `now() − 720 h` with offsets of 0, ±1 µs, −500 µs, ±1 ms and ±1 s. The database and
  the calculator give the **same met value and the same milliseconds at every offset**. Exactly
  at the boundary it is met; one second (and one millisecond) below, it is not.
- **Mismatch handling:** unit tests feed deliberate disagreements (met, numbers, missing or extra
  requirement, overall decision, withdrawn) and confirm each is reported. The headline then
  becomes "Eligibility could not be confirmed", with no verdict.
- **No mismatch was found** in any real-data test, so nothing had to be fixed in either engine.

## 8. Per-requirement checklist implementation

`eligibilityChecklist` uses **only the requirements the database evaluated** (the programme's
active requirements), in the programme's display order, with names from the existing requirement
list. There is no separate display list. Each line shows the name, "current / required",
"Met" or "Not met", and the explanation. Screen readers get "(met)" / "(not met)".

## 9. Staff screen changes

The learner-progress page (`/org/{slug}/enrollments/{id}/progress`, staff with
`enrollments:view`) has a new **"Eligibility"** section in place of the plain requirement list:

- a coloured verdict box (green "Eligible", amber "Not eligible", red "could not be confirmed");
- the checklist;
- "Checked by the database each time this page loads. Not a certificate."

The progress bar, hours, assessments and completion history are unchanged. The cohort overview
page is unchanged (§20).

## 10. Learner screen changes

"My progress" shows the same panel for each available enrollment, with only the learner's own
data. It shows no assessor notes, void reasons, audit data or other learners' data; the function
returns none. An enrollment from an earlier membership still shows "Progress unavailable", with
no eligibility.

## 11. Live progress

There is **no change** to the live snapshot or its publisher, for the reasons in §2. Eligibility
is evaluated by PostgreSQL **on every page load** of the two screens, so it reflects all data
committed before the load. The live cohort view keeps showing progress (not eligibility), and is
still refreshed by data changes as before.

## 12. Migration 0029 details

- Created with `drizzle-kit generate --custom` (the journal entry and snapshot are consistent;
  `drizzle-kit generate` reports "No schema changes"). There are no table changes.
- Contents:
  - `SET ROLE credentialtrack_rls`;
  - `CREATE FUNCTION app.evaluate_eligibility …` (SQL, STABLE, SECURITY DEFINER,
    `SET search_path = pg_catalog`, every object schema-qualified);
  - `REVOKE ALL … FROM PUBLIC`;
  - `GRANT EXECUTE … TO credentialtrack_app`;
  - `RESET ROLE`.
- No new table grants were needed. The helper role already reads these tables for the existing
  trusted functions (0008, 0009, 0017, 0027, 0028).
- Kinds are compared as text, so it also works when 0028 and 0029 run in one migration
  transaction (the fresh database proved this).

## 13. Trusted function security and RLS verification

- Owner `credentialtrack_rls`, SECURITY DEFINER, `search_path=pg_catalog`, STABLE.
- EXECUTE only for `credentialtrack_app` (and the owner); no PUBLIC. Tested on the local and the
  fresh database.
- Who gets rows:
  - **staff** of the **current** organisation (owner, admin, coordinator, assessor — the roles
    that may read enrollments and hours under RLS);
  - **the learner themselves** (`app.learner_can_view_hours`: own enrollment, current active
    learner membership, active organisation).
- Tested with direct calls as the app role:
  - another learner's enrollment, another organisation (staff and learners), a mismatched
    organisation id, an unknown id and no session context: **no rows**;
  - a learner whose membership started after the enrollment: no rows, and the page shows
    unavailable.
- No privilege escalation: the function only reads, and returns no data the caller could not
  already see.
- The app role's table privileges are unchanged (`db:check` and the security script passed).

## 14. API and service changes

- No new API routes (§2).
- Service changes in `progress.ts`:
  - `getEnrollmentProgress` (staff) and `getMyProgress` (learner) now return `eligibility`
    (`{ evaluation, consistent, problems }`, or null when not visible), computed in their
    existing repeatable-read transaction.
- The organisation always comes from the signed-in session, and authorization is unchanged.
- Queries: one function call per enrollment shown. The staff page shows one enrollment. The
  learner page already made one call per enrollment (`my_progress_requirements`). No N+1 queries
  were added to list pages.

## 15. Test coverage and actual results

New files:

- `tests/db/eligibility.test.ts`: **13 tests**, real database (§7 and §13, plus function
  metadata and privacy).
- `tests/training/eligibility.test.ts`: **10 tests**, no database (row parsing, the
  consistency check including deliberate mismatches, headline and explanation wording,
  checklist order).

Results (all actually run):

- New files: 13 + 10 passed.
- **Full suite: 112 files, 1 978 tests, all passed** (185 s), `REQUIRE_DATABASE_TESTS=1`.

## 16. Fresh PostgreSQL migration verification

Throwaway `postgres:17` container (`ct-rdssim`, port 5545, removed afterwards; no `saas_*`
container touched), migrated with `scripts/db/deploy-migrate.mts`:

- **30 of 30 migrations applied in order**; the last applied is `0029_eligibility_engine`.
- **33 trusted functions** compared with their latest migration text: **all MATCH**, including
  `app.evaluate_eligibility` (owner `credentialtrack_rls`, definer, `search_path=pg_catalog`).
- Security script: **PASSED**.
- Database tests on the fresh database: **50 files, 979 tests, all passed**. About 7 300
  transactions on that database confirm they really ran there.

## 17. Full regression results

The full suite (§15) includes every Stage 10 test and every Stage 11.1–11.4 test: hours ledger,
approvals and revocation, categories, audit history, review queue, assessments, attempts,
scoring, voiding, attempt limits, criteria freezing, requirement management, completions,
duration, certificate settings, learner and organisation isolation, and live snapshots.
**All passed.** No existing test had to be changed.

## 18. TypeScript, formatting, lint and build results

- `tsc --noEmit`: **0 errors**.
- `npm run format:check`: **pass**.
- `npm run lint`: **0 errors, 2 warnings**. Both (`_e` unused in `progress.ts`) already exist
  at HEAD.
- `npm run db:check`: pass.
- `npm run db:check:migrations`: pass ("existing migrations are unchanged").
- `drizzle-kit generate`: no schema changes.
- **Build:**
  - The normal `npm run build` **failed**: "TurbopackInternalError: failed to write to … —
    Insufficient system resources exist to complete the requested service. (os error 1450)".
    Disks have 81 GB and 157 GB free, so this is Windows running out of memory or resources,
    the same machine limitation as the earlier out-of-memory failures (this time during
    compilation).
  - With the temporary workaround (`experimental: { cpus: 4 }`) the build **passed** (compiled,
    41 static pages).
  - `next.config.ts` was **restored**: identical hash, no git change.

## 19. Files changed (Stage 11.5)

New:

- `drizzle/0029_eligibility_engine.sql`
- `drizzle/meta/0029_snapshot.json`
- `src/server/training/eligibility.ts`
- `src/app/org/[slug]/_training/eligibility-format.ts`
- `src/app/org/[slug]/_training/eligibility-ui.tsx`
- `tests/db/eligibility.test.ts`
- `tests/training/eligibility.test.ts`
- `docs/stage-11.5-implementation-report.md`

Modified:

- `drizzle/meta/_journal.json`: one appended entry.
- `src/server/training/progress-calc.ts`: `elapsedMs`.
- `src/server/training/progress.ts`: `eligibility` on the two loaders.
- `src/app/org/[slug]/enrollments/[enrollmentId]/progress/page.tsx`
- `src/app/org/[slug]/my-progress/page.tsx`

## 20. Known limitations

- **The cohort overview does not show eligibility per learner.** Doing so would need one function
  call per learner (or an array version of the function). It can be added later if wanted.
- **Live snapshots show progress, not eligibility** (§11). A duration requirement that becomes
  met over time still only appears in the live view after a data change. This is the existing
  Stage 11.4 limitation. The eligibility panel is always current on page load.
- The verdict is display and decision only. Nothing is issued or locked until Stage 11.6.
- If a learner's membership changes, their older enrollments show "unavailable", following the
  existing hours/progress rule.

## 21. Manual browser checks still needed

Not done (no browser session here):

- Staff learner-progress page: the verdict box and checklist for eligible, not eligible,
  withdrawn and no-requirements enrollments.
- "My progress" as a learner: the same, with nothing internal visible.
- Dark mode and a narrow (phone-width) screen for the panel.
- Still open from Stage 11.4: the programme-page forms, the learner hints and the live update
  after an attempt.

## 22. Unresolved issues and risks

- **Still open from 11.4:** the `min_hours` shape CHECK (since 0012) allows a NULL
  `min_minutes`. If such a row ever existed, the calculator would refuse it and the database
  would treat it as not met (`x >= NULL` is not true). The page would then show a load error,
  not a wrong verdict. This is still kept for a separate investigation.
- The build needs the 4-worker workaround on this machine (§18).
- Two pre-existing ESLint warnings.

## 23. Stages 10 and 11.1–11.4 remain intact

- The full regression (§17) passed without changing any existing test.
- Migrations 0000–0025 are byte-identical to HEAD. 0026–0028 have not been modified since their
  approval (file times 2026-12-04 and 2026-12-05 18:55, before the 11.4 report).
  `db:check:migrations` reports existing migrations unchanged.
- All 32 earlier trusted functions still MATCH on the fresh database.

## 24. Current Git status

- Branch `main`, the same as `origin/main` (last commit `7fce8b6`).
- **Modified:** 21 tracked files (Stages 11.2–11.5 together).
- **Untracked:** Stage 11 documents, migrations 0026–0029 and their snapshots, Stage
  11.2–11.5 source and test files.
- No secrets, temporary scripts, backups, logs or generated test files are in the working tree.
  The scratch files live outside the repository.

## 25. Confirmation

Nothing was committed, pushed or deployed. There was no AWS access, no production database
access and no package installation. Only the local test database and a throwaway container were
used. Stage 11.6 has not been started.

## 26. Review follow-up: the zero-requirement result

**Question from review:** "one row per requirement" and "zero requirements returns
`no_requirements`" looked contradictory. Zero requirements would seem to give zero rows, leaving
nothing to carry the result.

**Finding: the implementation was already correct. The report's wording was incomplete.** No
code or migration change was needed, so there is no migration 0030.

1. **What the function returns with zero active requirements:** exactly **one sentinel row**:
   `enrollment_id`, `enrollment_status`, `eligible = false` and `reason = 'no_requirements'` are
   set, and `requirement_id`, `kind`, `met`, `current_value`, `required_value`, `hour_category`,
   `course_id`, `module_id` and `assessment_id` are NULL.
2. **How the overall result is produced:** in `drizzle/0029_eligibility_engine.sql`:
   - the `en` CTE (the visible enrollment) is the driving row;
   - `summary` is an aggregate over `items`, so it always returns one row (`count(*)` = 0,
     `all_met` = false via `coalesce(bool_and(...), false)`);
   - the final query is `FROM en CROSS JOIN summary s LEFT JOIN items i ON true`. The **LEFT**
     join keeps the enrollment row when `items` is empty.

   ```sql
   summary AS (
     SELECT count(*) AS n,
            coalesce(bool_and(i.current_value >= i.required_value), false) AS all_met
       FROM items i
   )
   SELECT en.id, en.status,
          en.status <> 'withdrawn' AND s.n > 0 AND s.all_met,          -- eligible
          CASE WHEN en.status = 'withdrawn' THEN 'withdrawn'
               WHEN s.n = 0 THEN 'no_requirements'
               WHEN s.all_met THEN 'eligible'
               ELSE 'requirements_not_met' END,                         -- reason
          i.requirement_id, i.kind, ...                                 -- NULL when no items
     FROM en
    CROSS JOIN summary s
     LEFT JOIN items i ON true
   ```

   No rows at all happens **only** when the `en` CTE is empty: the enrollment is not visible to
   the caller, or does not exist.

3. **Mechanism:** a summary CTE plus a sentinel row. There is no separate function or result
   set.
4. **Where `no_requirements` comes from:** **PostgreSQL.** `toEvaluation`
   (`src/server/training/eligibility.ts`) only copies `eligible` and `reason` from the first row,
   refusing unknown reasons. It drops rows whose `requirement_id` is NULL to build the item list,
   which is therefore empty. It infers nothing. Zero rows → `null` ("not visible").
5. **Real PostgreSQL test:** `tests/db/eligibility.test.ts`, "no active requirements: one row
   without a requirement, not eligible". It was strengthened during this review to check that:
   - the raw function output, called as the app role, is **exactly one row** with **every**
     column checked (enrollment columns set, all requirement columns NULL);
   - the loaders give `eligible = false`, `reason = 'no_requirements'`, `items = []`, consistent
     with the explanation;
   - adding a requirement gives one item, and removing it brings back `no_requirements`;
   - **new:** a withdrawn enrollment with no requirements also returns one sentinel row, and
     `withdrawn` takes precedence over `no_requirements`.

   A unit test in `tests/training/eligibility.test.ts` also covers parsing the sentinel row into
   an empty item list.

**Tests rerun after the review (all actually run):**

- `tests/db/eligibility.test.ts` + `tests/training/eligibility.test.ts`: **23 passed** (the DB
  test count is unchanged at 13, with stronger assertions).
- Related progress and requirement tests (`tests/db/requirement-kinds.test.ts`,
  `tests/training/requirement-kinds.test.ts`, `tests/training/progress-calc.test.ts`,
  `tests/training/live-progress.test.ts`): **89 passed**.
- TypeScript: 0 errors. Prettier: pass.
- The full suite was not rerun, because only assertions in one test file changed.
