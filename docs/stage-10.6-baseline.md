# Stage 10.6 — Approved-hours ledger: baseline

- **Date:** 2026-12-03
- **Code inspected:** `main` at commit `1631d40` (the ledger itself was added in commit `f9810b9`)
- **Database used for tests:** local test database only (`credentialtrack_test`)
- **Application code changed:** none (inspection only)

## 1. Key finding: the ledger already exists

Stage 10.6 was implemented earlier as part of commit `f9810b9`, together with migration `0023`.
This baseline therefore compares the **requested** behaviour with what is **already there**, so
only real gaps are built — nothing is recreated.

Note on the file name: the migration is `drizzle/0023_hour_reviewer_names.sql` (not
`0023_my_hour_reviewer_names.sql`). The function inside it is `app.my_hour_reviewer_names`.

## 2. What exists today

### Server

- `src/server/training/ledger.ts`
  - `buildLedger(rows)` — one shared, pure calculation used by **both** ledgers: sorts entries,
    computes the running total and the category totals in **integer minutes**.
  - `getEnrollmentHourLedger(actor, enrollmentId)` — staff ledger. Requires `enrollments:view`
    (owner, admin, coordinator, assessor). Reads in one read-only snapshot; filters by the
    verified organization; RLS applies.
  - `getMyHourLedgers(actor)` — learner ledger. Requires `records:view-own`. Only the caller's own
    enrollments, and only while `app.learner_can_view_hours` allows (same rule as their hours).
- Order: activity date, then approval time, then entry id (deterministic).
- Totals: approved entries only (`status = 'approved'`) — the same rule as the progress
  calculator (`loadHours` in `progress.ts`); revoked minutes are summed separately.

### Database

- No ledger-specific table: the ledger reads `hour_entries` (approved and revoked rows).
- `app.my_hour_reviewer_names(p_org_id uuid, p_entry_ids uuid[])` (migration `0023`):
  - returns `(entry_id, reviewer_name)` — **no user id, no email**;
  - only the **calling learner's own** approved/revoked entries, in their current organization,
    while they may view those hours;
  - only while the reviewer is still a member of the organization;
  - `SECURITY DEFINER`, owner `credentialtrack_rls`, `search_path = pg_catalog`, executable by the
    app role only.
  - **It returns the name of the person who APPROVED the entry (`reviewed_by_user_id`). It does
    not return who REVOKED it.**

### Pages

| Page                                                             | Who                | Shows                                                                                                      |
| ---------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------- |
| `/org/{slug}/enrollments/{enrollmentId}/hours` (staff ledger)    | `enrollments:view` | totals, category totals, table: date, category, activity, minutes, approved by, approved on, running total |
| `/org/{slug}/my-hours` ("My approved hours", in the learner nav) | `records:view-own` | the same, per enrollment, with reviewer **names** via `0023`                                               |

Shared display: `src/app/org/[slug]/_training/ledger-ui.tsx`. Links: learner progress page →
staff ledger; each date → entry history (Stage 10.7).

There is **no ledger API route**; the ledgers are server-rendered pages that call the loaders
directly (the existing hours API routes are protected separately).

## 3. Requested behaviour vs. what exists

| Requirement                                                                | Status           | Note                                                                                                      |
| -------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------- |
| Staff view an authorized enrollment's approved entries                     | Exists           |                                                                                                           |
| Description, date, minutes, category, approval date                        | Exists           |                                                                                                           |
| Reviewer (staff)                                                           | Exists           | approver's name                                                                                           |
| Revoked entries shown **separately**                                       | **Partial**      | shown in the **same table**, greyed, struck through, "revoked" badge, "Not counted" — not a separate list |
| Revoked excluded from approved and running totals                          | Exists           | tested                                                                                                    |
| Category totals for the **five** categories                                | **Partial**      | loader returns all five; the page **hides** categories with 0 minutes                                     |
| Running total, deterministic order, integer minutes                        | Exists           | tested                                                                                                    |
| Learner page "My approved hours", own records only                         | Exists           |                                                                                                           |
| Learner sees approver name via `0023`, no id/email                         | Exists           | tested                                                                                                    |
| Learner sees **who revoked** an approval                                   | **Missing**      | `0023` cannot provide it (see section 5)                                                                  |
| Staff see who revoked an approval                                          | **Missing**      | data exists; not shown                                                                                    |
| Missing reviewer names handled safely                                      | Exists           | "(former staff member)" / "(former member)"                                                               |
| Staff and learner use one calculation                                      | Exists           | `buildLedger`                                                                                             |
| Ledger totals match progress                                               | Exists           | tested against all progress loaders                                                                       |
| Concrete example (60 classroom + 30 online approved, 45 practical revoked) | **Missing test** | similar tests exist with other numbers                                                                    |

## 4. Baseline test results (local test database, `REQUIRE_DATABASE_TESTS=1`, default time limits)

| File                                      |  Passed | Failed | Skipped |
| ----------------------------------------- | ------: | -----: | ------: |
| `tests/db/hours-ledger.test.ts`           |      21 |      0 |       0 |
| `tests/training/ledger-build.test.ts`     |       6 |      0 |       0 |
| `tests/db/hours-revocation.test.ts`       |      15 |      0 |       0 |
| `tests/db/hour-reviewers.test.ts`         |      17 |      0 |       0 |
| `tests/db/progress-loaders.test.ts`       |      13 |      0 |       0 |
| `tests/db/my-progress.test.ts`            |      12 |      0 |       0 |
| `tests/db/hours-rls.test.ts`              |      55 |      0 |       0 |
| `tests/db/hours-api.test.ts`              |      27 |      0 |       0 |
| `tests/db/rls.test.ts`                    |      33 |      0 |       0 |
| `tests/db/rls-helper-role.test.ts`        |       4 |      0 |       0 |
| `tests/orgs/training-permissions.test.ts` |      51 |      0 |       0 |
| `tests/orgs/staff-nav.test.ts`            |       6 |      0 |       0 |
| `tests/authz/permissions.test.ts`         |     101 |      0 |       0 |
| **Total**                                 | **361** |  **0** |   **0** |

### Existing lint warnings

ESLint: 0 errors, 2 warnings in `src/server/training/progress.ts` (lines 398 and 535, unused `_e`)
— from Stage 8, not related to the ledger.

## 5. The one real limitation: who revoked, for learners

Learners may not read other members' names (users RLS). `0023` was built to return only the
**approver's** name. Showing learners the **revoker's** name needs a database change. Options:

1. **New migration `0025`** that redefines `app.my_hour_reviewer_names` (same name — not a second
   function) to also return `revoked_by_name`, with exactly the same rules (own visible entries,
   current organization, still a member, names only). Migrations `0023` itself stays unchanged.
2. **No database change:** learners see "Approval revoked on {date}: {reason}" without a name
   (as today); staff see the revoker's name.

This is a security-relevant change (it exposes one more staff name to learners), so it needs
explicit approval.

## 6. Reusable pieces

`buildLedger`, both loaders, `ledger-ui.tsx`, `HOUR_CATEGORY_LABELS`, the two pages and their
links, `app.my_hour_reviewer_names`, and the existing tests (`hours-ledger`, `ledger-build`).
