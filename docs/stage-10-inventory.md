# Stage 10 — Training hours inventory

This document describes how training hours work in CredentialTrack: the data, the rules, the
code and the tests. It was written after Stage 10 was finished (commit `f9810b9`, 2026-12-03)
and describes the code **as it is now**. Where something was added by a later Stage 10 step,
the step is named.

Related documents:

- [Hours categories and approval permissions](stage-10-hours-categories-and-approval.md) —
  technical notes for Stages 10.2 and 10.3
- [Manual testing guide](stage-10-manual-testing.md) — step-by-step checks for all of Stage 10

## 1. The hours workflow in plain words

1. A **learner** who is enrolled in an **active cohort** logs time: date, minutes (1–720),
   description, **category** (Stage 10.2) and optionally a **reviewer** (Stage 10.4). The entry
   starts as **submitted**.
2. While it is submitted, the learner can **edit** it or **withdraw** it.
3. **Staff review** it: they **approve** it (optional note) or **reject** it (reason required).
   Who may review is decided by the database (Stage 10.3, see section 4).
4. Approved minutes count toward the program's **minimum hours** and the learner's progress.
   Submitted minutes are shown as "pending" and never count.
5. A coordinator, admin or owner can **revoke** an approval with a reason (Stage 10.5). The
   entry stays as history but stops counting.
6. Every change writes an **audit event**, without any free text (Stage 10.7).

Statuses: `submitted` → `approved` / `rejected` / `withdrawn`; `approved` → `revoked`. Nothing
else is possible (database lifecycle check and guard trigger).

## 2. Database structure

### Table `hour_entries` (created in `drizzle/0009_hour_entries.sql`)

| Column                                                  | Meaning                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------- |
| `id`, `organization_id`, `enrollment_id`                | Identity and tenant. The enrollment must belong to the same organization. |
| `learner_user_id`                                       | Whose hours these are (always the logged-in learner when created).        |
| `activity_date`, `minutes`, `description`               | The details. Minutes 1–720; description up to 1000 characters.            |
| `category`                                              | Stage 10.2. Enum `hour_category`, required, default `other`.              |
| `status`                                                | Enum `hour_entry_status`.                                                 |
| `assigned_reviewer_user_id`                             | Stage 10.4. Optional reviewer (an active trainer of the cohort).          |
| `reviewed_at`, `reviewed_by_user_id`, `review_note`     | Set by the database when approved or rejected.                            |
| `withdrawn_at`                                          | Set by the database when withdrawn.                                       |
| `revoked_at`, `revoked_by_user_id`, `revocation_reason` | Stage 10.5. Set when an approval is revoked.                              |
| `created_at`, `updated_at`                              | Timestamps (`created_at` is shown as "submitted").                        |

Named rules on the table: `hour_entries_minutes_range`, `hour_entries_description_length`,
`hour_entries_review_note_length`, `hour_entries_lifecycle`, `hour_entries_revocation`,
`hour_entries_no_self_review`, plus the enrollment foreign key and index.

### Migrations that touch hours

| Migration | Stage | What it does                                                            |
| --------- | ----- | ----------------------------------------------------------------------- |
| `0009`    | 6.7   | Table, row-level security, guard trigger, trusted functions             |
| `0019`    | 10.2  | `hour_category` enum and `category` column                              |
| `0020`    | 10.3  | `app.can_review_hours`; review limited to cohort trainers for assessors |
| `0021`    | 10.4  | Reviewer assignment                                                     |
| `0022`    | 10.5  | Revoking approvals                                                      |
| `0023`    | 10.6  | Reviewer names on the learner's own ledger                              |
| `0024`    | 10.7  | Audit history functions and index                                       |

All migrations are append-only: a CI check (`npm run db:check:migrations`) fails if a committed
migration changes.

### Trusted database functions (all hours-related)

All are `SECURITY DEFINER`, owned by the helper role `credentialtrack_rls`, with
`search_path = pg_catalog`, and **not** executable by everyone (`PUBLIC`).

