# Stage 11.4 Implementation Report: New Requirement Types and Certificate Settings

Status: implemented and verified. **Not committed, pushed or deployed.** Waiting for review.

Date: 2026-12-05 · Migration: `drizzle/0028_new_requirement_types.sql` (appended; 0000–0027
unchanged) · Design: `docs/stage-11-design.md` §17 and §20.

---

## 1. Stage objective

Let a programme require more than hours, courses and modules:

- passing an assessment;
- approved hours in one category;
- a minimum time enrolled.

Also store per-programme certificate settings (title and validity). Show all of this on the
staff and learner progress screens and in live progress. **No certificates are issued in this
stage, and eligibility is not evaluated** (that is Stage 11.5).

## 2. Summary of implementation

- Three new requirement kinds, each enforced by PostgreSQL (a CHECK on shape, unique indexes,
  the composite foreign key, the guard trigger and RLS) and evaluated by the existing progress
  calculator. They are **not** separate copies of the scoring logic.
- Two certificate settings on `programs`: title, and validity in months (NULL = never expires).
- The staff programme page gets forms for the three kinds and the certificate settings. The
  staff and learner progress checklists show each requirement's status, with elapsed and
  remaining days for duration.
- Live progress (the anonymous cohort snapshot) receives the new inputs and refreshes when an
  attempt is recorded or voided.

**Scope correction made during this stage.** The first Stage 11.4 prompt named only "assessment
pass" and "minimum duration". The approved design (§17) also lists **approved hours by category
(`category_hours`)**. It had not been implemented anywhere, although hour entries already have a
category (0019). After the review it was added to the same migration 0028, which had not been
committed or applied outside local/throwaway databases. This needed no new architectural
decision.

## 3. New requirement types and their exact behaviour

| Kind (database value)        | Configured with                                             | Met when                                                                                | Partial score              |
| ---------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------- |
| `pass_assessment`            | one ACTIVE assessment of the SAME programme                 | this enrollment has at least one attempt with `status = 'recorded'` and `passed = true` | none (0 or 1)              |
| `category_hours`             | one hour category + minimum hours (quarter hours, ≤ 10 000) | approved minutes of this enrollment **in that category** ≥ minimum                      | approved ÷ required, max 1 |
| `minimum_programme_duration` | whole days, 1–3 650                                         | database `now()` ≥ enrollment date + days × 24 h                                        | elapsed ÷ required, max 1  |

- One active requirement **per assessment**, **per category** and **one duration** per programme
  (partial unique indexes). Setting a value again changes the existing requirement (audited
  from/to), as minimum hours already did.
- An `category_hours` requirement and the overall `min_hours` requirement can exist together.
  Each counts its own minutes.
- Names: the prompt's names `pass_assessment` and `minimum_programme_duration` are used, rather
  than the design's draft names `assessment` and `min_duration`. `category_hours` keeps the
  design's name.
- Existing kinds (`min_hours`, `course`, `module`) behave exactly as before. "Mark complete" is
  offered only for courses and modules.

## 4. Programme certificate settings

| Setting                       | Rule                                                                                | Default                     |
| ----------------------------- | ----------------------------------------------------------------------------------- | --------------------------- |
| `certificate_title`           | NOT NULL; trimmed; 1–200 characters; no control characters (database CHECK and Zod) | `Certificate of Completion` |
| `certificate_validity_months` | whole months 1–120, or NULL = **never expires** (as in the approved Stage 11 plan)  | NULL (never expires)        |

- Changed through the existing programme update (API `PATCH /api/v1/orgs/{slug}/programs/{id}`
  and a new "Certificate settings" form). Only owner, admin and coordinator (`programs:manage`)
  can change them; RLS refuses everyone else.
- The app role may UPDATE only these two new columns of `programs` (column grants).
- Audit: `program.updated` with **field names only**, never the title text.
- These are settings only. No certificate is generated.

## 5. Duration calculation rules

- **Start:** `enrollments.created_at`. The database sets it on insert (a client value is
  replaced) and the app role cannot change it. Tests prove both.
