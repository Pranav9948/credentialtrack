# Stage 11 — Design: assessments, attempts and eligibility

- **Status:** Stage 11.1 design only — no application code, no migrations.
- **Date:** 2026-12-04. Based on `main` at commit `7fce8b6` (Stage 10 complete, CI green).
- **Next migrations:** `0026` assessments, `0027` attempts and scoring (later: `0028`+ for
  requirements, eligibility and certificates).

This document explains how assessments, attempts and the future eligibility engine will work,
re-using the patterns that already protect training hours and completions. It is written in
plain English with examples; the precise SQL comes in Stages 11.2 and 11.3.

---

## 1. Project architecture findings (what exists today)

| Area                           | What the code does today                                                                                                                                                                                                                                                                                                                                                               | Where                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Roles                          | Five roles: `owner`, `admin`, `coordinator`, `assessor`, `learner`. **There is no "trainer" role**: a trainer is an _assessor_ with an **active row in `cohort_trainers`** for a cohort. Only active assessors can be assigned as trainers.                                                                                                                                            | `src/server/authz/permissions.ts`, `drizzle/0013_cohort_trainers.sql` |
| Permissions                    | Already defined and **not yet used for anything assessment-related**: `assessments:conduct` (owner, admin, coordinator, assessor — today used for recording course/module completions) and `certificates:issue` (owner, admin, coordinator — unused). `programs:manage` = owner, admin, coordinator.                                                                                   | `permissions.ts`                                                      |
| Platform admins                | No exception in any training policy: they cannot read or change training data.                                                                                                                                                                                                                                                                                                         | `drizzle/0006`, every training migration                              |
| Programmes / courses / modules | Tenant-scoped tables with `active`/`archived` status; archiving instead of deleting; composite keys `(organization_id, …, id)` so a child row can only point at a parent **in the same organization**.                                                                                                                                                                                 | `0007`, `0011`                                                        |
| Requirements                   | `credential_requirements` with kinds `min_hours`, `course`, `module`; one active row per kind/target (partial unique indexes); removal = `archived`. Learners cannot read the table; they get their requirements through the trusted function `app.my_progress_requirements`.                                                                                                          | `0012`, `0016`                                                        |
| Enrollments                    | `active` / `completed` / `withdrawn`; `created_at` (enrolled), `completed_at`, `withdrawn_at`. A user's enrollment survives a role change (a learner promoted to assessor still has it).                                                                                                                                                                                               | `0008`                                                                |
| Approved hours                 | Only `status = 'approved'` counts (revoked, rejected, submitted, withdrawn never count). Categories: `classroom`, `practical`, `online`, `supervised_placement`, `other`.                                                                                                                                                                                                              | `0009`, `0019`–`0022`, `progress.ts`                                  |
| Completions (closest analogue) | Staff record a course/module completion for a learner. `app.can_record_completion` = owner/admin/coordinator **or** an assessor who is an active trainer of the learner's cohort. `app.lock_enrollment_for_completion` locks the enrollment **FOR SHARE** first (so withdrawing/completing cannot race). A guard trigger sets who/when; no DELETE for anyone; "revoked" keeps history. | `0015`                                                                |
| Hours (Stage 10 standard)      | The app role has **no UPDATE** on `hour_entries`; every change goes through a `SECURITY DEFINER` function owned by `credentialtrack_rls` with `search_path = pg_catalog`, no `PUBLIC` execute; the **guard trigger** re-checks every write; decisions lock the row (`FOR UPDATE`) and write the change and its **audit event in the same transaction**.                                | `0009`, `0020`–`0022`                                                 |
| Audit                          | `audit_events` (insert-only for the app; only owners/admins read). Actions like `hours.approved`; details never contain free text. Per-entry history through trusted functions.                                                                                                                                                                                                        | `0002`, `0006`, `0024`                                                |
| RLS helper role                | Every RLS table gets `rls_helper_all` for `credentialtrack_rls` (RDS has no BYPASSRLS).                                                                                                                                                                                                                                                                                                | `0014`                                                                |
| Tests                          | Real local test database, app role, `REQUIRE_DATABASE_TESTS=1`; RLS, guard, race and API tests per feature; fresh-database check on a throwaway PostgreSQL 17.                                                                                                                                                                                                                         | `tests/db/*`                                                          |
| UI / API                       | Server Components + Server Actions (`ActionForm`), `apiRoute` with Zod (strict) and `withMeta` paging; permissions in `ui-permissions.ts`; friendly database messages in `errors.ts`.                                                                                                                                                                                                  | `src/app`, `src/server/api`                                           |
| File storage                   | Stage 9 storage layer (local now, private S3 later) — needed for certificates (11.7), not for 11.2/11.3.                                                                                                                                                                                                                                                                               | `src/server/storage`                                                  |

