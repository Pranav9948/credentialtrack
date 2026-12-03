# Stage 10.4 and 10.5 — Independent verification

- **Date:** 2026-12-03
- **Code verified:** `main` at commit `e5ad806` (Stage 10 code from commit `f9810b9`)
- **Database used:** the local test database only (`localhost:5433/credentialtrack_test`).
  No development, hosted or production database was used.
- **Changes made:** none to application code, migrations or schema. This document is the only new
  file.

## Result

| Stage                      | Result   |
| -------------------------- | -------- |
| 10.4 — Reviewer assignment | **PASS** |
| 10.5 — Approval revocation | **PASS** |

## How it was verified

1. **Read the code**: migrations, trusted database functions, the guard trigger, API routes,
   Server Actions, service functions, page code and existing tests.
2. **Ran the existing tests** for both stages plus the database security and tenant isolation
   tests (section 4).
3. **Independent probes**: a separate script, not part of the test suite, created its own
   throwaway organizations on the local test database and tried every allowed and forbidden action
   — as the app's database role, and directly in the database with a superuser connection (so
   only the guard trigger and constraints could stop it). It deleted everything afterwards
   (0 organizations and 0 users left). **35 of 35 probes passed.**

## Files and migrations involved

| Area           | Stage 10.4                                                                                       | Stage 10.5                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Migration      | `drizzle/0021_hour_reviewers.sql`                                                                | `drizzle/0022_revoke_hour_approvals.sql`                                                          |
| Database       | `app.hours_assign_reviewer`, `app.hours_reviewer_options`, `app.is_active_cohort_trainer`, guard | `app.hours_revoke_approval`, guard, `hour_entries_revocation` and `hour_entries_lifecycle` checks |
| Service        | `assignReviewer`, `listReviewerOptions` (`src/server/training/hours.ts`)                         | `revokeApproval` (same file)                                                                      |
| API            | `POST hours/{entryId}/reviewer`, `GET my/enrollments/{id}/reviewers`                             | `POST hours/{entryId}/revoke`                                                                     |
| Server Actions | `assignReviewerAction`, reviewer field in `logHoursAction`                                       | `revokeApprovalAction`                                                                            |
| Screens        | Review page (assign form, "Assigned to me"), My training (reviewer picker)                       | Review page (revoke form), My training, ledgers                                                   |
| Tests          | `tests/db/hour-reviewers.test.ts`, `review-queue.test.ts`                                        | `tests/db/hours-revocation.test.ts`                                                               |

The guard trigger `app.hour_entries_guard` is last defined in `0022`; it contains both stages'
rules.

## Stage 10.4 — requirements

| #   | Requirement                                                | Result | Evidence                                                                                                                                                                                                                   |
| --- | ---------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Managers can assign reviewers to submitted entries         | PASS   | `hours_assign_reviewer` allows owner/admin/coordinator only, submitted entries only. Probe: coordinator assigns an active trainer.                                                                                         |
| 2   | Managers can reassign                                      | PASS   | Same function; the guard allows the change only on its own. Probe: reassign to a second trainer, stored value updated.                                                                                                     |
| 3   | Only active trainers of the entry's cohort can be assigned | PASS   | `is_active_cohort_trainer` checked in the function **and** the guard (also on insert). Probes: a non-trainer assessor, the learner themself and another organization's user are all refused.                               |
| 4   | Learners cannot assign or change reviewers                 | PASS   | Learners may only pick an active trainer **when logging** (by design). Afterwards: the function returns nothing for them, the app role has no `UPDATE` right (42501), and the guard refuses even a direct database change. |
| 5   | "Assigned to me" shows the right entries                   | PASS   | The queue filters on the **effective** reviewer (an active trainer assignment matching the stored reviewer). Probe: each trainer sees only their own entry. Test file `review-queue` covers it with filters combined.      |
| 6   | Assignment is audited                                      | PASS   | `hours.reviewer_assigned` with actor, reviewer and previous reviewer. Probe: assign + reassign = 2 events, correct details. A no-change "assignment" is not audited (nothing happened).                                    |
| 7   | No bypass through direct API requests                      | PASS   | `POST hours/{entryId}/reviewer` requires `cohorts:manage`; the database checks the role again. Probe: an assessor — even a cohort trainer — gets nothing.                                                                  |
| 8   | Database authorization and tenant isolation                | PASS   | The organization must be the caller's current one (from the session). Probes: another organization's owner gets nothing, whether naming organization A or their own.                                                       |

## Stage 10.5 — requirements