| Function                                                                                  | Purpose                                                    |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `app.learner_can_view_hours`                                                              | May the calling learner see this enrollment's hours?       |
| `app.learner_can_log_hours`                                                               | May the calling learner log hours on this enrollment?      |
| `app.lock_for_hours`                                                                      | Locks cohort then enrollment (fixed lock order); internal  |
| `app.hours_edit`                                                                          | Learner edits own submitted entry (incl. category)         |
| `app.hours_withdraw`                                                                      | Learner withdraws own submitted entry                      |
| `app.hours_review`                                                                        | Approve or reject (checks `can_review_hours`)              |
| `app.can_review_hours`                                                                    | Stage 10.3: may the caller review this enrollment's hours? |
| `app.hour_entries_guard`                                                                  | Trigger: checks every insert and update; internal          |
| `app.hours_assign_reviewer`, `app.hours_reviewer_options`, `app.is_active_cohort_trainer` | Stage 10.4                                                 |
| `app.hours_revoke_approval`                                                               | Stage 10.5                                                 |
| `app.my_hour_reviewer_names`                                                              | Stage 10.6                                                 |
| `app.hours_entry_history`, `app.my_hours_entry_history`, `app.hours_audit_safe_details`   | Stage 10.7                                                 |

## 3. Code structure

### Server

| File                                    | Contents                                                                       |
| --------------------------------------- | ------------------------------------------------------------------------------ |
| `src/server/training/hours.ts`          | Validation schemas (Zod), log/edit/withdraw/review/assign/revoke, lists, queue |
| `src/server/training/views.ts`          | Page data for the review page and My training                                  |
| `src/server/training/ledger.ts`         | Approved-hours ledger (Stage 10.6)                                             |
| `src/server/training/hours-audit.ts`    | Audit history (Stage 10.7)                                                     |
| `src/server/training/progress*.ts`      | Progress (only approved minutes count)                                         |
| `src/server/training/ui-permissions.ts` | Which permission each page and action needs                                    |
| `src/server/authz/permissions.ts`       | Role → permission matrix                                                       |
| `src/server/errors.ts`                  | Turns known database rule messages into safe, friendly messages                |

### API routes (`src/app/api/v1/orgs/[slug]/...`)

| Route                                    | Method    | Permission checked first                                 |
| ---------------------------------------- | --------- | -------------------------------------------------------- |
| `my/enrollments/{id}/hours`              | GET, POST | `hours:submit-own` (learner: list and log own hours)     |
| `my/hours/{entryId}`                     | PATCH     | `hours:submit-own` (edit own submitted entry)            |
| `my/hours/{entryId}/withdraw`            | POST      | `hours:submit-own`                                       |
| `my/enrollments/{id}/reviewers`          | GET       | `hours:submit-own` (reviewer choices, 10.4)              |
| `enrollments/{id}/hours`                 | GET       | `enrollments:view` (staff)                               |
| `hours/{entryId}`                        | GET       | `enrollments:view` (staff)                               |
| `cohorts/{cohortId}/hours`               | GET       | `hours:approve` (review queue)                           |
| `hours/{entryId}/approve`, `.../reject`  | POST      | `hours:approve`, then the database (`can_review_hours`)  |
| `hours/{entryId}/reviewer`, `.../revoke` | POST      | `cohorts:manage` (owner, admin, coordinator; 10.4, 10.5) |

Server Actions for the pages are in `src/app/org/[slug]/_training/actions.ts`.

### Pages (`src/app/org/[slug]/...`)

| Page                               | Who                                            |
| ---------------------------------- | ---------------------------------------------- |
| `my-training`                      | Learner: log, edit, withdraw, choose reviewer  |
| `my-hours`, `my-hours/{entryId}`   | Learner: ledger and entry history (10.6, 10.7) |
| `my-progress`                      | Learner                                        |
| `cohorts/{cohortId}/hours`         | Staff: review queue                            |
| `enrollments/{enrollmentId}/hours` | Staff: ledger                                  |
| `hours/{entryId}/history`          | Staff: entry history                           |
| `audit/hours`                      | Owner, admin                                   |

Display helpers: `_training/hours-format.ts` (category labels, review-button rule),
`ledger-ui.tsx`, `hours-audit-format.ts`, `review-queue-format.ts`.

## 4. Roles, permissions and security

### Roles (no new roles were added in Stage 10)