## 2. What will be re-used (not rebuilt)

- **Authorization:** the existing permissions `programs:manage`, `programs:view`,
  `assessments:conduct`, `enrollments:view`, `cohorts:manage`, `records:view-own`. **No new
  permission is needed** for 11.2/11.3.
- **Trainer rule:** the same rule as completions and hour approval (manager, or active cohort
  trainer). It gets its own small function `app.can_record_assessment` (like 10.3's
  `can_review_hours`) so it can evolve separately.
- **Learner visibility:** `app.learner_can_view_hours(org, enrollment)` — the rule that already
  decides whether a learner may still see their own hours/completions.
- **Patterns:** composite tenant foreign keys, archive-not-delete, guard triggers, trusted
  `SECURITY DEFINER` functions, `rls_helper_all`, audit actions without free text, row locks for
  concurrency, `ActionForm` with `lockAfterSuccess`, strict Zod API schemas, `withMeta` paging.

---

## 3. Assessment data model

An **assessment** belongs to one **programme** and may be linked to one **course** of that
programme. It has a title, an optional description, a **pass mark** (whole percent), a **maximum
number of attempts**, a status (`active` / `archived`) and one or more **criteria**.

Example — _Clinical Hand Hygiene_, pass mark 70 %, max 3 attempts:

|   # | Criterion                     | Max points |
| --: | ----------------------------- | ---------: |
|   1 | Hand preparation              |         10 |
|   2 | Correct handwashing technique |         20 |
|   3 | Infection prevention          |         20 |
|   4 | Final evaluation              |         50 |
|     | **Total possible**            |    **100** |

### Limits (validated in the app with Zod **and** in the database with CHECKs)

| Field                 | Rule                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| Title                 | 1–200 characters, no control characters; unique (case-insensitive) among the programme's **active** assessments |
| Description           | optional, up to 2000 characters                                                                                 |
| Pass mark             | whole number **1–100**                                                                                          |
| Max attempts          | whole number **1–10**                                                                                           |
| Course                | optional; must be a course **of the same programme and organization**, active when linked                       |
| Criteria              | **1–50** per assessment                                                                                         |
| Criterion name        | 1–200 characters; unique (case-insensitive) within the assessment                                               |
| Criterion max points  | whole number **1–1000**                                                                                         |
| Total possible points | sum of the criteria's max points (1–50 000) — always **calculated**, never typed in                             |

## 4. Assessment criteria design

- Criteria are rows in their own table (`assessment_criteria`), ordered by `position`.
- **Total possible points** = `SUM(max_points)` of the assessment's criteria, calculated by the
  database when an attempt is recorded and **stored on the attempt** (a snapshot).
- **Editing rules:**
  - **Before the first attempt** (no attempt rows at all): criteria may be added, renamed,
    re-pointed, reordered and removed; pass mark may change.
  - **After the first attempt:** criteria and pass mark are **frozen** (database guard). Title,
    description, course link and max attempts may still change. To change the scoring, archive the
    assessment and create a new one. _Why:_ a recorded result must always mean the same thing;
    frozen criteria keep history honest.
- **Archived assessments** receive **no new attempts**; their attempts stay visible as history.
  An assessment cannot be archived while an **active requirement** points at it (from 0028 on) —
  otherwise learners could never meet that requirement.
- Nothing is deleted except criteria **before** any attempt exists.

## 5. Assessment attempt workflow

1. A staff member opens a learner (enrollment) and chooses an **active** assessment of the
   learner's programme.
2. They enter **points for every criterion** (whole numbers) and an optional short note.
3. The server calls the trusted function `app.record_assessment_attempt`. **The browser sends only
   the points**; the database:
   - checks the caller may assess this learner (manager, or active trainer of the cohort), and is
     **not the learner**;
   - locks the enrollment `FOR SHARE` (it must be **active**; withdrawing or completing waits);
   - checks the assessment is **active**, belongs to the learner's programme and organization;
   - checks **every** criterion is scored **exactly once**, no unknown criteria, each
     `0 ≤ points ≤ max_points`;
   - checks the **attempt limit**;
   - calculates totals, percentage and pass/fail; stores the attempt, its per-criterion scores and
     an audit event — **all in one transaction**.