- **Clock:** the database's `now()` from the same snapshot transaction as the rest of the data.
  Browser and client dates are never used.
- **Day:** exactly 24 hours (86 400 000 ms). No time zones and no calendar arithmetic.
  "30 days" means 720 hours after the enrollment moment.
- **Boundary:** met at **exactly** enrollment + N × 24 h, and not one millisecond earlier (unit
  tested).
- **Display:** elapsed days rounded down ("12 of 30 days · 18 days to go"). The learner hint
  shows the date it will be met, in UTC.
- **Lifecycle:** no new enrollment lifecycle was invented. The clock keeps counting for
  completed and withdrawn enrollments, as the design formula says. Withdrawn learners are
  excluded by eligibility (Stage 11.5), not by this requirement.

## 6. Assessment requirement evaluation rules

- Only `status = 'recorded' AND passed`. `passed` is PostgreSQL's generated column from Stage
  11.3, so pass/fail is never recalculated in TypeScript.
- Failed attempts never count. **Voided** attempts never count, even if they passed. A later
  valid pass counts.
- Attempts must belong to the **same enrollment and learner**. Another learner, or the same
  learner's other enrollment in the same programme, never counts (tested).
- The assessment must be ACTIVE and in the SAME programme and organisation. This is enforced by
  the composite foreign key `(organization_id, program_id, assessment_id)` and the guard.
- **Archive protection, enforced in PostgreSQL:** `app.assessments_guard` refuses to archive an
  assessment used by an active requirement ("Remove the requirement first").
- **No race:** inserting a requirement takes a `FOR SHARE` lock on the assessment through
  `app.lock_assessment_for_requirement`. A concurrent archive waits, then is refused. A
  two-connection test proves it.

## 7. Database migration details (`0028_new_requirement_types.sql`, 345 lines)

Generated part (drizzle-kit, then checked by hand):

- `requirement_kind` gains `pass_assessment`, `minimum_programme_duration` and `category_hours`
  (appended; old values unchanged).
- `credential_requirements` gains `assessment_id uuid`, `min_days integer` and
  `hour_category hour_category`. `min_minutes` is reused for the category minimum.
- Composite FK `credential_requirements_assessment_fk` → `assessments(organization_id,
program_id, id)`, ON DELETE CASCADE, and a new UNIQUE `assessments_program_id_key` that it
  needs. That UNIQUE was **moved before the FK by hand**, because drizzle-kit generated it after.
- Indexes: `credential_requirements_assessment_idx` (covers the FK), and unique partial indexes
  `…_assessment_key`, `…_min_days_key` and `…_category_key`.
- `credential_requirements_shape` CHECK rebuilt for all six kinds. Each kind allows only its own
  columns, and every value column is required **IS NOT NULL** explicitly.
- `programs.certificate_title` (NOT NULL, default) and `programs.certificate_validity_months`,
  with two CHECKs.

Hand-written part (security and logic):

- Column grants: UPDATE on `programs(certificate_title, certificate_validity_months)` and
  `credential_requirements(min_days)`.
- **Not granted:** `assessment_id`, `hour_category` or `kind`. A requirement's target never
  changes.
- Trusted functions (see §8), the replaced requirements guard, and two statement-level triggers
  on `assessment_attempts` (insert and update) that raise the cohort's live-progress revision.
- The three enum values are added in the same transaction as their use (the migrator runs all
  pending migrations in one transaction). So every check, index and function compares
  `kind::text`, and the indexes use column predicates (`… IS NOT NULL`) instead of enum
  literals.

## 8. Schema and trusted function changes

