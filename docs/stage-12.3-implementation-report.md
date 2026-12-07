# Stage 12.3 — Reporting Dashboard: Implementation Report

Date: 2026-12-06. Status: **implemented and tested; NOT committed** (waiting for review).

**Correction (same day):** the design's 10-year maximum for date ranges was missing in the first
version. It is now enforced on the server and in the browser — see §17. The test results in §11
and the checks in §12 are the results AFTER the correction.

## 1. Summary

Stage 12.3 adds the screens for the Stage 12.2 report functions:

- **`/org/[slug]/reports`** — the staff reporting dashboard (owner, admin, coordinator) with five
  tabs: Completion, Cohorts, Learner progress, Training hours (summary view and entries view),
  Certificates.
- **`/org/[slug]/my-report`** — the learner's own report.
- Navigation items **"Reports"** (`reports:view`) and **"My report"** (`records:view-own`).

All figures come from the seven trusted database functions of migration 0035. The application
only validates the filters, calls **one** function per page view and displays the rows. It never
reads the underlying tables for report data, never calculates eligibility, hours or certificate
states itself, and never loads all five reports at once.

No new packages, no new permission, no migration, no API route, no export feature. Migration 0035
and all older migrations are unchanged (checked by `db:check:migrations`).

## 2. Routes

| Route                   | Who (permission)                           | What                                                                                                                                                   |
| ----------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/org/[slug]/reports`   | owner, admin, coordinator (`reports:view`) | Dashboard. Tab = `?report=completion\|cohorts\|learners\|hours\|certificates` (default completion). Hours: `&view=summary\|entries` (default summary). |
| `/org/[slug]/my-report` | learner (`records:view-own`)               | The learner's own report, one card per enrollment.                                                                                                     |

Both pages call `requireOrgPermission` on the server **before** loading anything: not signed in →
sign-in; signed in but not a member (or another organization) → the normal "not found" page;
member without the permission → the existing "access denied" page. Hiding the nav link is only a
convenience.

Every view has its own address (filters are a plain GET form), so it can be bookmarked and the
browser's back button works.

## 3. Components

| File                                                 | Kind             | Purpose                                                                                                                                                                                     |
| ---------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/training/reports.ts`                     | server service   | Zod field schemas (strict for the service, lenient parsers for pages), the 7 loaders, row mapping, error mapping.                                                                           |
| `src/app/org/[slug]/_training/report-format.ts`      | pure helpers     | Labels, addresses that keep filters (`reportHref`, `tabHref`), the active-filter list, "clear filters" address, range and empty texts.                                                      |
| `src/app/org/[slug]/_training/report-ui.tsx`         | shared UI        | `ReportTabs`, `ViewSwitch`, `SummaryCards`, `ReportTable` (responsive), `Pill`, `ActiveFilters`, `InvalidFilters`, `FilterForm`, `SelectFilter`, `TextFilter`, `Pagination`, `EmptyReport`. |
| `src/app/org/[slug]/_training/report-views.tsx`      | report screens   | `CompletionScreen`, `CohortsScreen`, `LearnersScreen`, `HoursSummaryScreen`, `HoursEntriesScreen`, `CertificatesScreen`, `MyReportScreen`.                                                  |
| `src/lib/date-range.ts`                              | pure rule        | The date-range rule (real days, not backwards, at most 10 years), shared by server, page and browser (§17).                                                                                 |
| `src/app/org/[slug]/_training/date-range-fields.tsx` | client component | "From / to" date pair with picker limits and an inline message (§17).                                                                                                                       |
| `src/app/org/[slug]/reports/page.tsx`                | page             | Permission check, picks the tab, loads only that report + filter lists, renders.                                                                                                            |
| `src/app/org/[slug]/my-report/page.tsx`              | page             | Permission check, `getMyReport`, renders.                                                                                                                                                   |
| `reports/error.tsx`, `my-report/error.tsx`           | error pages      | Same pattern as Stage 11.10 (no technical details, "Try again").                                                                                                                            |