| #   | Requirement                                    | Result | Evidence                                                                                                                                                                                                                     |
| --- | ---------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Only managers can revoke approved entries      | PASS   | `hours_revoke_approval` checks owner/admin/coordinator; API requires `cohorts:manage`; the revoke form only shows for them. Probes: trainer, other assessor and learner all get nothing.                                     |
| 2   | A reason is mandatory                          | PASS   | Checked by the server (Zod), the function, the guard and a CHECK constraint (any whitespace-only text counts as empty; maximum 1000 characters). Probes: `""`, spaces, tabs/newlines and 1001 characters all refused.        |
| 3   | The original approval is preserved             | PASS   | The guard keeps `reviewed_at`, `reviewed_by_user_id` and `review_note`; who and when revoked are set by the database. Probe confirmed all three unchanged. Nothing is deleted.                                               |
| 4   | Revoked entries excluded from approved totals  | PASS   | Every total counts `status = 'approved'` only: `totalsOf`, `cohortHourTotals`, the ledger, the progress loader and the live-progress snapshot (`0017`). Probe: 60 revoked + 30 approved → approved total 30.                 |
| 5   | Revoked entries excluded from progress         | PASS   | Same rule in `src/server/training/progress.ts` (`loadHours`). Tests in `hours-revocation` compare learner totals, review totals, cohort and enrollment progress before and after revoking.                                   |
| 6   | Revocation is audited                          | PASS   | `hours.approval_revoked` with ids, minutes and status change — **without the reason**. Probe: exactly one event, reason absent.                                                                                              |
| 7   | No bypass through direct API or database calls | PASS   | Probes: the app role cannot `UPDATE` (42501); a direct database change by an assessor is refused by the guard; another organization gets nothing.                                                                            |
| 8   | A revoked entry cannot become approved again   | PASS   | `hours_review` only acts on submitted entries; the guard refuses any change once revoked. Probes: re-approve via the function, direct change to approved, direct change back to submitted, and revoking twice — all refused. |

## Tests executed (local test database, default time limits, `REQUIRE_DATABASE_TESTS=1`)

| File                                      |  Passed | Failed | Skipped |
| ----------------------------------------- | ------: | -----: | ------: |
| `tests/db/hour-reviewers.test.ts`         |      17 |      0 |       0 |
| `tests/db/hours-revocation.test.ts`       |      15 |      0 |       0 |
| `tests/db/review-queue.test.ts`           |      20 |      0 |       0 |
| `tests/db/hours-audit.test.ts`            |      20 |      0 |       0 |
| `tests/db/hours-ledger.test.ts`           |      21 |      0 |       0 |
| `tests/db/hours-rls.test.ts`              |      55 |      0 |       0 |
| `tests/db/hours-api.test.ts`              |      27 |      0 |       0 |
| `tests/db/training-ui.test.ts`            |      22 |      0 |       0 |
| `tests/db/progress-loaders.test.ts`       |      13 |      0 |       0 |
| `tests/db/my-progress.test.ts`            |      12 |      0 |       0 |
| `tests/db/progress-publisher.test.ts`     |      23 |      0 |       0 |
| `tests/db/rls.test.ts`                    |      33 |      0 |       0 |
| `tests/db/rls-helper-role.test.ts`        |       4 |      0 |       0 |
| `tests/db/enrollments-rls.test.ts`        |      58 |      0 |       0 |
| `tests/db/schema-integrity.test.ts`       |       7 |      0 |       0 |
| `tests/orgs/training-permissions.test.ts` |      51 |      0 |       0 |
| `tests/authz/permissions.test.ts`         |     101 |      0 |       0 |
| **Total**                                 | **499** |  **0** |   **0** |

Independent probes: **35 passed, 0 failed**.

Code quality: Prettier — passed; TypeScript — passed; ESLint — 0 errors, 2 warnings (below).

## Security gaps

None found that let a user get around the rules through the app, the API or the app's database
role. Points worth knowing (by design, not defects):

- A **database superuser** acting by hand (for example from a console) can make a permitted
  change without an audit event. The app never uses a superuser; this is normal for any database.
- The stored reviewer id stays after a trainer's assignment ends (kept as history), but it stops
  being "effective": the entry then shows as unassigned and leaves that person's "Assigned to me"
  list. Anyone allowed to review can still review it.

## Missing functionality / limitations (not required by 10.4 or 10.5)

- Revoking is final: there is no "undo"; the learner must log new hours.
- Neither assigning nor revoking checks whether the cohort or enrollment has ended.
- The cohort hours API (`GET cohorts/{cohortId}/hours`) supports `status` and `assigned=me` but
  not the newer category/sort/paging options of the review page (Stage 10.8).
- No notification is sent to the learner or reviewer.

## Existing warnings (not from Stages 10.4 or 10.5)

- ESLint: 2 warnings in `src/server/training/progress.ts` (lines 398 and 535, unused `_e`), from
  Stage 8 (commit `e5302bc`). Harmless; left unchanged.

## Final recommendation

Both stages meet every listed requirement, enforced in the database as well as in the app, with
passing tests and independent probes. **Stages 10.4 and 10.5 can be considered complete.** No
fixes are needed.