| Function                                | Owner / type                     | Change                                                                                                                                                                                    |
| --------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app.lock_assessment_for_requirement`   | `credentialtrack_rls`, DEFINER   | **new.** Returns the assessment's status and locks it FOR SHARE, only for managers of the current organisation, otherwise NULL. EXECUTE to the app role only.                             |
| `app.credential_requirements_guard`     | `credentialtrack_owner`, INVOKER | replaced. Also refuses changing `assessment_id` and `hour_category`, and requires an ACTIVE same-programme assessment on insert.                                                          |
| `app.assessments_guard`                 | `credentialtrack_rls`, DEFINER   | replaced (0027 body plus one rule): an assessment used by an active requirement cannot be archived.                                                                                       |
| `app.my_progress_requirements`          | `credentialtrack_rls`, DEFINER   | dropped and recreated with new columns `assessment_id`, `assessment_title`, `min_days`, `assessment_passed` (boolean only) and `hour_category`.                                           |
| `app.cohort_progress_inputs`            | `credentialtrack_rls`, DEFINER   | replaced. Adds `asOf` (database time), requirement `assessmentId`/`minDays`/`hourCategory`, enrollment `enrolledAt`/`approvedByCategory`, and `passedAssessments` pairs. Still anonymous. |
| `app.progress_bump_assessment_attempts` | `credentialtrack_rls`, DEFINER   | **new** trigger function. EXECUTE only to the owner role (trigger use), not to the app role.                                                                                              |

All have `SET search_path = pg_catalog` and no PUBLIC EXECUTE. This was verified on the fresh
database (§12).

## 9. Security and tenant isolation decisions

- **Staff only for configuration.** RLS (managers only), the guard, service checks and UI
  permissions all say `programs:manage`. Assessors and learners are refused at every layer,
  including direct SQL as the app role (tested).
- **No cross-programme or cross-organisation references.** The composite FK plus the guard
  refuse them. Another organisation's ids behave like ids that do not exist (404).
- **Learners never read requirements, assessments, attempts or hour rows of others.** They get
  only their own requirements through `app.my_progress_requirements`. That gives a per-requirement
  `assessment_passed` boolean, with no notes, void reasons, scores, user ids or audit data.
  Their hours come from their own entries under RLS. Tests prove learners still see 0 rows of
  `credential_requirements`, `assessments` and `assessment_attempts`.
- **Live snapshots stay anonymous.** No names, emails or user ids appear (tested).
- **Audit details** contain ids, kinds, numbers and categories only. No free text.

## 10. API and UI changes

- API: the programme GET/PATCH now include `certificateTitle` and `certificateValidityMonths`
  (validated: 400 for bad values, 403 for non-managers, 404 for another organisation). There are
  no new routes. Requirements are managed through Server Actions, as before.
- Server Actions (new):
  - `setCategoryHoursAction`;
  - `setMinimumDurationAction`;
  - `addAssessmentRequirementAction`;
  - `updateCertificateSettingsAction`.

  Each gives a plain-English success or error message, and the permission message for others.

- Programme page:
  - new forms "Set category hours", "Set minimum duration", "Require passing" and "Certificate
    settings";
  - the requirements list shows all six kinds;
  - list rows now wrap on narrow screens.
- Progress checklist (staff and learner):
  - shows the status per kind ("Passed" / "Not passed yet", "45m of 1h 30m", "12 of 30 days ·
    18 days to go");
  - learners also get a one-line hint;
  - there is a screen-reader met/not-met label;
  - it uses the existing dark-mode classes and wrapping layout.

## 11. Test coverage and actual test results

New test files:

- `tests/db/requirement-kinds.test.ts`: **23 tests**, real database.
  - Enum values; column privileges; owner, search_path and EXECUTE of the functions; triggers.
  - Creation, upsert and audit; duplicates (409 and 23505).
  - Other programme or organisation (404 and the guard); archived assessment; assessor and
    learner refused (service and raw SQL).
  - Shape CHECKs, including NULL values. **This found a real bug, fixed:** `min_days BETWEEN 1