Reused (not copied): `OrgNav`, `requireOrgPermission`, `TRAINING_PAGE_PERMISSIONS`, `Section`,
`inputClass`, `formatDate`, `formatMinutes`, `StateBadge` + the shared four certificate display
states, `ServiceUnavailable` / `isServiceUnavailable`, `HOUR_CATEGORY_LABELS`, `isoDate`,
`isTemporarilyUnavailable`, the register's status/sort lists, `listPrograms`, `listOrgCohorts`.

## 4. Database functions per report

| Tab / page               | Loader                  | Function (0035)                                                                                                                                  |
| ------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Completion               | `getCompletionReport`   | `app.report_completion(org, program, cohort)`                                                                                                    |
| Cohorts                  | `getCohortReport`       | `app.report_cohorts(org, program, cohort, status, sort, limit, offset)`                                                                          |
| Learner progress         | `getLearnerReport`      | `app.report_learners(org, program, cohort, learner, enrollment status, assessment status, eligibility, certificate status, sort, limit, offset)` |
| Training hours — summary | `getHoursSummaryReport` | `app.report_hours_summary(org, program, cohort, learner, category, sort, limit, offset)`                                                         |
| Training hours — entries | `getHoursEntryReport`   | `app.report_hours_entries(org, program, cohort, learner, category, status, submitted from/to, approved from/to, sort, limit, offset)`            |
| Certificates             | `getCertificateReport`  | `app.report_certificates(org, status, program, learner, number, issued from/to, expires from/to, sort, limit, offset)`                           |
| My report                | `getMyReport`           | `app.my_report(org)` — no learner or enrollment parameter exists                                                                                 |

Each loader runs in one **read-only** transaction with the verified user and organization as the
database context (`withDbContext`), exactly like the Stage 11.10 register.

**Dates:** every DATE column is selected as text (`start_date::text AS start_date`, etc.). The pg
driver would otherwise create a local-time JavaScript `Date` and shift the day (this machine is
UTC+05:30; west of UTC it would show the previous day). `toDateText` refuses a `Date` object, so a
future change that forgets the cast fails loudly. Timestamps (`submitted_at`, `reviewed_at`,
`revoked_at`, `generated_at`) stay exact instants and are shown as UTC days, as on all existing
training pages.

**Never selected:** verification codes, storage keys, notes, review notes, withdrawal notes,
revocation reasons, void reasons. The certificate query lists its columns explicitly (no
`SELECT *`), which a test checks.

## 5. Filter behaviour and parameters

All filters are **database parameters** — there is no frontend-only filtering.

| Report           | Filters (URL name)                                                                                                                                  | Sort options                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Completion       | program, cohort                                                                                                                                     | — (database order: summary, then programs by name) |
| Cohorts          | program, cohort, cohortStatus (all/planned/active/completed/cancelled)                                                                              | start date (newest), cohort name, program          |
| Learner progress | learner (name or email, ≤100), program, cohort, enrollmentStatus, eligibility, assessmentStatus, certificateStatus (all/none/valid/expired/revoked) | learner, program, enrollment date, eligibility     |
| Hours — summary  | learner, program, cohort, category                                                                                                                  | learner, program, approved hours                   |
| Hours — entries  | learner, program, cohort, category, status (approval status), submittedFrom/To, approvedFrom/To                                                     | activity date, submitted, learner                  |
| Certificates     | status (valid / expiring 30/60/90 / expired / revoked / no expiry), program, learner (holder), number (≤40), issuedFrom/To, expiresFrom/To          | issued (new/old), expiry, number, holder           |

Plus `page` and `pageSize` (25 / 50 / 100) on every paged report.

- **Validation:** the same Zod rules for every field (UUIDs, enum values, `YYYY-MM-DD` real
  dates, search lengths, page ≥ 1, page size 1–100, offset ≤ 100,000, date ranges not backwards
  and at most 10 years — §17).
  The service uses the **strict** schema (unknown fields or bad values → `ValidationError`, the
  database is not called). The page uses a **lenient** parser: a bad value is not applied and is
  listed in a yellow box "Some filters were not valid and were NOT applied - the results below do
  not use them"; the other filters still apply (design §6). A bad date range is dropped as a
  whole, never half-applied.