| Role        | Hours permissions                                                                       |
| ----------- | --------------------------------------------------------------------------------------- |
| owner       | View all, review all, assign reviewers, revoke, audit log (`audit:view`, 10.7)          |
| admin       | Same as owner for hours                                                                 |
| coordinator | View all, review all, assign reviewers, revoke                                          |
| assessor    | View all; **review only as an active trainer of the entry's cohort** (10.3)             |
| learner     | Log, edit, withdraw and see **own** hours only (`hours:submit-own`, `records:view-own`) |

### How tenant isolation and authorization are enforced

1. **The session decides the organization and user.** Pages and API routes check the signed-in
   user's membership with `requireOrgPermission` / `checkOrgPermission`. The organization id
   comes from the database, never from the request.
2. **Every database transaction carries that context** (`app.user_id`, `app.org_id`), set
   transaction-locally in `src/server/db/context.ts`.
3. **Row-level security** on `hour_entries` (enabled and forced): staff of the current
   organization see its entries; a learner sees only their own, while allowed.
4. **The app's database role cannot update hour entries at all.** Every change goes through a
   trusted function, and the **guard trigger** re-checks every insert and update.
5. **`app.has_org_role`** requires an **active** membership in an **active** organization.
6. Friendly error messages never include database details (`src/server/errors.ts`).

## 5. Tests

| File                                        | What it covers                         | Result today |
| ------------------------------------------- | -------------------------------------- | ------------ |
| `tests/db/hours-rls.test.ts`                | RLS, guard, locking, races, privileges | 55 passed    |
| `tests/db/hours-api.test.ts`                | API routes for learners and staff      | 27 passed    |
| `tests/db/training-ui.test.ts`              | Server Actions and page data           | 22 passed    |
| `tests/db/hour-categories.test.ts`          | Stage 10.2                             | 9 passed     |
| `tests/db/hours-review-permissions.test.ts` | Stage 10.3                             | 13 passed    |
| `tests/training/hours-inputs.test.ts`       | Input validation                       | 18 passed    |
| `tests/orgs/training-permissions.test.ts`   | Page/action permission table           | 51 passed    |
| `tests/authz/permissions.test.ts`           | Role → permission matrix               | 101 passed   |

Later Stage 10 steps have their own files: `hour-reviewers`, `hours-revocation`,
`hours-ledger`, `hours-audit`, `review-queue` (all in `tests/db`).

## 6. Baseline and verification results

- **Original Stage 10.1 baseline (before any Stage 10 change):** run in the development session
  and reported at the time; the exact counts were not saved in a document. (The first attempt
  ran with the test database stopped, so 0 database tests ran; it was rerun with the database
  started.) This document does not repeat numbers that were not recorded.
- **Re-run for this document (2026-12-03, local test database, `REQUIRE_DATABASE_TESTS=1`):**
  the 8 files in section 5 — **296 passed, 0 failed, 0 skipped**.
- **Stage 10.9 final checks (2026-12-03):** full suite **1,813 passed, 0 failed, 0 skipped**
  (104 files); fresh RDS-like database: all 25 migrations applied, **877** database tests passed.
- **CI** for the Stage 10 commit: GitHub Actions run 47071093228 — all 3 jobs passed.

### Existing warnings (not from Stage 10)

- ESLint: 2 warnings in `src/server/training/progress.ts` (lines 398 and 535, unused `_e` when
  removing a field from an object). From Stage 8 (commit `e5302bc`); harmless; left as is.

## 7. Risks and recommendations

- **Keep the database as the gate.** Any new way to change hours must be a trusted function
  checked by the guard; never grant the app role `UPDATE` on `hour_entries`.
- **Enum values in migrations:** a new enum value cannot be used in the same migration
  transaction. Compare `status::text` (see `0022`) when adding values.
- **One rule in two places:** the "may review" rule exists in the database
  (`app.can_review_hours`) and, for showing buttons only, in `canReviewHours`
  (`hours-format.ts`). The database decides; tests cover both.
- **Test gap (small):** the database accepts exactly the five categories (tested), and tests log
  `online`, `supervised_placement`, the default `other` and edit to `practical`, but no single
  test submits **every** category one by one. Worth adding when this area is next changed.
- **Machine limits:** on the development laptop, some timing-sensitive tests can hit the 5-second
  limit when the machine is busy, and the production build can run out of memory; both pass on
  CI.