4. The result is shown: "Attempt 2 recorded: 72/100 (72 %) — **passed**."
5. A recorded attempt **cannot be edited** (no UPDATE privilege; the guard refuses any change
   except voiding).
6. A manager may **void** an attempt recorded in error, with a **reason**. It stays in history,
   marked voided, and no longer counts.

## 6. Scoring formula (whole numbers only)

```
total_points    = SUM(points)            over the attempt's criterion scores
possible_points = SUM(max_points)        of those criteria (snapshot at recording time)
score_percent   = FLOOR(total_points * 100 / possible_points)     -- whole percent, rounded DOWN
passed          = total_points * 100 >= pass_mark * possible_points  -- exact, no rounding
```

- `score_percent` is for display; `passed` uses **exact integer arithmetic**, so there are no
  floating-point surprises. Because the pass mark is a whole number, `passed` is always the same
  as `score_percent >= pass_mark` (rounding down never turns a fail into a pass).
- Both are **calculated by the database** (stored generated columns), never sent by the browser.

**Worked example 1** (Clinical Hand Hygiene, pass mark 70):
points 8 + 15 + 14 + 35 = **72** of **100** → `FLOOR(7200 / 100)` = **72 %**;
`72 × 100 = 7200 ≥ 70 × 100 = 7000` → **passed**.

**Worked example 2** (rounding): criteria max 80 + 120 = **200**, pass mark 70, points 60 + 79 =
**139** → `FLOOR(13900 / 200)` = `FLOOR(69.5)` = **69 %**; `13900 ≥ 14000`? **No → failed**.
The learner sees 69 %, below 70 — consistent.

**Worked example 3** (exactly the pass mark): 140 of 200 → **70 %**; `14000 ≥ 14000` → **passed**.

## 7. Pass/fail and the snapshot rule

Each attempt stores its own **pass mark** and **possible points** at the moment it was recorded.
Later edits cannot change an old result (and the freeze rule prevents most edits anyway). The
eligibility engine reads the stored `passed` value.

## 8. Attempt limit enforcement (including simultaneous submissions)

- **What counts:** every **non-voided** attempt counts toward `max_attempts`. A voided attempt
  ("recorded in error") does **not** use up an attempt _(decision — see §20)_.
- **Numbering:** each attempt gets `attempt_number = MAX(existing numbers for this learner and
assessment) + 1`, **including voided ones**, with a **unique** constraint on
  `(organization, enrollment, assessment, attempt_number)`.