- **Page reset:** the filter form has no `page` field, so "Apply filters" always starts on page 1.
  Removing one filter or "Clear all filters" also goes to page 1.
- **Filters kept across pages:** the Previous/Next links rebuild the address from the current
  query and change only `page`.
- **Active filters:** shown under the form as removable chips ("Program: Alpha ×"), with program
  and cohort shown by name; "No filters applied - showing everything" when none.
- **Clear filters:** keeps sort order and page size, removes every filter.
- **Tabs:** switching tabs keeps program and cohort (where the report supports them); statuses,
  sorting and page start fresh. The hours summary/entries switch also keeps the learner search.
- **Not supported by the database (documented, not faked):** the Certificates report has **no
  cohort filter** (the page says so); the Completion report has no date range or status filter;
  the Cohorts report has no date range or learner search; the hours summary has no status or date
  filter (it shows every status as its own column instead).
- **Cohort list:** when a program is selected, the cohort dropdown shows only that program's
  cohorts. A mismatched program+cohort pair from a hand-edited address simply returns no rows.

## 6. Summary calculations and sources

No summary figure is calculated in TypeScript.

| Tab              | Cards                                                                                                                                                                                            | Source                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Completion       | Learners (each person once), Enrollments, Active, Completed, Withdrawn, Completion rate, Eligible enrollments (+ eligible learners), Certificate holders, Valid / Expired / Revoked certificates | the `summary` row of `report_completion` (de-duplicated by the database) |
| Cohorts          | Cohorts matching the filters                                                                                                                                                                     | `total_count`                                                            |
| Learner progress | Enrollments matching the filters                                                                                                                                                                 | `total_count`                                                            |
| Hours summary    | Learner and category rows matching                                                                                                                                                               | `total_count`                                                            |
| Hours entries    | Entries matching the filters                                                                                                                                                                     | `total_count`                                                            |
| Certificates     | Certificates matching the filters                                                                                                                                                                | `total_count`                                                            |

- The **filtered total** (cards and "Showing 26–50 of 120 …") is always the database's
  `total_count`, never the number of rows on the page. Tests check both (page of 25 → total 35).
- Per-row cohort figures (averages, approved hours, assessment passes, eligibility, certificate
  counts) are the database's values; withdrawn learners are excluded by the function, as the page
  notes.
- Completion rate shows "—" when there are no enrollments (the database returns null).
- **Not added on purpose:** per-status counts for the Learner, Hours and Certificate tabs. They
  would need extra function calls per page view (or new database functions); the Completion tab
  already shows the organization-wide certificate and eligibility counts.

## 7. Navigation and permissions

- `ORG_NAV_ITEMS` (`src/components/org-nav.tsx`): **Reports** → `reports:view`; **My report** →
  `records:view-own`.
- `TRAINING_PAGE_PERMISSIONS`: `reports: "reports:view"`, `myReport: "records:view-own"`.
- **No new permission.** Existing matrix: `reports:view` = owner, admin, coordinator;
  `records:view-own` = learner. Assessors have neither, so they see no Reports link and get
  "access denied" on the URL. Learners do not see Reports.
- **Enforced three times:** page (`requireOrgPermission`), service (`hasPermission` in every
  loader), database (each 0035 function checks the organization and the role; wrong role → 42501
  → `ForbiddenError`).

## 8. My Report behaviour

