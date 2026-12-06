# Stage 11.3 Implementation Report: Assessment Attempts and Scoring

**Status:** implemented and tested. Not committed, pushed or deployed; waiting for review.
**Migration:** `drizzle/0027_assessment_attempts.sql` (new). No earlier migration changed.
**Built on:** the approved Stage 11 design (`docs/stage-11-design.md`) and Stage 11.2 (migration 0026, assessments and criteria).

---

## 1. What Stage 11.3 adds (in plain words)

A trainer or manager can now **record an assessment attempt** for a learner. They enter points for every criterion, for example "Hand preparation 8/10". **PostgreSQL then works out** the total, the percentage and whether the learner passed. The browser never sends a total, a percentage or a pass/fail value, and the server would refuse one if it did.

Managers can **void** an attempt that was recorded by mistake, and they must give a reason. A voided attempt stays in the history with its original scores. It no longer counts toward the attempt limit or toward "passed".

Learners see their own results and the points for each criterion. They **do not** see the assessor's note, the void reason or who recorded the attempt.

## 2. Rules implemented (Stage 11.1 decisions)

| Rule                                                                                           | Where it is enforced                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Score, percentage and pass/fail calculated by PostgreSQL                                       | Generated columns `score_percent` and `passed`; totals summed inside `app.record_assessment_attempt`                                                                   |
| Exact pass/fail (no rounding error)                                                            | `passed = total_points * 100 >= pass_mark * possible_points` (whole-number maths)                                                                                      |
| Shown percentage rounds **down**                                                               | `score_percent = (total_points * 100) / possible_points` (integer division: 139/200 shows 69%)                                                                         |
| Every criterion scored exactly once, whole points from 0 to its maximum                        | Trusted function, scores guard, CHECK constraints, Zod schema                                                                                                          |
| Maximum attempts (1–10) enforced                                                               | Trusted function and attempts guard                                                                                                                                    |
| Voided attempts do not count toward the limit (decision 1)                                     | Count uses `status = 'recorded'` only                                                                                                                                  |
| Attempt numbers never repeat (voided ones keep their number)                                   | `max(attempt_number) + 1`, unique key `assessment_attempts_number_key`                                                                                                 |
| Only owner, admin and coordinator may void (decision 2)                                        | Trusted function, attempts guard, service pre-check, API permission `cohorts:manage`                                                                                   |
| Void needs a reason (1–1000 characters, not blank)                                             | Function, guard, CHECK constraint, Zod schema                                                                                                                          |
| "Passed" = at least one non-voided passing attempt (decision 3)                                | Service view (`listEnrollmentAssessments`) and learner UI                                                                                                              |
| Pass mark and criteria frozen after the first attempt (decision 4)                             | `assessments_guard`, `assessment_criteria_guard`, `assessment_update`, `assessment_replace_criteria`. The freeze stays even if that attempt is voided.                 |
| Learners see criterion points, never notes (decision 6)                                        | No learner RLS policy on the attempt tables; learners read only through `app.my_assessment_attempts`, which returns no note, void reason or user ids                   |
| Who may record                                                                                 | Owner, admin, coordinator, or an assessor who is an **active trainer of the learner's cohort** (same rule as completions)                                              |
| No self-assessment                                                                             | Trusted function, attempts guard, CHECK `assessment_attempts_no_self`, service pre-check                                                                               |
| Only active enrollments; only assessments of the learner's programme; not archived assessments | Trusted function and attempts guard                                                                                                                                    |
| Attempts are permanent                                                                         | The app role cannot INSERT, UPDATE or DELETE either table. Guards refuse any change to a recorded attempt or its scores; the only allowed change is recorded → voided. |

## 3. Migration 0027

**New enum:** `assessment_attempt_status` (`recorded`, `voided`).

**New tables**

- `assessment_attempts`: organization, assessment, enrollment, learner, attempt number, total points, possible points, the pass mark copied at that moment, **generated** `score_percent` and `passed`, note, status, recorded by/at, voided by/at, void reason.
  - Composite foreign keys keep everything in one organization: (org, enrollment, learner) → enrollments, and (org, assessment) → assessments.
  - Unique keys: (org, enrollment, assessment, attempt_number) and (org, assessment, id).
  - CHECK constraints: number valid, points valid, pass mark 1–100, note length, no self-assessment, void fields consistent.