- **Race protection:** two staff recording at the same moment both compute the same next number;
  the unique constraint lets **only one** insert succeed. The other fails cleanly and is turned
  into a friendly message ("Another attempt was just recorded for this learner — refresh and check
  before recording again."). No extra lock is needed, and the limit can never be exceeded.
- **Limit check:** inside the same function, before inserting: `COUNT(non-voided) < max_attempts`,
  plus the guard re-checks it on insert.
- **Max attempts lowered later:** existing attempts stay; only new attempts are refused.

Example: max 3. Attempts #1 failed, #2 voided (wrong learner), #3 failed, #4 passed → 3 counted
attempts (#1, #3, #4); a 5th is refused: "This learner has used all 3 attempts for this
assessment."

## 9. Attempt voiding and history

- **Who:** owner, admin, coordinator only (same as revoking an hour approval). _Why not
  assessors:_ an assessor could otherwise void a failed attempt to give extra tries.
- **How:** `app.void_assessment_attempt(org, attempt, reason)` — locks the attempt, requires
  status `recorded` and a non-blank reason (≤ 1000 characters), sets `voided_at`/`voided_by` from
  the database, writes the audit event.
- **History:** nothing is deleted; scores, totals, pass/fail and who recorded it stay. A voided
  attempt cannot be "un-voided" or voided twice.

## 10. Role permissions

| Action                                            | Platform admin | Owner | Admin | Coordinator | Assessor (trainer) | Assessor (not trainer) |       Learner       |
| ------------------------------------------------- | :------------: | :---: | :---: | :---------: | :----------------: | :--------------------: | :-----------------: |
| View assessments + criteria                       |       —        |   ✓   |   ✓   |      ✓      |         ✓          |           ✓            | own programme only¹ |
| Create / edit / archive assessment, edit criteria |       —        |   ✓   |   ✓   |      ✓      |         —          |           —            |          —          |
| Record an attempt                                 |       —        |   ✓   |   ✓   |      ✓      |  ✓ (own cohorts)   |           —            |          —          |
| View attempts                                     |       —        |   ✓   |   ✓   |      ✓      |         ✓          |           ✓            |      own only¹      |
| Void an attempt                                   |       —        |   ✓   |   ✓   |      ✓      |         —          |           —            |          —          |
| Assess themselves                                 |       —        |   ✗   |   ✗   |      ✗      |         ✗          |           ✗            |          ✗          |

¹ Through a trusted function and RLS, while `app.learner_can_view_hours` allows (same rule as their
hours). Learners never read the assessment tables directly.

Permissions used (existing, unchanged): manage = `programs:manage`; view = `programs:view`
(staff) / `records:view-own` (learner); record = `assessments:conduct` + database trainer rule;
view attempts = `enrollments:view`; void = `cohorts:manage`.

## 11. Tenant isolation

- Every table has `organization_id`; every foreign key is **composite** with it, so a row can only
  point at parents of the **same** organization (as completions and hours do).
- RLS (enabled **and forced**) on every new table: rows visible only when
  `organization_id = app.current_org_id()` and the caller's active membership allows it.
- Trusted functions start with `p_org_id = app.current_org_id()` and return nothing otherwise —
  another organization's ids behave like unknown ids (404 in the app).
- The organization and user always come from the signed-in session (`withDbContext`), never from
  the request.

## 12. Audit history

New actions (insert-only, same table and rules as Stage 10 — details never contain free text):

| Action                                           | Details (allowlisted, no titles/notes/reasons)                                                                         |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `assessment.created`                             | assessmentId, programId, courseId, passMark, maxAttempts, criteriaCount, possiblePoints                                |
| `assessment.updated`                             | assessmentId, changed field **names**, passMark, maxAttempts                                                           |
| `assessment.archived` / `assessment.reactivated` | assessmentId                                                                                                           |
| `assessment.criteria_changed`                    | assessmentId, criteriaCount, possiblePoints                                                                            |
| `assessment.attempt_recorded`                    | attemptId, assessmentId, enrollmentId, learnerUserId, attemptNumber, totalPoints, possiblePoints, scorePercent, passed |
| `assessment.attempt_voided`                      | attemptId, assessmentId, enrollmentId, learnerUserId, attemptNumber                                                    |

Titles, criterion names, notes and void reasons stay on their own rows (they may contain personal
remarks). The Stage 10.7 per-entry history pattern can be extended to attempts later.

---

## 13. Proposed migration 0026 — assessments

**Enum:** re-use `program_status` (`active`, `archived`) for assessment status.

### Table `assessments`

| Column                     | Type                                       | Notes                                                                                      |
| -------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `id`                       | uuid PK default `gen_random_uuid()`        |                                                                                            |
| `organization_id`          | uuid NOT NULL                              |                                                                                            |
| `program_id`               | uuid NOT NULL                              | FK `(organization_id, program_id)` → `programs(organization_id, id)` ON DELETE CASCADE     |
| `course_id`                | uuid NULL                                  | FK `(organization_id, program_id, course_id)` → `courses(organization_id, program_id, id)` |
| `title`                    | text NOT NULL                              | CHECK 1–200 chars                                                                          |
| `description`              | text NULL                                  | CHECK ≤ 2000                                                                               |
| `pass_mark`                | smallint NOT NULL                          | CHECK 1–100                                                                                |
| `max_attempts`             | smallint NOT NULL                          | CHECK 1–10                                                                                 |
| `status`                   | `program_status` NOT NULL default `active` |                                                                                            |
| `created_by_user_id`       | uuid NULL                                  | FK users ON DELETE SET NULL                                                                |
| `created_at`, `updated_at` | timestamptz                                | timestamps trigger                                                                         |

Unique: `(organization_id, id)` and `(organization_id, program_id, id)` (targets for composite
FKs); partial unique `(organization_id, program_id, lower(title)) WHERE status = 'active'`.
Index: `(organization_id, program_id)`, `(organization_id, course_id)`.

### Table `assessment_criteria`

| Column                     | Type              | Notes                                                                                        |
| -------------------------- | ----------------- | -------------------------------------------------------------------------------------------- |
| `id`                       | uuid PK           |                                                                                              |
| `organization_id`          | uuid NOT NULL     |                                                                                              |
| `assessment_id`            | uuid NOT NULL     | FK `(organization_id, assessment_id)` → `assessments(organization_id, id)` ON DELETE CASCADE |
| `position`                 | smallint NOT NULL | CHECK 1–50                                                                                   |
| `name`                     | text NOT NULL     | CHECK 1–200                                                                                  |
| `max_points`               | integer NOT NULL  | CHECK 1–1000                                                                                 |
| `created_at`, `updated_at` | timestamptz       |                                                                                              |

Unique: `(organization_id, id)`, `(organization_id, assessment_id, id)`,
`(organization_id, assessment_id, position)`, `(organization_id, assessment_id, lower(name))`.

### Security

- **Grants:** app role `SELECT, INSERT` and column-limited `UPDATE` on both tables (like courses);
  `DELETE` on `assessment_criteria` only (guarded). Helper role `SELECT`.
- **RLS:** select — staff (`owner, admin, coordinator, assessor`); insert/update/delete —
  `owner, admin, coordinator`; `rls_helper_all`. No learner policy (learners use a function).
- **Guard triggers:**
  - `assessments_guard`: identity (organization, programme) never changes; new assessment needs an
    **active programme**; a linked course must be **active** and of the same programme;
    `created_by` = caller; status `active ↔ archived` only.
  - `assessment_criteria_guard`: assessment must be **active**; ≤ 50 criteria; (from 0027)
    **no change at all once any attempt exists**.
- **Trusted function (read, learners):** `app.my_assessments(p_org_id, p_enrollment_id)` →
  active assessments of the learner's programme with title, pass mark, max attempts, possible
  points and criteria (name, max points) — only for the caller's own visible enrollment.
- **Audit:** written by the service in the same transaction (as `hours.submitted` is today), or by
  the guard — decided in 11.2.

## 14. Proposed migration 0027 — attempts and scoring

**Enum:** `assessment_attempt_status` = `recorded`, `voided`.

### Table `assessment_attempts`

| Column                                          | Type                                                                                         | Notes                                                                                                                  |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`                                            | uuid PK                                                                                      |                                                                                                                        |
| `organization_id`                               | uuid NOT NULL                                                                                |                                                                                                                        |
| `assessment_id`                                 | uuid NOT NULL                                                                                | FK `(organization_id, assessment_id)` → assessments                                                                    |
| `enrollment_id`                                 | uuid NOT NULL                                                                                |                                                                                                                        |
| `learner_user_id`                               | uuid NOT NULL                                                                                | FK `(organization_id, enrollment_id, learner_user_id)` → `enrollments(organization_id, id, user_id)` ON DELETE CASCADE |
| `attempt_number`                                | smallint NOT NULL                                                                            | CHECK ≥ 1                                                                                                              |
| `total_points`                                  | integer NOT NULL                                                                             | CHECK `0 ≤ total_points ≤ possible_points`                                                                             |
| `possible_points`                               | integer NOT NULL                                                                             | CHECK 1–50 000 (snapshot)                                                                                              |
| `pass_mark`                                     | smallint NOT NULL                                                                            | CHECK 1–100 (snapshot)                                                                                                 |
| `score_percent`                                 | smallint **GENERATED ALWAYS AS** `(total_points * 100 / possible_points)` STORED             | integer division = rounding down                                                                                       |
| `passed`                                        | boolean **GENERATED ALWAYS AS** `(total_points * 100 >= pass_mark * possible_points)` STORED |                                                                                                                        |
| `note`                                          | text NULL                                                                                    | CHECK ≤ 1000                                                                                                           |
| `status`                                        | `assessment_attempt_status` NOT NULL default `recorded`                                      |                                                                                                                        |
| `recorded_by_user_id`                           | uuid NULL                                                                                    | FK users SET NULL; set by the database                                                                                 |
| `recorded_at`                                   | timestamptz NOT NULL default now()                                                           |                                                                                                                        |
| `voided_by_user_id`, `voided_at`, `void_reason` |                                                                                              | set only when voided                                                                                                   |

Constraints: unique `(organization_id, enrollment_id, assessment_id, attempt_number)`;
`assessment_attempts_no_self` CHECK `recorded_by_user_id IS DISTINCT FROM learner_user_id`;
void consistency CHECK (`recorded` ⇒ void fields NULL; `voided` ⇒ `voided_at` and a non-blank
reason ≤ 1000). Indexes: `(organization_id, enrollment_id, assessment_id)`,
`(organization_id, assessment_id)`.

### Table `assessment_attempt_scores`

| Column            | Type             | Notes                                                                                                     |
| ----------------- | ---------------- | --------------------------------------------------------------------------------------------------------- |
| `organization_id` | uuid NOT NULL    |                                                                                                           |
| `attempt_id`      | uuid NOT NULL    | FK `(organization_id, attempt_id)` → attempts ON DELETE CASCADE                                           |
| `criterion_id`    | uuid NOT NULL    | FK `(organization_id, assessment_id, criterion_id)` → criteria (so it must belong to the same assessment) |
| `assessment_id`   | uuid NOT NULL    | (for the FK above)                                                                                        |
| `points`          | integer NOT NULL | CHECK `0 ≤ points ≤ max_points`                                                                           |
| `max_points`      | integer NOT NULL | snapshot, CHECK 1–1000                                                                                    |

PK `(organization_id, attempt_id, criterion_id)` — each criterion once per attempt.

### Security

- **Grants:** app role **SELECT only** on both tables (no INSERT/UPDATE/DELETE): every write goes
  through trusted functions. Helper role: SELECT, INSERT, column-limited UPDATE.
- **RLS:** select — staff (`owner, admin, coordinator, assessor`) for the organization; a learner
  their own rows while `app.learner_can_view_hours` allows; `rls_helper_all`.
- **Trusted functions** (`SECURITY DEFINER`, owner `credentialtrack_rls`,
  `search_path = pg_catalog`, `REVOKE … FROM PUBLIC`, EXECUTE to the app role):
  - `app.can_record_assessment(org, enrollment)` — manager, or active cohort trainer (same rule
    as completions).
  - `app.record_assessment_attempt(org, enrollment, assessment, scores jsonb, note)` → attempt id
    (steps in §5; scores as `[{"criterionId": "…", "points": 8}, …]`).
  - `app.void_assessment_attempt(org, attempt, reason)` → attempt id.
- **Guard trigger** `assessment_attempts_guard`: on INSERT re-checks limit, self-assessment,
  active assessment/enrollment; on UPDATE allows **only** `recorded → voided` with a reason by a
  manager, setting who/when itself; refuses everything else. `assessment_criteria_guard` and
  `assessments_guard` are replaced to freeze criteria and pass mark once attempts exist.
- **Audit:** `assessment.attempt_recorded` / `assessment.attempt_voided`, written by the
  functions in the same transaction.

### Dependencies

`programs` ← `assessments` ← `assessment_criteria`; `enrollments` + `assessments` ←
`assessment_attempts` ← `assessment_attempt_scores` → `assessment_criteria`. 0027 needs 0026.
Lock order (no deadlocks): **enrollment (FOR SHARE) → assessment (FOR SHARE) → attempt row**.

---

## 15. API design (later steps; same `apiRoute` conventions)

| Route                                                                                | Method     | Permission                          | Purpose                                      |
| ------------------------------------------------------------------------------------ | ---------- | ----------------------------------- | -------------------------------------------- |
| `/api/v1/orgs/{slug}/programs/{programId}/assessments`                               | GET, POST  | `programs:view` / `programs:manage` | list / create (with criteria)                |
| `/api/v1/orgs/{slug}/assessments/{assessmentId}`                                     | GET, PATCH | `programs:view` / `programs:manage` | details / edit                               |
| `/api/v1/orgs/{slug}/assessments/{assessmentId}/criteria`                            | PUT        | `programs:manage`                   | replace criteria (only before attempts)      |
| `/api/v1/orgs/{slug}/assessments/{assessmentId}/status`                              | POST       | `programs:manage`                   | archive / reactivate                         |
| `/api/v1/orgs/{slug}/enrollments/{enrollmentId}/assessments`                         | GET        | `enrollments:view`                  | a learner's assessments and attempts (paged) |
| `/api/v1/orgs/{slug}/enrollments/{enrollmentId}/assessments/{assessmentId}/attempts` | POST       | `assessments:conduct` + DB rule     | record an attempt                            |
| `/api/v1/orgs/{slug}/assessment-attempts/{attemptId}/void`                           | POST       | `cohorts:manage`                    | void with reason                             |
| `/api/v1/orgs/{slug}/my/enrollments/{enrollmentId}/assessments`                      | GET        | `records:view-own`                  | learner: own assessments and results         |

All query/body schemas strict; lists paged with `withMeta`; errors through `errors.ts`.

## 16. UI design (later steps; existing patterns)

- **Programme page** → new "Assessments" section: list, **Create assessment** form (title, pass
  mark, max attempts, optional course, criteria rows), **Archive**.
- **Assessment page** `/org/{slug}/assessments/{id}`: criteria table with total possible points;
  edit (criteria locked after the first attempt, with an explanation).
- **Learner progress page** (staff) → "Assessments" section: each assessment with attempts used /
  allowed, best result, attempt history; **Record attempt** form (one points box per criterion,
  with its maximum) for those allowed; **Void** for managers (reason required). `ActionForm` with
  `lockAfterSuccess` prevents double submission; the database is the real guard.
- **My progress** (learner) → "Assessments": title, pass mark, attempts used / allowed, each
  attempt's points per criterion, percentage, passed / not passed, voided marked.

## 17. Eligibility engine design (future: 11.4–11.6)

**Principle:** the **database decides**; the TypeScript copy only explains (and tests prove both
agree). The screen never decides.

A learner (enrollment) is **eligible** when it is **not withdrawn** and **every active
requirement** of the programme is met:

| Requirement                                  | Met when                                                                        | Source                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------- |
| Minimum approved hours (`min_hours`, exists) | SUM(minutes) of **approved** entries ≥ `min_minutes`                            | `hour_entries` (status `approved` only) |
| Approved hours by category (new kind)        | SUM(minutes) of **approved** entries **in that category** ≥ minimum             | `hour_entries.category`                 |
| Course completion (`course`, exists)         | an **active** completion of that course                                         | `completions`                           |
| Module completion (`module`, exists)         | an **active** completion of that module                                         | `completions`                           |
| Assessment pass (new kind)                   | at least one **non-voided** attempt with `passed = true` _(decision — see §20)_ | `assessment_attempts`                   |
| Minimum duration (new kind, days)            | `now() ≥ enrolled_at + N days` _(start point — see §20)_                        | `enrollments.created_at`                |
| Enrollment state                             | status is not `withdrawn`                                                       | `enrollments`                           |

Example: requirements = 100 approved hours (6 000 min), Course A, pass Assessment X, 30 days.
A learner with 6 120 approved minutes, Course A completed, Assessment X attempt #2 passed (72 %),
enrolled 41 days ago, status active → **eligible**. If one approval is revoked and approved
minutes drop to 5 940 → **not eligible** ("Approved hours: 99 h of 100 h").

Responsibilities:

- **Database (0028+):** new requirement kinds (`assessment`, `category_hours`, `min_duration`)
  with their CHECKs/guards; `app.evaluate_eligibility(org, enrollment)` returning one row per
  requirement (met, current value, required value); the certificate function will call it
  **under locks** before issuing.
- **Application:** a pure evaluator in `progress-calc` style for the checklist display; loaders;
  tests that compare it with the database function on the same data.

## 18. Testing strategy (11.2 and 11.3)

Database integration tests (real test database, app role) and application tests (service, API,
Server Actions), following `hours-*` and `completions-*`:

| Area                    | Cases                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Creation and validation | create with criteria; pass mark 0/101/1.5 refused; max attempts 0/11 refused; criteria points 0/1001/-1 refused; 0 or 51 criteria refused; duplicate criterion names (case-insensitive) refused; duplicate active titles refused; course of another programme/organization refused; archived programme/course refused |
| Management permissions  | owner/admin/coordinator allowed; assessor and learner refused (app 403 **and** database); another organization: not found; direct INSERT/UPDATE as the app role refused by RLS/guard                                                                                                                                  |
| Freeze rule             | criteria and pass mark editable before the first attempt; refused after (function **and** direct UPDATE)                                                                                                                                                                                                              |
| Recording permissions   | manager allowed; active trainer allowed; trainer of another cohort / ended assignment / non-trainer assessor refused; learner refused; **self-assessment refused** (a learner later promoted to assessor and assigned as trainer)                                                                                     |
| Validation of scores    | missing criterion, extra/unknown criterion, criterion of another assessment, duplicate criterion, negative points, points above max, non-integer points — all refused; nothing stored, no audit                                                                                                                       |
| Scoring                 | worked examples 1–3 (72/100 pass, 139/200 = 69 % fail, 140/200 = 70 % pass); generated columns match; browser-sent totals ignored (the API has no such field)                                                                                                                                                         |
| Attempt limit           | max reached → refused; voided attempts not counted; numbering continues; lowering max blocks new attempts only                                                                                                                                                                                                        |
| Concurrency             | two staff record simultaneously at the last free attempt (two real connections) → exactly one succeeds, one friendly refusal, one audit event; record vs. withdraw-enrollment ordering (enrollment lock)                                                                                                              |
| Voiding                 | manager voids with reason; blank/missing reason refused; assessor and learner refused; void twice / un-void refused; history kept; audit without the reason                                                                                                                                                           |
| Archived                | no new attempts; old attempts visible; archive blocked while an active requirement points at it (0028)                                                                                                                                                                                                                |
| Audit                   | each action writes exactly one event with allowlisted details; no titles, notes or reasons                                                                                                                                                                                                                            |
| Learner visibility      | own attempts and scores only; another learner's: nothing; lost access (membership ended): nothing; staff-only fields not exposed                                                                                                                                                                                      |
| Tenant isolation        | every function and route with another organization's ids → nothing / 404                                                                                                                                                                                                                                              |
| Security metadata       | functions: helper-role owner, fixed `search_path`, no `PUBLIC` execute; RLS enabled and forced; app role privileges exactly as designed (fresh-database check)                                                                                                                                                        |

## 19. Security considerations

- The browser never sends totals, percentages, pass/fail, attempt numbers, who or when.
- No UPDATE/DELETE on attempts for the app role; the guard is the second wall.
- Voiding is manager-only so an assessor cannot erase failed attempts.
- Self-assessment is blocked by function, guard **and** a CHECK.
- Free text (titles, criterion names, notes, reasons) never goes into audit details.
- Learners read only through RLS on their own rows and one trusted function.
- Known existing weakness (from the 10.7 review): any member could, with direct database access as
  the app role, insert audit rows as themselves. New audit writes should come from trusted
  functions; tightening the audit insert policy is a separate, approved-later task.

## 20. Risks and unresolved decisions (please confirm)

| #   | Decision                                                               | Recommendation                                                                                                 |
| --- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1   | Do **voided** attempts count toward the maximum?                       | **No** — voiding means "recorded in error"                                                                     |
| 2   | Who may **void**?                                                      | **Owner, admin, coordinator only**                                                                             |
| 3   | When is "pass assessment X" met?                                       | **At least one non-voided passing attempt**                                                                    |
| 4   | Freeze criteria and pass mark after the first attempt?                 | **Yes** (archive and create a new assessment to change scoring)                                                |
| 5   | Limits: max attempts 1–10, criteria 1–50, points 1–1000 per criterion  | **Yes** (easy to change before 0026)                                                                           |
| 6   | May learners see points **per criterion** and the assessor's **note**? | **Per-criterion points: yes. Note: no** (staff-only, may contain remarks)                                      |
| 7   | Minimum duration counted from                                          | **Enrollment date** (`enrollments.created_at`)                                                                 |
| 8   | Must the enrollment be **completed** before a certificate?             | **No** — all requirements met and not withdrawn                                                                |
| 9   | Certificate PDF (11.7)                                                 | **Approve `pdf-lib`** when we get there                                                                        |
| 10  | AWS parts (Lambda, S3, scheduling)                                     | **Code and tests now; AWS wiring with deferred Stage 9.8**; real S3 needs the pending AWS SDK package approval |

Risks: a frozen assessment with a mistake needs archive + recreate (documented in the UI); the
eligibility function must stay identical to the TypeScript explainer (consistency tests);
attempt-number collisions surface as a "try again" message (rare, by design).

## 21. Recommended implementation order

1. **11.2** — migration `0026`, service + validation, staff UI/API for assessments and criteria,
   learner read function, tests.
2. **11.3** — migration `0027`, record/void functions, scoring, limit and concurrency, UI/API for
   attempts, learner results, tests.
3. **11.4** — new requirement kinds (`assessment`, `category_hours`, `min_duration`), progress
   display.
4. **11.5** — eligibility function + explainer + consistency tests.
5. **11.6–11.10** — certificates (issue, document, storage, expiry, revocation, screens).
6. **11.11** — final checks and application completion report.

Each step: implement → tests (focused, full, fresh database) → report → wait for approval.