AND 3650` let a NULL through, and now requires `IS NOT NULL`.
  - Target columns cannot change (column privilege and guard).
  - Archive refused while required; a two-connection race.
  - Assessment progress: none, failed, passed, voided pass, pass again, fail then pass, another
    learner, another enrollment; cohort view.
  - Duration: below (29 d 23 h), just past (30 d + 1 s), well past (45 d); met date; the
    enrollment date cannot be forged or changed.
  - Category hours: pending, approved, other category, rejected, then **revoked approval stops
    counting** (staff, learner and live inputs).
  - Combined kinds: complete only when all are met.
  - Learner function columns, and learners or other organisations seeing nothing.
  - Live inputs and snapshot; revision raised on record and on void.
  - Certificate settings: defaults, valid and invalid values at the database, API and Action
    level, never-expires, unauthorised users, other organisation.
  - Server Actions.
- `tests/training/requirement-kinds.test.ts`: **20 tests**, no database.
  - Calculator for all three kinds, including the exact duration boundary, invalid days, a
    missing clock or category, and partial scores.
  - Schemas: days, category hours, assessment id, certificate title and validity.
  - Display helpers.

Updated existing tests:

- `schema-guards.ts` / `schema-integrity.test.ts`: 5 new indexes, 54 expected; FK count 52.
- `training-api.test.ts` / `training-rls.test.ts`: the two certificate fields in the exact
  public-field and privilege lists.
- `training-permissions.test.ts`: the 4 new actions, managers only.

Focused run, after all fixes: the 2 new files plus schema-integrity, **3 files, 50 tests,
all passed**.

## 12. Fresh database migration verification

Throwaway `postgres:17` container `ct-rdssim` (port 5545, removed afterwards; no `saas_*`
container touched). Migrated with the deployment script `scripts/db/deploy-migrate.mts`.

- **29 of 29 migrations applied**; the last applied is `0028_new_requirement_types`.
- **32 trusted functions compared** with their latest migration text: **all MATCH**. Owner
  `credentialtrack_rls` (the requirements guard: `credentialtrack_owner`, INVOKER, as in 0012),
  `search_path=pg_catalog`.
- Security script: **PASSED** (20 checks: roles have no superuser or BYPASSRLS, RLS forced on
  all tables, no PUBLIC EXECUTE, and others).
- All database tests against the fresh database: **49 files, 966 tests, all passed**. About
  7 100 transactions on that database confirm the tests really used it.

## 13. Full regression test results

`npx vitest run --maxWorkers=1` with `REQUIRE_DATABASE_TESTS=1`, after all fixes:
**110 files, 1 955 tests, all passed** (171 s). An earlier full run found 2 failures, both in
existing tests that list the programme fields and privileges exactly. They were updated for the
two new columns and then passed.

## 14. Build, lint, formatting and TypeScript results

- TypeScript (`tsc --noEmit`): **0 errors**.
- Prettier (`npm run format:check`): **all files pass**.
- ESLint (`npm run lint`): **0 errors, 2 warnings**. Both warnings (`_e` unused in
  `progress.ts`) **already exist at HEAD**; they are not from this stage.
- `npm run db:check`: passed (runtime role restricted correctly).
- `npm run db:check:migrations`: passed (history, drift, append-only: "existing migrations are
  unchanged").
- `npx drizzle-kit generate`: "No schema changes", so the snapshot matches the schema.
- **Production build:**
  - The normal `npm run build` compiled successfully, then **ran out of memory** while
    collecting page data with 15 workers ("FATAL ERROR: Zone Allocation failed - process out
    of memory", exit 134). This is the known machine limitation from earlier stages.
  - With the temporary workaround (`experimental: { cpus: 4 }` in `next.config.ts`) the build
    **passed** (41 static pages).
  - `next.config.ts` was then **restored**: same file hash, and no git change.

## 15. Files changed (Stage 11.4 only)

New:

- `drizzle/0028_new_requirement_types.sql`
- `drizzle/meta/0028_snapshot.json`
- `tests/db/requirement-kinds.test.ts`
- `tests/training/requirement-kinds.test.ts`
- `docs/stage-11.4-implementation-report.md`

Modified:

- `drizzle/meta/_journal.json`: one appended entry.
- Server:
  - `src/server/db/schema.ts`
  - `src/server/training/requirements.ts`
  - `src/server/training/progress-calc.ts`
  - `src/server/training/progress.ts`
  - `src/server/training/programs.ts`
  - `src/server/training/ui-permissions.ts`
  - `src/server/realtime/snapshot.ts`
  - `src/server/errors.ts`
- UI:
  - `src/app/org/[slug]/_training/actions.ts`
  - `src/app/org/[slug]/_training/progress-format.ts`
  - `src/app/org/[slug]/_training/progress-ui.tsx`
  - `src/app/org/[slug]/programs/[programId]/page.tsx`
  - `src/app/org/[slug]/my-progress/page.tsx`
  - `src/app/org/[slug]/enrollments/[enrollmentId]/progress/page.tsx`
- Tests:
  - `tests/db/schema-guards.ts`
  - `tests/db/schema-integrity.test.ts`
  - `tests/db/training-api.test.ts`
  - `tests/db/training-rls.test.ts`
  - `tests/orgs/training-permissions.test.ts`

Several of these files also contain the earlier, still uncommitted Stage 11.2/11.3 changes,
which were preserved.

## 16. Known limitations

- **Live progress and the passage of time.** The live snapshot is recalculated when data changes
  (hours, completions, attempts, requirements). Time passing alone does not trigger it. A
  duration requirement that becomes met overnight shows in the live view at the next change or
  page load. The progress pages, which are read on load, are always current.
- **Display only.** This is progress, not an eligibility decision. The design's
  `app.evaluate_eligibility` (a database-side evaluation used under locks before issuing a
  certificate) belongs to Stage 11.5.
- Certificate settings are stored and validated, but nothing uses them until certificates are
  issued (a later stage).
- An enrollment date can only be moved in tests (superuser). There is no feature to correct an
  enrollment date, by design.

## 17. Manual browser checks still required

Not done (no browser session in this environment):

- Programme page as coordinator: the four new forms (success and error messages), the
  requirements list showing all six kinds, removing each kind, and certificate settings save
  with "never expires".
- Programme page as assessor: no forms shown.
- Learner "My progress": checklist statuses and hints for assessment, category and duration;
  nothing internal is visible.
- Staff learner-progress page: "Mark complete" is offered only for courses and modules.
- Dark mode and a narrow (phone-width) screen on these pages.
- Live cohort progress updating after recording or voiding an attempt.

## 18. Unresolved issues or risks

- **Pre-existing gap, not changed:** the `min_hours` branch of the shape CHECK (since 0012)
  uses `min_minutes BETWEEN 1 AND 600000` without `IS NOT NULL`. So a `min_hours` row with NULL
  minutes would pass the CHECK. The application never writes one, but the database would allow
  it. I left it unchanged because tightening an existing rule could make the migration fail
  on any existing bad row. It needs your decision (a separate small fix, after checking the
  data).
- Two pre-existing ESLint warnings (§14).
- The build needs the 4-worker workaround on this machine (§14).

## 19. Stages 10 and 11.1–11.3 remain intact

- The full regression (§13) includes every Stage 10 hours test (categories, reviewers, revoke,
  audit, API, cohort hours) and every Stage 11.2/11.3 assessment and attempt test. **All
  passed.**
- Migrations 0000–0025 are byte-identical to HEAD. 0026 and 0027 were last modified on
  2026-12-04, before this stage. `db:check:migrations` reports existing migrations unchanged.
- `app.assessments_guard` was replaced with the full 0027 body plus one rule. All 0027 function
  bodies still MATCH on the fresh database.

## 20. Git status and confirmation

- No commit, push or deployment. No AWS access. No production database access. No packages
  installed.
- Only local databases were used:
  - the local **test** database (dropped and re-created with the project's own `db:bootstrap`
    after migration 0028 was regenerated);
  - a throwaway container.
- The local development database was not migrated or changed.
- `git status` (summary):
  - **Modified:** 21 tracked files (Stage 11.2–11.4 together).
  - **Untracked:**
    - Stage 11 documents;
    - migrations 0026–0028 and their snapshots;
    - Stage 11.2/11.3 code;
    - the two new 11.4 test files;
    - this report.
- Stage 11.5 has not been started.
