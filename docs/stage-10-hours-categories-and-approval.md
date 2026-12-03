# Hours categories and approval permissions (Stages 10.2 and 10.3)

Technical notes for developers. For the whole hours feature see the
[inventory](stage-10-inventory.md); for hand testing see the
[manual testing guide](stage-10-manual-testing.md).

---

## Stage 10.2 — Hours categories

### What it does

A learner says what kind of training time an entry is. There are exactly five categories:

| Stored value           | Label shown            |
| ---------------------- | ---------------------- |
| `classroom`            | Classroom              |
| `practical`            | Practical / on-the-job |
| `online`               | Online / self-study    |
| `supervised_placement` | Supervised placement   |
| `other`                | Other                  |

Labels live in `src/app/org/[slug]/_training/hours-format.ts` (`HOUR_CATEGORY_LABELS`).

### Database (`drizzle/0019_hour_categories.sql`)

- New enum type `hour_category` with exactly the five values. Any other value is refused by
  PostgreSQL itself (error `22P02`), whatever the app sends.
- New column `hour_entries.category`: `NOT NULL`, `DEFAULT 'other'`. Adding the column with a
  default gave **every existing entry the value `other`**; no entry can ever be without one.
- Changing the category later:
  - only the **learner**, only while the entry is **submitted**, only through the trusted function
    `app.hours_edit` (it now takes a category argument);
  - the guard trigger keeps it fixed when an entry is withdrawn or reviewed;
  - the app's database role still has **no** `UPDATE` right on `hour_entries`.
- Progress is unchanged: categories do not have their own hour requirements.

### Application

- Validation (`src/server/training/hours.ts`): `category` is `z.enum(HOUR_CATEGORIES)` with the
  message "Choose a valid category." It is optional when logging (default `other`) and allowed
  when editing. This runs **on the server** for both the API and the Server Actions; the
  database checks again.
- API: `POST my/enrollments/{id}/hours` and `PATCH my/hours/{entryId}` accept `category`; every
  hours response includes it. A bad value gives **400**; editing after review gives **422**.
- Screens: a **Category** picker on My training (log and edit); the category is shown on My
  training, the review queue (where it can also be filtered and sorted, Stage 10.8), the ledgers
  (with per-category totals, Stage 10.6) and the audit history.
- Audit: `hours.submitted` and `hours.updated` record the category (it is not personal data);
  `hours.updated` lists `category` among the changed fields.

### Tests (`tests/db/hour-categories.test.ts`, 9 tests)

- The column is `NOT NULL`, default `other`, exactly the five values; no entry is left without a
  category.
- Logging with a category, without one (→ `other`), and with an unknown value (refused).
- Only the learner changes it, only through `hours_edit`, only while submitted; frozen once
  reviewed or withdrawn (the guard enforces it).
- Service, API (201 / 400 / 422) and Server Action behaviour; the review queue shows it.

**Known small gap:** no single test logs every category one by one. The enum allows exactly the
five values (tested), and `online`, `supervised_placement`, `other` and `practical` are used in
tests; `classroom` is used in later Stage 10 tests (ledger, review queue).

---

## Stage 10.3 — Approval permissions

### The rule

| Who                       | May approve / reject                                              |
| ------------------------- | ----------------------------------------------------------------- |
| owner, admin, coordinator | Any submitted entry of **their** organization                     |
| assessor                  | Only entries of cohorts where they are an **active** trainer      |
| learner                   | Never (no `hours:approve` permission)                             |
| anyone                    | Never their **own** entries; never another organization's entries |

These are the project's existing roles — none were added or renamed. "Active trainer" means an
`active` row in `cohort_trainers` (Stage 7.6); assignments end automatically when a person stops
being an active assessor. **Viewing** hours is unchanged: every staff role (`enrollments:view`)
can still see every cohort's hours.

### Where it is enforced (`drizzle/0020_hours_review_trainers.sql`)

1. **`app.can_review_hours(org, enrollment)`** — new trusted function. True only if:
   - the organization is the caller's **current** one (from the session, not the request);
   - the enrollment belongs to that organization;
   - the caller has an **active** membership with role owner/admin/coordinator, **or** is an
     assessor with an active trainer assignment to that enrollment's cohort.

   (`app.has_org_role` requires an active membership in an active organization.)

2. **`app.hours_review`** (approve/reject) checks, in this order, with the entry locked:
   1. organization is the current one and the caller is staff → otherwise returns nothing (the
      app turns that into "not found", so other organizations' entries are invisible);
   2. the decision is approve or reject;
   3. not the caller's own entry → "You cannot review your own hours";
   4. `app.can_review_hours` → "You can only review hours for cohorts where you are an assigned
      trainer";
   5. the entry is still submitted; a rejection has a reason.
3. **The guard trigger** `app.hour_entries_guard` runs the same `can_review_hours` check on any
   change to approved/rejected, so even a direct `UPDATE` (for example from a database console
   with the app context set) cannot bypass the rule.
4. **The CHECK constraint** `hour_entries_no_self_review` makes self-review impossible to store.

All functions are `SECURITY DEFINER`, owned by the helper role `credentialtrack_rls`, use
`search_path = pg_catalog`, and are not executable by `PUBLIC`. The app role can execute
`can_review_hours` and `hours_review`, but cannot update `hour_entries` directly.

### Application

- `reviewHours` in `src/server/training/hours.ts` checks `can_review_hours` first so it can give a
  clear **403** message, then calls `app.hours_review`, which decides again under the lock.
- API routes `hours/{entryId}/approve` and `.../reject` first require `hours:approve`
  (learners get 403), then use `reviewHours`. The organization comes from the signed-in member's
  verified membership; ids in the URL or body are only used to look rows up.
- Review page (`cohorts/{cohortId}/hours`): Approve/Reject buttons appear only when
  `canReviewHours(role, isAssignedTrainer)` (`hours-format.ts`) is true; otherwise it says "Only
  trainers assigned to this cohort (or coordinators and admins) can review these hours." This is
  only a convenience — the database is the security boundary.

### Tests (`tests/db/hours-review-permissions.test.ts`, 13 tests)

- `app.can_review_hours`: managers always; assessors only as active trainers of **that** cohort;
  false for another organization's enrollment.
- The database refuses unassigned assessors and trainers of other cohorts; nothing is recorded.
- Trainer, coordinator, admin and owner can review.
- An ended assignment removes access at once; a new assignment restores it.
- The guard blocks a direct `UPDATE` that tries to bypass the rule.
- Service and API: 403 with a clear message for an unassigned assessor, 200 for the trainer.
- Assessors can still view every cohort's hours.

Also covered elsewhere:

- `tests/db/hours-rls.test.ts`: "nobody can review their own hours - including a learner
  promoted to assessor"; other organizations' or other learners' enrollments are refused; a
  suspended organization blocks everyone.
- `tests/db/hours-api.test.ts`: "another organization's entry / enrollment / cohort behaves
  exactly like an unknown id (404)" — the organization comes from the session, so changing ids in
  the request reaches nothing; self-review gives 403.
- `app.can_review_hours` returns false when the organization passed in is not the caller's
  current one (tested in `hours-review-permissions`).

### Results (re-run 2026-12-03, local test database)

`hour-categories` 9 passed, `hours-review-permissions` 13 passed, and the related files
(`hours-rls`, `hours-api`, `training-ui`, `hours-inputs`, `training-permissions`, `permissions`)
— **296 passed, 0 failed, 0 skipped** in total.