- One card per enrollment (newest first, the database's order): program, cohort, enrollment status,
  enrolled/completed/withdrawn dates, requirements met / total, approved hours (of required) and
  pending hours ("not counted yet"), assessments, eligibility badge, certificate (state, number,
  expiry). Links to My progress, My approved hours and My certificates.
- The learner **cannot ask for another learner's data**: the route has no id, `getMyReport(actor)`
  has exactly one argument (the verified actor), and `app.my_report` selects by the session user.
  Tests: Ben sees only his enrollment; Ava sees only her two; a learner of organization B with R's
  id forged gets nothing; a former member gets nothing.
- Staff (owner/admin/coordinator/assessor) are refused (`records:view-own` is learner-only).
- **Empty state:** "You are not enrolled in any program in this organization yet. When a
  coordinator enrolls you, your progress, hours and certificates will appear here." with a link to
  My training.

## 9. Dark mode and responsive behaviour

- **Dark mode:** only the project's Tailwind palette; every colored surface, border and strong text
  has a `dark:` pair (same style as Stage 11). No inline styles, no fixed hex colors. An automated
  test renders all six screens plus My report and checks every colored class list (more than 30)
  has its `dark:` variant.
- **Responsive:**
  - Tables: from the `md` breakpoint a real `<table>` inside its own horizontal scroll area
    (the page itself never scrolls sideways); on phones each row becomes a card with every value
    labelled by its column name (`<dl>`).
  - Filters: 1 column on phones, 2 on small tablets, 4 on desktop.
  - Summary cards: 2 / 3 / 4 columns.
  - Tabs wrap instead of overflowing.
  - Long names, emails and certificate numbers wrap (`break-words` / `break-all`).
- **What was tested:** the markup (classes and structure) by automated tests. **Not tested in a
  real browser**: local sign-in needs a real Cognito login and the project has no browser-test
  tool. See the manual checklist in §15.

## 10. States

| State                | How                                                                                                                                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loading              | `Suspense` fallback "Loading reports…" / "Loading your report…" (`role="status"`), same pattern as the other training pages.                                                                                                                   |
| Empty                | Dashed box: "No cohorts have been created …" (nothing at all), "Nothing matches these filters. Change or clear the filters." (filtered), "There is nothing on this page. Go back to the first page." (past the end, with a "First page" link). |
| Invalid filters      | Yellow alert listing what was NOT applied; a bad date range also shows a red message under its fields before submitting.                                                                                                                       |
| Database unavailable | The existing amber "Reports are temporarily unavailable" box inside the page (nav still shown).                                                                                                                                                |
| Unexpected error     | `error.tsx`: "Something went wrong … Try again", no technical details.                                                                                                                                                                         |
| Unauthorized         | Existing redirects from `requireOrgPermission` (sign-in / access denied / not found).                                                                                                                                                          |

## 11. Tests and exact results

New test files:

| File                                 | Tests | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | ----: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/training/reports.test.ts`     |    50 | No database. Parsing (defaults, lenient, strict, ranges, page too far); each loader calls the right function with the right parameters in order (captured SQL); dates selected as text; paging uses the database total; role and validation refusals before any database call; mapping (dates must be text, bigint/numeric); error mapping; links keep filters / reset page / tabs carry program and cohort; active filters and clear; wording ("Pending review" never "Approved"); rendering of all 5 tabs, both hours views and My report; pagination links; empty, invalid, unavailable and error states; responsive structure; dark-mode pairs.                                                                                                                                                                                                                         |
| `tests/training/date-range.test.ts`  |     8 | The date-range rule itself: real calendar days (leap years, month lengths, 1900–2999, wrong formats), adding years (29 February), valid / open / exactly 10 years / 10 years + 1 day / backwards / invalid ends, messages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `tests/db/reports-dashboard.test.ts` |    21 | Real database as the app role. Page decision per role (owner/admin/coordinator allowed; assessor and learner refused; learner allowed on My report); cross-tenant → not found; service refuses assessor/learner; database still refuses with a forged role; cross-tenant forged org id gets nothing; learner sees only own report; completion figures equal the function's (learners counted once: 35 enrollments, 34 learners); program/cohort/status/date/category filters; dates exact text (00:30 UTC enrollment stays on its day); paging totals (25 + 10 of 35, no duplicates); hours ledger rules; certificate statuses equal the function's; eligibility equals the function's; no private text or verification codes in any result; invalid input refused; exactly 10 years runs end to end on both date-range tabs, 10 years + 1 day refused for all four ranges. |

Existing test files changed (only extended; no assertion removed or loosened):

- `tests/orgs/training-permissions.test.ts`: +2 page entries (`reports` → owner/admin/coordinator
  only; `myReport` → learner only) and +1 navigation test (Reports only for managers, My report
  only for learners). The file's exhaustive type forced these additions.
- `tests/orgs/staff-nav.test.ts`: the exact list of learner navigation keys now ends with
  `"my-report"` (the same kind of update Stage 11.10 made for `"my-certificates"`). The test still
  checks the exact list.

Results (all with the real test database, `REQUIRE_DATABASE_TESTS=1`):

| Run                                                                                                                                                | Result                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Focused (8 files: the 3 new files, the 12.2 `reports.test`, the 2 extended files, and both 11.10 certificate-register files as a regression check) | **245 / 245 passed**                          |
| Full suite, parallel, run 1                                                                                                                        | **128 files, 2,358 / 2,358 passed** (74.2 s)  |
| Full suite, parallel, run 2                                                                                                                        | **128 files, 2,358 / 2,358 passed** (75.8 s)  |
| Full suite, parallel, run 3                                                                                                                        | **128 files, 2,358 / 2,358 passed** (74.4 s)  |
| Full suite, sequential (`--maxWorkers=1`)                                                                                                          | **128 files, 2,358 / 2,358 passed** (209.8 s) |

Before the correction the full suite was 127 files / 2,335 tests (3 parallel + 1 sequential, all
passed). After the correction: 2,335 → 2,358 (+23). 22 of them are the new date-range tests (8 +
13 + 1, see §17); I did not trace the remaining 1 to a specific test (as with the 2 below).

In the first version, before the `staff-nav` update, the first three parallel runs each had 1 failure: that exact-list
test (expected, see above). After it, everything passed. Stage 12.2 ended at 2,273 tests; now
2,335 (+62). 60 of them are the new tests listed above (37 + 20 + 3); I did not trace the other 2
to a specific parameterized test.

The test fixtures clean up after themselves (checked: no `t123-` or `t122-` rows left in
`credentialtrack_test`).

## 12. Quality checks

| Check                                        | Result                                                                                                                                                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx prettier --check .`                     | passed                                                                                                                                                                                                                |
| `npm run typecheck` (`next typegen` + `tsc`) | passed (0 errors)                                                                                                                                                                                                     |
| `npm run lint`                               | passed — 0 errors, the same 2 old warnings (`src/server/training/progress.ts:509, 665`)                                                                                                                               |
| `npx drizzle-kit generate`                   | "No schema changes, nothing to migrate"                                                                                                                                                                               |
| `npx drizzle-kit check`                      | "Everything's fine"                                                                                                                                                                                                   |
| `npm run db:check:migrations`                | passed — existing migrations unchanged (history, drift, append-only)                                                                                                                                                  |
| `npm run build` (production)                 | **passed** (re-run after the correction) without the low-memory workaround; `/org/[slug]/reports` and `/org/[slug]/my-report` built as partial-prerender routes. `next.config.ts` unchanged (sha256 `32f12b85…6b4d`). |
| Fresh PostgreSQL 17 migration / security run | not re-run — no database change in 12.3 (done in 12.2: 36 migrations, security passed)                                                                                                                                |
| Real-browser check (light/dark, 3 widths)    | **not done** (needs a Cognito login) — see §15                                                                                                                                                                        |

## 13. Files

New:

- `src/server/training/reports.ts`
- `src/app/org/[slug]/_training/report-format.ts`
- `src/app/org/[slug]/_training/report-ui.tsx`
- `src/app/org/[slug]/_training/report-views.tsx`
- `src/app/org/[slug]/reports/page.tsx`, `src/app/org/[slug]/reports/error.tsx`
- `src/app/org/[slug]/my-report/page.tsx`, `src/app/org/[slug]/my-report/error.tsx`
- `src/lib/date-range.ts`
- `src/app/org/[slug]/_training/date-range-fields.tsx`
- `tests/training/reports.test.ts`
- `tests/training/date-range.test.ts`
- `tests/db/reports-dashboard.test.ts`
- `docs/stage-12.3-implementation-report.md` (this file)

Changed:

- `src/components/org-nav.tsx` (+2 nav items)
- `src/server/training/ui-permissions.ts` (+2 page permissions)
- `src/app/org/[slug]/_training/ui-classes.ts` (+ `filterLabelClass`, shared with the client date fields)
- `tests/orgs/training-permissions.test.ts` (extended)
- `tests/orgs/staff-nav.test.ts` (learner nav list + "my-report")

Not touched: migrations (0000–0035), snapshots, journal (the 12.2 changes are still there,
uncommitted), `package.json`, lock file, `next.config.ts`, CDK, Docker files, `.env*`.

## 14. Known limitations

1. **Not checked in a real browser** (light/dark, phone/tablet/desktop). Only the markup was
   tested automatically.
2. **Filters not offered because the database functions do not support them:** cohort filter on
   Certificates; date ranges on Completion and Cohorts; status/date filters on the hours summary.
   Adding them needs a new migration (out of scope).
3. **No per-status counts** on the paged tabs (only the filtered total), to keep one function call
   per view.
4. The **10-year limit is enforced by the application** (server and browser), not by the 0035
   database functions (they are unchanged, as required). The Stage 11.10 certificate register
   page (`/certificates`) keeps its own Stage 11.10 rules (no 10-year limit); only the Stage 12
   reports use the new rule.
5. When a date range is rejected on the page, the date fields are shown empty again (the range was
   not applied); the warning says which range and why.
6. **Tab switching reloads the selected report** from the server (by design: only the active tab is
   loaded, and figures should be current). Next.js may reuse a recently visited tab briefly from its
   client router cache.
7. **Filter lists:** each view also loads the organization's programs and (except Certificates) all
   cohorts for the dropdowns (2 small extra queries through existing services, not report data).
   An organization with thousands of cohorts would get a long dropdown.
8. **Completion and Cohorts at 5,000 enrollments take about 1.2 s** (measured in 12.2); the page
   shows the loading state meanwhile. Not changed (no semantics or authorization changes for speed).
9. "Learner progress" links to the existing staff progress page per enrollment; there are no other
   drill-down links.
10. No API routes, exports, CSV/PDF or evidence packs (Stage 12.4+).

## 15. Manual browser checklist

Sign in locally (Cognito) and use an organization with some data.

1. As **owner**, **admin** and **coordinator**: "Reports" is in the navigation; the page opens on
   Completion.
2. As **assessor**: no "Reports" link; opening `/org/<slug>/reports` shows "access denied".
3. As **learner**: no "Reports" link, a "My report" link; `/org/<slug>/reports` shows "access
   denied"; `/org/<slug>/my-report` shows own enrollments only.
4. Each of the five tabs opens and shows the correct heading, cards and table; Training hours
   switches between "Summary by learner and category" and "Individual entries".
5. Choose a program → Apply: the cohort dropdown shows only that program's cohorts; an "Active
   filters" chip appears; switching tabs keeps the program.
6. On a tab with more than 25 rows: Next / Previous keep the filters; changing a filter goes back to
   page 1; "Showing 26–50 of N" matches the card total.
7. Remove one chip (×) and use "Clear all filters".
8. Put a bad value in the address (`?report=cohorts&cohortStatus=bogus`): yellow warning, page still
   works.
9. Hours entries: filter "Pending review" — none shows as approved; "Approved from/to" one day.
10. Certificates: Valid / Expiring / Expired / Revoked badges match the certificate register page.
11. Dates: an enrollment created just after midnight UTC shows that UTC day.
12. **Dark mode** (OS or browser setting): all tabs, cards, tables, badges, filter form and empty
    states are readable.
13. **Widths:** phone (~375 px) shows row cards and no sideways page scroll; tablet (~768 px) shows
    the table; desktop shows 4 filter columns.
14. Stop the database container while on the page and reload: "Reports are temporarily
    unavailable". Start it again.
15. A learner with no enrollments sees the "You are not enrolled…" message on My report.

## 16. Confirmation

- **No commit, no push, no deploy.**
- **No AWS resources** changed; no CDK changes.
- **No production database** touched. Only the local test database `credentialtrack_test` was used
  (by the test suite); the development database `credentialtrack` was not touched.
- The project database container `credentialtrack-db-1` was stopped and started again for the
  production build (as in earlier stages); no other Docker container was touched.
- No migration created or modified; migration 0035 and older are unchanged.
- No packages installed; `package.json` and the lock file are unchanged.
- No secrets or environment files changed or printed.
- All Stage 12.1 and 12.2 work is preserved and still uncommitted.

## 17. Correction — 10-year date-range limit

**Rule (design §6):** "A range wider than 10 years or a 'from' after 'to' is a validation error in
the API and a friendly warning on the page (the other filters still apply)."

**Date ranges covered** (every date range in the Stage 12 reports):

| Tab                      | Range                                                |
| ------------------------ | ---------------------------------------------------- |
| Training hours — entries | Submitted from / to (`submittedFrom`, `submittedTo`) |
| Training hours — entries | Approved from / to (`approvedFrom`, `approvedTo`)    |
| Certificates             | Issued from / to (`issuedFrom`, `issuedTo`)          |
| Certificates             | Expires from / to (`expiresFrom`, `expiresTo`)       |

The other tabs have no date filters.

**One rule, used everywhere** — `src/lib/date-range.ts` (pure, no Node/Next imports):

- each end must be a real calendar day `YYYY-MM-DD` between 1900 and 2999 (leap years and month
  lengths checked);
- the start must not be after the end;
- the end may be at most 10 calendar years after the start: 2016-03-15 → 2026-03-15 is allowed
  (exactly 10 years), 2026-03-16 is not. From 29 February the limit is 28 February when that year
  has no 29 February;
- an open range (only "from" or only "to") is allowed.

It is string arithmetic on the `YYYY-MM-DD` text — no `Date` objects in local time, so there is no
timezone shift. The dates still reach PostgreSQL as plain `YYYY-MM-DD` text and are still
returned as text.

**Server side:**

- Service (`reports.ts`, strict schema): an invalid date, a backwards range or a range of more than
  10 years → `ValidationError` with a clear message (e.g. "The approval date range can be at most
  10 years."). The database is **not called**.
- Page (lenient parser): a date range with **any** problem (either end not a real date, backwards,
  more than 10 years) is **dropped as a whole** — never half-applied — and the page shows the
  yellow alert "Some filters were not valid and were NOT applied - the results below do not use
  them" with the reason. The other filters still apply (design §6). A dropped range is not listed
  under "Active filters", so the screen never suggests a filter that is not in effect.

**Browser side** (`date-range-fields.tsx`, the only new client component):

- the date pickers are limited: "to" from the start date up to 10 years later; "from" from 10
  years before the end date up to the end date;
- a problem is shown at once in red under the fields (`role="alert"`, `aria-invalid`,
  `aria-describedby`) and set as the field's validity message, so the browser does not submit the
  form until it is fixed;
- the help text under both filter forms says "a date range can be at most 10 years".

The browser check is only a convenience: the server checks again.

**Tests added:** 8 in `tests/training/date-range.test.ts`; 13 in `tests/training/reports.test.ts`
(the strict schema and the page parser for each of the 4 ranges with valid, exactly 10 years,
10 years from 29 February, open, 10 years + 1 day, backwards and invalid dates; two ranges at
once; combination with other filters; loaders refuse before the database and send exactly-10-year
ranges as plain text; the date fields' picker limits and message; both tabs use them; the
"NOT applied" warning); 1 in `tests/db/reports-dashboard.test.ts` (real database: exactly 10
years returns the right rows on both tabs, 10 years + 1 day refused for all four ranges). One
expectation in my own new `reports.test.ts` was updated on purpose: an invalid "from" date now
drops the whole range with one message (before, only that end was ignored).

**Not changed:** migration 0035 and older, the database functions, `package.json`, the Stage 11.10
register.
