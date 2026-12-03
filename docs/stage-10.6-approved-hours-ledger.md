# Stage 10.6 — Approved-hours ledger

The approved-hours ledger shows, for one enrollment, every **approved** training-hour entry in
date order with a running total, totals per category, and — in a **separate section** — any
approvals that were later **revoked**. Staff and learners see the same numbers.

- Baseline before this work: [stage-10.6-baseline.md](stage-10.6-baseline.md)
- Whole hours feature: [stage-10-inventory.md](stage-10-inventory.md)

The ledger was first built in commit `f9810b9` (with migration `0023`). This document also
covers the four additions approved afterwards (Option A): separate revoked section, all five
categories, revoker names for staff, and revoker names for learners (migration `0025`).

## Pages

| Page                                                          | Who (permission)                                         |
| ------------------------------------------------------------- | -------------------------------------------------------- |
| `/org/{slug}/enrollments/{enrollmentId}/hours` — staff ledger | owner, admin, coordinator, assessor (`enrollments:view`) |
| `/org/{slug}/my-hours` — **My approved hours** (learner nav)  | learner (`records:view-own`), own enrollments only       |

Both pages show:

1. **Totals** — approved total, revoked minutes (not counted), and a table of **all five
   categories** (Classroom, Practical / on-the-job, Online / self-study, Supervised placement,
   Other), with **0** for categories without approved minutes.
2. **Approved hours** — date, category, activity, duration, approved by, approved on, running
   total.
3. **Revoked approvals** — date, category, activity, duration (struck through, "not counted"),
   revoked on, revoked by, reason, and the original approval ("originally approved {date} by …").

Each date links to the entry's history (Stage 10.7).

## How the numbers are calculated

One pure function, `buildLedger` in `src/server/training/ledger.ts`, is used by **both** ledgers.

- **Order:** activity date, then approval time, then entry id — the same input always gives the
  same order. Revoked approvals use the same order in their own list.
- **Only approved entries count.** Revoked entries go to the separate `revoked` list and never
  change the running total or the category totals. This is the same rule as the progress
  calculator (`status = 'approved'`, `loadHours` in `progress.ts`).
- **Running total:** approved minutes up to and including each approved entry. The last running
  total equals the approved total.
- **Category totals:** approved minutes per category; always all five categories, in display
  order; they add up to the approved total.
- **Integer minutes only** — no floating-point arithmetic. Hours are only formatted for display.

### The exact example (tested)

| Entry     | Minutes | Status   |
| --------- | ------: | -------- |
| Classroom |      60 | approved |
| Practical |      45 | revoked  |
| Online    |      30 | approved |

Result: approved total **90**; Classroom **60**, Practical **0**, Online **30**, Supervised
placement **0**, Other **0**; revoked section **45** (practical); running totals **60 → 90** —
never including the revoked 45. Progress also counts **90**.

## Who approved and who revoked

| Viewer  | Approver                                         | Revoker                                      |
| ------- | ------------------------------------------------ | -------------------------------------------- |
| Staff   | id + name from `users` (RLS: members only)       | id + name from `users` (RLS: members only)   |
| Learner | **name only**, from `app.my_hour_reviewer_names` | **name only**, from the same function (0025) |

If the person is no longer a member, staff see "(former member)" and learners see
"(former staff member)". Names are never invented and ids/emails are never sent to learners.

## Migration `0025_learner_hour_revoker_names.sql`

Learners cannot read other members (users RLS allows that to staff only), so names reach them
only through the trusted function `app.my_hour_reviewer_names(p_org_id uuid, p_entry_ids uuid[])`.

- **What changed:** it now returns `(entry_id, reviewer_name, revoker_name)` instead of
  `(entry_id, reviewer_name)`. It is the **same function** — not a second one.
- **Migration `0023` is unchanged** (a test checks its SHA-256).
- **Why drop and recreate:** PostgreSQL cannot change a function's returned columns with
  `CREATE OR REPLACE`. Nothing in the database depends on the function (only the app calls it),
  and both statements run in the migration's transaction, so it never disappears for callers.
- **Same owner and settings:** recreated as the helper role `credentialtrack_rls`,
  `SECURITY DEFINER`, `STABLE`, `SET search_path = pg_catalog`; `REVOKE ALL ... FROM PUBLIC`;
  `GRANT EXECUTE` to `credentialtrack_app` only.
- **Same rules as `0023`:**
  - only in the caller's **current** organization;
  - only entries whose learner is the **caller**, while `app.learner_can_view_hours` allows;
  - only approved or revoked entries;
  - **each** name only while that person is still a member of the organization;
  - an entry with neither name visible returns no row; unknown, other learners', other
    organizations' or not-visible ids return no row.

## Security summary

- Organization and user come from the signed-in session; ids in the URL are only used to look
  rows up (another organization's enrollment behaves like an unknown one: "not found").
- Staff ledger: `enrollments:view` in the app, RLS in the database, explicit organization filter.
- Learner ledger: `records:view-own`; own enrollments only; the database function decides which
  names a learner may see.
- Read only: one `REPEATABLE READ, READ ONLY` snapshot per page load; no locks, no writes.

## Tests

| File                                  | Tests | Covers                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/training/ledger-build.test.ts` |     8 | the exact 60/30/45 example; separate lists; all five categories; order; running totals; revocation details; matches `totalsOf`; missing names                                                                                                                                                                                                           |
| `tests/db/hours-ledger.test.ts`       |    25 | permissions and tenant isolation; separate sections; staff revoker names; learner approver + revoker names (no ids/emails); `0025` function rules (own entries, members only, other learners/organizations get nothing); `0023` unchanged and one function version with three columns; the exact 60/30/45 example end to end; consistency with progress |

### Results (2026-12-03)

- Focused: `ledger-build` **8 passed**, `hours-ledger` **25 passed** (0 failed, 0 skipped).
- Full suite (local test database): **104 files, 1,819 passed, 0 failed, 0 skipped**.
- Fresh PostgreSQL 17 database (throwaway container, removed afterwards): migrations
  `0000`–`0025` applied in order; all 12 hours-related trusted functions match their migration
  files; all 52 `SECURITY DEFINER` functions owned by the helper role with a fixed `search_path`
  and no `PUBLIC` execute; RLS enabled and forced on all 16 tables; **881** database tests passed.
- Prettier, TypeScript, migration checks: passed. ESLint: 0 errors, 2 existing warnings in
  `progress.ts` (Stage 8).
- Production build: passed with the normal settings.

## Known limitations

- A person who leaves the organization is shown as a former member on past entries (their name
  is no longer visible).
- There is no separate ledger API; the ledgers are server-rendered pages.
- Revoking cannot be undone (Stage 10.5); revoked entries stay in the history.
