# Stage 10.8 — Review queue usability

How staff find, sort and decide on training-hour entries, on the review page and through the
API. Related: [Stage 10 inventory](stage-10-inventory.md),
[manual testing guide](stage-10-manual-testing.md).

## 1. Review page (existing, unchanged)

`/org/{slug}/cohorts/{cohortId}/hours` — staff with `hours:approve` (owner, admin, coordinator,
assessor).

- **Filters:** status (waiting for review, approved, rejected, approval revoked, withdrawn, all
  statuses), category (all five), "assigned to me". They combine.
- **Sorting:** submission date, activity date, status, category, assigned reviewer; ascending or
  descending.
- **Paging:** 50 per page, "Previous / Next" links that keep filters and sorting.
- **Totals by learner** cover the whole cohort whatever the filters (summed in the database).
- **Messages:** "Approved 2h for Sam. These hours now count toward progress.", "Rejected … The
  learner can see your reason.", "Please give a reason." for an empty rejection, and for an entry
  already decided: "This entry has already been reviewed or withdrawn, so it can no longer be
  changed. Refresh the page to see its current status." Database wording is never shown.
- **One entry per decision:** each entry has its own Approve and Reject form. There is no bulk
  approval or rejection anywhere.

## 2. API (changed in this step)

`GET /api/v1/orgs/{slug}/cohorts/{cohortId}/hours` — permission `hours:approve`.

It now uses **the same loader and the same rules as the review page** (`listReviewQueue` in
`src/server/training/hours.ts`), so filtering, sorting and paging all happen in the database.

### Query parameters

| Parameter  | Values                                                              | Default     |
| ---------- | ------------------------------------------------------------------- | ----------- |
| `status`   | `submitted`, `approved`, `rejected`, `withdrawn`, `revoked`, `all`  | `submitted` |
| `category` | `classroom`, `practical`, `online`, `supervised_placement`, `other` | (all)       |
| `assigned` | `me` — entries whose effective reviewer is the signed-in user       | (everyone)  |
| `sort`     | `submitted`, `activity`, `status`, `category`, `reviewer`           | `submitted` |
| `dir`      | `asc`, `desc`                                                       | `asc`       |
| `page`     | whole number 1–1000                                                 | `1`         |
| `pageSize` | whole number 1–100                                                  | `50`        |

The names follow the review page's existing URL parameters (`sort`, `dir`). Any other parameter,
a repeated parameter or a value outside these lists is refused with **400** (nothing reaches the
database). There is no parameter for a user id: "assigned to me" always means the signed-in user.

### Response

```json
{
  "data": [
    {
      "id": "…",
      "status": "submitted",
      "category": "online",
      "minutes": 30,
      "learner": { "id": "…", "name": "…", "email": "…" },
      "reviewer": { "id": "…", "name": "…" },
      "…": "…"
    }
  ],
  "meta": { "page": 1, "pageSize": 50, "hasNext": true, "hasPrevious": false }
}
```

- `data` is the **same list of entries as before** (same fields), so existing clients keep
  working. `meta` is new. (The shared API wrapper gained an optional `meta` field —
  `withMeta()` in `src/server/api/handler.ts`; other routes are unaffected.)
- **Behaviour change:** before, the API returned **every** matching entry. It now returns at most
  `pageSize` entries (default 50); use `meta.hasNext` and `page` to read further. No application
  code called this endpoint, only tests.
- There is no total count: the loader reads one row more than the page to know whether another
  page exists (no extra count query).

### Order and paging

Order: the chosen field, then submission time, then entry id — the same direction for all three,
so equal values always come out in the same order. Paging uses `LIMIT pageSize + 1 OFFSET
(page − 1) × pageSize` in SQL; the application never holds more than one page. The largest
reachable offset is 99,900 rows (page 1000 × 100).

## 3. Security and permissions

- **Organization:** comes from the signed-in member's verified membership, never from the request.
  The cohort must belong to it; another organization's cohort answers 404. Every query is also
  filtered by the organization, and row-level security applies.
- **Roles:** learners get 403 (page, loader and API). Owners, admins and coordinators may review
  any entry of their organization. Assessors may **view** every cohort's queue (an existing,
  deliberate rule) but may **decide** only as active trainers of the cohort — the database refuses
  anyone else.
- **Reviewer identity:** always the session user; "assigned to me" cannot name another person.

## 4. Duplicate and simultaneous decisions

The decision itself is `app.hours_review` (a trusted database function):

1. it locks the entry row (`FOR UPDATE`);
2. it refuses anything that is not still **submitted** ("Only submitted hour entries can be
   changed"); the guard trigger checks again;
3. it writes the decision and its audit event in the same transaction.

So a second decision — a double click, a second tab, or another reviewer at the same moment —
waits for the first, then is refused, and no second audit event is written. A failed decision
(for example a rejection without a reason) changes nothing and writes no audit event.

On the page, the Approve/Reject/Revoke buttons are disabled while the request runs and stay
disabled ("Done") after a success; after an error they are enabled again so the user can retry.
This is convenience only — the database is the authority. The rule is in
`_training/action-form-state.ts` (`submitButtonState`).

## 5. Tests

| File                                         | Tests | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------- | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/db/review-queue.test.ts`              |    30 | filters (every status; all five categories incl. `supervised_placement` and `other`, alone and with status filters; assigned to me; combined), sorting and stable ties, validation, permissions, page data, database paging; **API**: response shape and `meta`, paging without filters, with status / category / combined filters, sorting with paging, no duplicates or gaps, invalid page / page size / filter / sort values (400), maximum page size, learners 403, other organization 404; **simultaneous decisions**: two approvals and two rejections with a real row lock held (exactly one wins, one audit event), and both through the API; individual decisions and messages; no bulk decisions |
| `tests/training/action-form-state.test.ts`   |     5 | the button rule: working, Done after success, retry after error                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tests/training/review-queue-format.test.ts` |     3 | picker values match the server; links keep filters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `tests/db/hours-api.test.ts`                 |       | existing approve-versus-reject race (unchanged, still passing)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Results (2026-12-03, local test database): focused 380 passed (246 database, 57 API, 77 unit);
full suite **105 files, 1,834 passed, 0 failed, 0 skipped**; Prettier, TypeScript, migration
checks passed; ESLint 0 errors (2 existing warnings in `progress.ts`, Stage 8); production build
passed with normal settings.

## 6. Known limitations

- **No browser test of the button.** The project has no browser-simulation test library (such as
  jsdom or Testing Library); adding one needs package approval. The button _rule_ is unit tested,
  and duplicate decisions are proven impossible in the database, which is what matters.
- Pages are numbered (offset paging): if entries change between two page loads, an entry can move
  to another page. Stable when nothing changes (tested).
- Assessors can see every cohort's queue, including cohorts where they cannot decide (existing,
  deliberate rule).
- "Assigned to me" is always empty for owners, admins and coordinators: only assessors can be
  cohort trainers, and only trainers can be assigned.
- The older loader `listCohortHours` (no limit) is no longer used by application code; two
  existing tests still call it directly.