- `assessment_attempt_scores`: one row per criterion per attempt (points and the criterion's maximum at that moment).
  - Composite foreign keys to the attempt and to the criterion of the **same** assessment.

**Security**

- RLS is enabled and forced on both tables. Only staff (owner, admin, coordinator, assessor) of the current organization can read them; learners and other organizations read nothing.
- The app role has SELECT only. Writes go through SECURITY DEFINER functions owned by `credentialtrack_rls`, with `search_path = pg_catalog` and no PUBLIC execute.

**Trusted functions (new)**

| Function                                                                   | Callable by app | Purpose                                          |
| -------------------------------------------------------------------------- | --------------- | ------------------------------------------------ |
| `app.can_record_assessment(org, enrollment)`                               | yes             | May the caller record for this enrollment?       |
| `app.record_assessment_attempt(org, enrollment, assessment, scores, note)` | yes             | Validates and records an attempt, then audits it |
| `app.void_assessment_attempt(org, attempt, reason)`                        | yes             | Voids an attempt, then audits it                 |
| `app.my_assessment_attempts(org, enrollment)`                              | yes             | The learner's own results without private fields |
| `app.assessment_has_attempts(org, assessment)`                             | no              | Helper for the freeze rules                      |
| `app.assessment_attempts_guard()`                                          | no (trigger)    | Guards direct writes to attempts                 |
| `app.assessment_attempt_scores_guard()`                                    | no (trigger)    | Guards direct writes to scores                   |

**Replaced (full `CREATE OR REPLACE` copies; 0026 itself is unchanged):** `assessments_guard`, `assessment_criteria_guard`, `assessment_update` and `assessment_replace_criteria`, each with the freeze rule added.

**Concurrency.** Locks are taken in a fixed order: the enrollment `FOR SHARE`, then the assessment `FOR SHARE`, then the attempt rows.

- **Two simultaneous recordings** compute the same next number. The unique key lets only one succeed; the other waits, then fails with a duplicate-key error. The service turns that into a clear 409: "Another attempt was just recorded for this learner…".
- **Editing the pass mark during a recording** has to wait for the recording to finish, and is then refused by the freeze rule.

**Audit events** (the free-text note and the void reason are never stored in audit details):

- `assessment.attempt_recorded` {attemptId, assessmentId, enrollmentId, learnerUserId, attemptNumber, totalPoints, possiblePoints, scorePercent, passed}
- `assessment.attempt_voided` {attemptId, assessmentId, enrollmentId, learnerUserId, attemptNumber}

## 4. Application code

**Service:** `src/server/training/assessment-attempts.ts`

- `listEnrollmentAssessments`: staff view of one learner's assessments, with attempts, scores, attempts used/left and passed. Archived assessments still appear when the learner has attempts on them.
- `recordAttempt`: checks first for clear 403s (self-assessment, not allowed), then calls the trusted function.
- `voidAttempt`, `listMyAttempts`.
- Zod schemas `recordAttemptSchema` and `voidAttemptSchema` are **strict**, so sending `totalPoints`, `scorePercent`, `passed` and similar fields is refused with a 400.

**API routes (new)**

| Method and path                                                                           | Permission            | Result                |
| ----------------------------------------------------------------------------------------- | --------------------- | --------------------- |
| `GET /api/v1/orgs/{slug}/enrollments/{enrollmentId}/assessments`                          | `enrollments:view`    | Staff view            |
| `POST /api/v1/orgs/{slug}/enrollments/{enrollmentId}/assessments/{assessmentId}/attempts` | `assessments:conduct` | 201 + attempt         |
| `POST /api/v1/orgs/{slug}/assessment-attempts/{attemptId}/void`                           | `cohorts:manage`      | Voided attempt        |
| `GET /api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/assessment-attempts`               | `records:view-own`    | Learner's own results |

**Server Actions** (in `src/app/org/[slug]/_training/actions.ts`)

- `recordAttemptAction`: reads one `points:<criterionId>` field per criterion, plus an optional note.
- `voidAttemptAction`: requires a reason.

**UI**

- `src/app/org/[slug]/_training/assessment-ui.tsx` (new):
  - `StaffAssessments`: lists each assessment with its attempts, the points for each criterion, the note and void details. It shows the record form only to allowed users, on active enrollments, while attempts are left; the void form is for managers only.
  - `LearnerAssessments`: the learner's own results, with voided attempts marked and no notes.
- The **Learner progress** page (`/org/[slug]/enrollments/[enrollmentId]/progress`) has a new "Assessments" section.
- The **My progress** page now shows results. The Stage 11.2 read-only list is replaced by `LearnerAssessments`, which still shows the description and criteria.

**Other changed files:**

- `src/server/errors.ts`: safe messages for the new database rules.
- `src/server/training/ui-permissions.ts`: `recordAssessmentAttempt` → `assessments:conduct`, `voidAssessmentAttempt` → `cohorts:manage`.
- `src/server/db/schema.ts`: Drizzle definitions.
- `drizzle/meta/0027_snapshot.json` and `_journal.json`.

## 5. Problems found by the tests and fixed

1. **Deleting an organization or assessment failed.** The score → criterion foreign key had no cascade, so cleanup failed when a learner had attempts (`violates foreign key constraint "assessment_attempt_scores_criterion_fk"`).
   - **Fix:** `ON DELETE CASCADE` on that key, in 0027, `schema.ts` and the snapshot.
   - This is safe because the criteria guard still refuses deleting criteria once any attempt exists. The cascade only runs when the whole assessment or organization is deleted.
   - A new test proves the cleanup now works.
2. **Score rows of a recorded attempt could be updated directly** (as superuser, bypassing the app). The scores guard only checked that the attempt was still "recorded".
   - **Fix:** the scores guard now refuses every UPDATE with "Recorded attempts cannot be changed".
3. **Test corrections (not code bugs):**
   - A learner calling the service for another learner's enrollment gets **404**, not 403, because RLS hides that enrollment. Through the API and Server Actions, learners are stopped earlier with 403.
   - Removed trainer assignments cannot be reactivated (an existing Stage 7 rule), so the test assigns the trainer again with a new row.
4. **Lint:** one new unused-variable warning in `assessment-attempts.ts` was removed.

Because 0027 had already been applied to the local test database, both database fixes were applied there with a scratchpad patch script (local test database only). The fresh-database run below proves the migration **file** itself is correct.

## 6. Test results (all actually run)

**New tests**

- `tests/db/assessment-attempts.test.ts`: 34 tests. Coverage:
  - privileges, function metadata and RLS
  - score calculation: 72/100; 139/200 → 69% fail; 140/200 → 70% pass; 0 and full marks; 2/3 at pass mark 67 fails; 1/3 at 33 passes; pass mark 100
  - generated columns cannot be written
  - 17 invalid-score cases: missing, duplicate, extra, other assessment's criterion, unknown, empty, not an array, null, bad id, not an object, negative, above maximum, above 1000, fractional, text, missing points, null points
  - maximum attempts, numbering after voiding, "passed" after voiding, limit on direct inserts
  - concurrency on **two separate database connections**: second recording waits, then fails on the unique key, leaving 1 attempt and 1 audit event; three parallel service calls with exactly one success; pass-mark edit waiting on a recording, then refused
  - who may record (owner, admin, coordinator, active trainer yes; other assessor, learner, other organization, no context, removed trainer, trainer of another cohort no)
  - self-assessment at service, function, guard and CHECK level
  - inactive enrollment, wrong programme, archived assessment, other organization's ids
  - voiding: history kept, reason required, voiding twice, assessors and learners refused, other organization
  - guards on direct writes; cleanup cascade
  - freeze: functions and direct writes, freeze after voiding, editable before the first attempt, archived assessments still visible
  - learner visibility: exact columns, no note, reason or user ids, own enrollment only
  - tenant isolation, composite keys
  - audit integrity: exactly one event per successful write, none for failures, app cannot delete events
  - API status codes 201, 200, 400, 403, 404 and 422; Server Actions
- `tests/training/assessment-inputs.test.ts`: 6 new unit tests for the attempt and void schemas, including refusal of browser-sent totals and pass/fail.

**Results**

| Check                                                                                         | Result                                                                         |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Focused (attempts + 11.2 assessments + input schemas)                                         | **65 passed** (3 files)                                                        |
| Full suite, local test database                                                               | **1,908 passed** (108 files)                                                   |
| Fresh PostgreSQL 17 database (throwaway container, RDS-like non-superuser master), `tests/db` | **943 passed** (48 files)                                                      |
| Migrations on the fresh database                                                              | **28 of 28 applied in order**, last = `0027_assessment_attempts`               |
| Function bodies in the database vs. latest definition in the migration files                  | **27 of 27 matched** (owner `credentialtrack_rls`, fixed `search_path`)        |
| Security verification script (roles, grants, RLS, PUBLIC execute)                             | **PASSED**                                                                     |
| `db:check` (runtime role restricted)                                                          | passed                                                                         |
| `db:check:migrations` (history, no schema drift, append-only vs `origin/main`)                | passed: "existing migrations are unchanged"                                    |
| TypeScript (`tsc --noEmit`)                                                                   | 0 errors                                                                       |
| ESLint                                                                                        | 0 errors; 2 warnings, both pre-existing in `progress.ts` (not from this stage) |
| Prettier                                                                                      | all files formatted                                                            |

The throwaway container `ct-rdssim` (port 5545, fake passwords) was removed afterwards.

## 7. Production build

- The **normal** `npm run build` (test database stopped first to free memory) **failed with "out of memory"** (exit code 134). This is the known limit of this laptop, also seen in earlier stages, not a code error.
- A **temporary** `experimental: { cpus: 4 }` setting was added to `next.config.ts` from a backup. With it, **the build succeeded** (exit 0; all pages compiled, including the two changed progress pages).
- `next.config.ts` was **restored** from the backup straight after; `git diff next.config.ts` is empty.
- CI machines have more memory. The normal build there has not been run for this change, because nothing has been pushed.

## 8. Git review

| Check                                                                  | Result                                                                                                                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing migrations modified                                           | **No.** Only `_journal.json` gained entries. `db:check:migrations` confirms 0000–0025 are unchanged against `origin/main`. 0026 and 0027 are new, uncommitted files.            |
| Removed lines in the diff                                              | Only expected ones: the old `Promise.all` in `views.ts` (now also loads assessments) and two test counts (foreign keys 41 → 51, indexes 42 → 49)                                |
| `package.json`, lock file, `next.config.ts`, CI workflow, Docker files | Unchanged                                                                                                                                                                       |
| Secrets                                                                | None found (scan of all changed and new files for password, secret, key and token values)                                                                                       |
| Temporary scripts, logs, test reports, backups                         | None in the repository. All are in the session scratchpad outside the project. The 24 untracked entries are all Stage 11.1–11.3 source, test, migration, snapshot or doc files. |
| Stage 10 intact                                                        | Yes: the full suite (1,908) includes every Stage 10 test                                                                                                                        |
| Stage 11.2 intact                                                      | Yes: all 18 tests in `tests/db/assessments.test.ts` pass, plus the 11.2 schema tests                                                                                            |
| Production database or AWS                                             | **Not touched.** Only the local test database (localhost) and the throwaway container were used.                                                                                |

## 9. Not yet verified (needs a manual check)

All database rules, the service, the API and the Server Actions are covered by automated tests. These parts were **not** checked by a person in a browser:

1. **The new UI on screen.** In particular:
   - the "Assessments" section on Learner progress: record form, number inputs, confirm dialog, the form locking after success, the void form;
   - the results on My progress: voided attempts crossed out, archived assessments with attempts, criterion points;
   - layout in dark mode and on narrow screens.
2. **Browser number inputs.** The record form uses `min`, `max` and `step=1`, so browsers may block bad values before sending. Typed text or decimals are refused by the server (tested), but the exact message a user sees was not checked by eye.
3. **Voiding at the same moment as recording.** Both are safe in the database: void locks the row, and a recording that counted the attempt before it was voided can only refuse, never over-count. There is no automated two-connection test for this exact pair.
4. **Withdrawing an enrollment during a recording.** The enrollment is locked `FOR SHARE`, so the withdrawal waits. This is designed but not tested with two connections.
5. **Production build at full speed** on a machine with enough memory, which CI will do.

## 10. Remaining limitations and notes

- **Lowering "maximum attempts"** below the number already used is allowed (only the pass mark and criteria are frozen). The learner then simply has no attempts left. Tell me if you want this blocked.
- **Attempts cannot be edited.** A mistake is fixed by voiding and recording again. This uses up an attempt number (numbers never repeat) but not the limit.
- **My progress** makes two small database calls per available enrollment. That is fine for the expected few enrollments per learner.
- **Learner results visibility** follows the existing Stage 10 rule (`app.learner_can_view_hours`). For example, a learner keeps seeing results for enrollments they can still see.
- The service maps the "You cannot assess yourself" database error (code 42501) to a generic 403 if it ever got past the service pre-check; the pre-check gives the clear message.
- **Certificates and eligibility** (Stage 11.4 onwards) are **not** started.
