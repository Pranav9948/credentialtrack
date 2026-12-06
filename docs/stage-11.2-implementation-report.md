# Stage 11.2 — Assessment management: implementation report

- **Date:** 2026-12-04 · **Base:** `main` at `7fce8b6` · **Migration:** `0026_assessments`
- **Design followed:** [stage-11-design.md](stage-11-design.md) with all 10 approved decisions
- **Status:** implemented and verified locally — **not committed, not pushed, not deployed**

## 1. What was built

Staff can create, view, edit, re-score (criteria) and archive **assessments** of a programme. Each
assessment belongs to one programme, may be linked to one of its courses, and has a title, an
optional description, a pass mark (1–100 %), a maximum number of attempts (1–10), a status
(active/archived) and 1–50 criteria (name + whole maximum points 1–1000). The total possible points
is always **calculated** from the criteria. Learners see their programme's active assessments
(read-only) on **My progress**.

Attempts and scoring are **not** part of 11.2 (they come in 11.3 with migration `0027`).

## 2. Security model (database first)

| Layer             | Rule                                                                                                                                                                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Privileges        | The app role may only **SELECT** `assessments` and `assessment_criteria` — no INSERT, UPDATE or DELETE, even for owners.                                                                                                                                                                                                                                    |
| Trusted functions | Every change goes through `SECURITY DEFINER` functions owned by the helper role `credentialtrack_rls`, `search_path = pg_catalog`, no `PUBLIC` execute. Each checks: the organization is the caller's **current** one, the caller is an **active owner/admin/coordinator**, then validates, writes and records the **audit event in the same transaction**. |
| Guard triggers    | `assessments_guard` and `assessment_criteria_guard` re-check every write (identity cannot change, new assessments active, programme active for new/reactivated, course active and of the same programme, ≤ 50 criteria, archived assessments frozen).                                                                                                       |
| Integrity         | Two-column foreign keys tie everything to the same organization; the course foreign key `(organization, programme, course)` makes a course of another programme impossible; CHECK constraints for every limit; unique titles among a programme's **active** assessments and unique criterion names (both `citext`, ignoring case).                          |
| RLS               | Enabled **and forced** on both tables; staff of the current organization (owner, admin, coordinator, assessor) may read; learners and other organizations read nothing; `rls_helper_all` for the helper role.                                                                                                                                               |
| Learners          | Only through `app.my_assessments(org, enrollment)`: their **own** enrollment, while `app.learner_can_view_hours` allows, active assessments of **their** programme only.                                                                                                                                                                                    |
| App layer         | Pages and routes check `programs:view` / `programs:manage` / `records:view-own` first; Zod schemas are strict; database rule messages are translated to friendly text in `errors.ts`.                                                                                                                                                                       |

Permissions used (all **existing**, none added): `programs:view`, `programs:manage`,
`records:view-own`. No Platform Admin access.

### Trusted functions (migration 0026)

| Function                                                                                                   | Who may call (app role) | Purpose / audit                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------- |
| `app.assessment_create(org, program, course, title, description, pass_mark, max_attempts, criteria jsonb)` | yes                     | create with criteria → `assessment.created`                                         |
| `app.assessment_update(org, id, course, title, description, pass_mark, max_attempts)`                      | yes                     | edit (no-op if nothing changed) → `assessment.updated` with changed field **names** |
| `app.assessment_replace_criteria(org, id, criteria jsonb)`                                                 | yes                     | replace all criteria → `assessment.criteria_changed`                                |
| `app.assessment_set_status(org, id, status)`                                                               | yes                     | archive / reactivate → `assessment.archived` / `assessment.reactivated`             |
| `app.my_assessments(org, enrollment)`                                                                      | yes                     | learner's read view                                                                 |
| `app.assessment_insert_criteria(...)`                                                                      | **no** (internal)       | validates and inserts criteria                                                      |
| `app.assessments_guard()`, `app.assessment_criteria_guard()`                                               | **no** (triggers)       | second wall                                                                         |

Audit details never contain titles, criterion names or descriptions — only ids, numbers and field
names (example: `{assessmentId, programId, courseId, passMark: 70, maxAttempts: 3,
criteriaCount: 4, possiblePoints: 100}`).

## 3. Migration 0026

- Tables `assessments` and `assessment_criteria` (Drizzle-generated part) + the hand-written
  security part (privileges, RLS, guards, functions, triggers) in the **same** migration.
- Re-uses the existing `program_status` enum (`active` / `archived`).
- Indexes: `assessments_program_course_idx` (covers both foreign keys),
  `assessments_program_title_key` (partial, active only), `assessment_criteria_position_key`
  (covers its foreign key), `assessment_criteria_name_key`.
- Prepared for 0027: unique keys `(organization_id, id)` and `(organization_id, assessment_id,
id)` as targets for the attempt tables.
- Migrations `0000`–`0025` unchanged; journal and snapshot generated by `drizzle-kit`.

**Corrections made during development** (before anything was committed): the create function
first used `FOR SHARE` on `programs`, which needs UPDATE rights the helper role (correctly) does
not have — replaced by a plain read, the guard re-checks the programme on insert; an ambiguous
array append in the update function was fixed; a sub-query in the service bound to the wrong
table and was fixed. All three were caught by the new tests; the fresh-database run confirms the
final migration file.

## 4. Application

| Area                     | Files                                                                                                                                                                                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Service and validation   | `src/server/training/assessments.ts` (Zod schemas; list, get, create, update, replace criteria, set status, learner list)                                                                                                                                                                                      |
| API                      | `POST/GET …/programs/{programId}/assessments`, `GET/PATCH …/assessments/{id}`, `PUT …/assessments/{id}/criteria`, `POST …/assessments/{id}/status`, `GET …/my/enrollments/{enrollmentId}/assessments`                                                                                                          |
| Server Actions           | `createAssessmentAction`, `updateAssessmentAction`, `replaceAssessmentCriteriaAction`, `setAssessmentStatusAction` in `_training/actions.ts`                                                                                                                                                                   |
| Screens                  | programme page → **Assessments** section and "New assessment" form; new page `/org/{slug}/assessments/{id}` (details, criteria, edit, change criteria, archive/reactivate); **My progress** → each enrollment's assessments; `_training/criteria-fields.tsx` (add/remove criterion rows, preview of the total) |
| Permissions and messages | `ui-permissions.ts` (page `assessment`, four actions), `errors.ts` (friendly messages)                                                                                                                                                                                                                         |

## 5. Tests

| File                                       | Tests | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------ | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/db/assessments.test.ts`             |    18 | privileges (read-only app role), function metadata, create (managers; criteria order; total; audit), refusals (assessor, learner, other organization, no context, unknown programme), database validation (pass mark, attempts, 0/51 criteria, duplicate names ignoring case and spaces, blank/missing/long names, points 0/1001/−1/1.5/"10"/missing, blank title), course/programme rules, guards against direct changes (move, archived insert, criterion move, 51st criterion, archived criteria), RLS (staff vs learner/other org/no context), update (changed-field audit, no-op, clearing values, assessor refused), replace criteria (+ archived refused), title uniqueness (case, other programme, archive frees, reactivation clash), **two simultaneous creates → one wins**, archive/reactivate audit + archived-programme rule, learner view (own programme only, active only, criteria order, other learner/staff/other org refused), API (201/200/403/400/404/409/422) and Server Actions |
| `tests/training/assessment-inputs.test.ts` |     7 | Zod rules for every field                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Updated                                    |     — | `schema-integrity` / `schema-guards` (new tables, FK count 45, allowlist, 4 indexes), `training-permissions` (new page and actions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## 6. Results (all actually run, 2026-12-04)

| Check                                        | Result                                                                                                                                                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Focused (`assessments`, `assessment-inputs`) | **25 passed**, 0 failed, 0 skipped                                                                                                                                                                                   |
| Full suite (local test database)             | **107 files, 1,866 passed**, 0 failed, 0 skipped                                                                                                                                                                     |
| Fresh PostgreSQL 17 (throwaway, removed)     | migrations `0000`–`0026` applied in order; **20 functions MATCH** their migration files (incl. all 8 new); 60/60 `SECURITY DEFINER` functions correct; RLS on all 18 tables; **47 files, 909 database tests passed** |
| Prettier, TypeScript, migration checks       | passed                                                                                                                                                                                                               |
| ESLint                                       | 0 errors; 2 existing warnings in `progress.ts` (Stage 8)                                                                                                                                                             |
| Production build                             | **normal build ran out of memory** (laptop, 1.2 GB free); passed with the documented temporary 4-worker setting (41 pages), `next.config.ts` restored and unchanged                                                  |

## 7. Limitations and notes

- No attempts yet: max attempts, the freeze of criteria/pass mark after the first attempt and
  the "archive blocked while a requirement uses it" rule arrive with 11.3 / 11.4 (designed).
- Creating an assessment does not lock the programme row (the helper role may only read
  programmes); the guard re-checks the programme is active at insert time. A programme archived
  at the very same moment could keep one freshly created active assessment — harmless (no
  attempts possible on archived programmes' cohorts), noted for completeness.
- Replacing criteria re-creates them (new ids); safe now because no attempt can reference them,
  and blocked from 11.3 once attempts exist.
- The learner view shows active assessments only; archived ones with history appear with
  results in 11.3.
