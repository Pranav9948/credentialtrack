# Stage 12.4 — Report API: implementation report

Status: **implemented and tested, NOT committed.** Waiting for review. Stage 12.5 not started.

## 1. Endpoint design and final paths

Six `GET` endpoints. They follow the existing API layout under `/api/v1/orgs/{slug}/...`, like the
Stage 11.10 certificate register API.

| #   | Path                                       | Report                                            | Who                       |
| --- | ------------------------------------------ | ------------------------------------------------- | ------------------------- |
| A   | `/api/v1/orgs/{slug}/reports/completion`   | Organization completion summary                   | owner, admin, coordinator |
| B   | `/api/v1/orgs/{slug}/reports/cohorts`      | Cohort report                                     | owner, admin, coordinator |
| C   | `/api/v1/orgs/{slug}/reports/learners`     | Learner progress                                  | owner, admin, coordinator |
| D   | `/api/v1/orgs/{slug}/reports/hours`        | Training hours (`view=summary` or `view=entries`) | owner, admin, coordinator |
| E   | `/api/v1/orgs/{slug}/reports/certificates` | Certificates                                      | owner, admin, coordinator |
| L   | `/api/v1/orgs/{slug}/my/report`            | The signed-in learner's own report                | learners                  |

**Why there is a My Report endpoint.** The design asks for one: §8 describes the learner's own
report and §16 lists `GET /my/report`. It also matches the current access pattern:

- learners already read their own records through `/api/v1/orgs/{slug}/my/*` APIs, all protected
  by `records:view-own`;
- the Stage 12.3 page `/org/{slug}/my-report` already calls the same loader, `getMyReport`.

The endpoint takes **no** learner, user or enrollment parameter. The database chooses the rows
from the session user.

Hours is one endpoint with a `view` parameter rather than two endpoints, matching the
dashboard's Training hours tab. `view=summary` is the default.

## 2. HTTP methods and query parameters

All endpoints accept only `GET`. Path parameter: `slug`, 1–100 characters. **Unknown query
parameters are refused (400)**, and so is the same parameter given twice. Blank values mean
"not set". The default is the first value in each list.

| Endpoint            | Parameters                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| completion          | `program`, `cohort` (UUIDs). Not paged.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| cohorts             | `program`, `cohort`; `cohortStatus` = all \| planned \| active \| completed \| cancelled; `sort` = start_desc \| name_asc \| program_asc; `page`, `pageSize`                                                                                                                                                                                                                                                                                                 |
| learners            | `program`, `cohort`; `learner` (text search, ≤ 100 characters); `enrollmentStatus` = all \| active \| completed \| withdrawn; `assessmentStatus` = all \| none_required \| passed_all \| in_progress; `eligibility` = all \| eligible \| requirements_not_met \| withdrawn \| no_requirements; `certificateStatus` = all \| none \| valid \| expired \| revoked; `sort` = learner_asc \| program_asc \| enrolled_desc \| eligibility_asc; `page`, `pageSize` |
| hours (both views)  | `view` = summary \| entries; `program`, `cohort`, `learner`; `category` = all \| classroom \| practical \| online \| supervised_placement \| other; `page`, `pageSize`                                                                                                                                                                                                                                                                                       |
| hours, summary only | `sort` = learner_asc \| program_asc \| approved_desc                                                                                                                                                                                                                                                                                                                                                                                                         |
| hours, entries only | `status` = all \| submitted \| approved \| rejected \| withdrawn \| revoked; `submittedFrom`, `submittedTo`, `approvedFrom`, `approvedTo` (YYYY-MM-DD); `sort` = activity_desc \| submitted_desc \| learner_asc                                                                                                                                                                                                                                              |
| certificates        | `status` = all \| valid \| expiring_30 \| expiring_60 \| expiring_90 \| expired \| revoked \| no_expiry; `program`, `learner`; `number` (≤ 40 characters); `issuedFrom`, `issuedTo`, `expiresFrom`, `expiresTo`; `sort` = issued_desc \| issued_asc \| expiry_asc \| number_asc \| holder_asc; `page`, `pageSize`                                                                                                                                            |
| my/report           | none (any parameter → 400)                                                                                                                                                                                                                                                                                                                                                                                                                                   |

- `page`: a whole number, 1 or more, default 1.
- `pageSize`: 1–100, default 25.
- `(page − 1) × pageSize` may be at most 100,000; the database refuses deeper offsets.

**Sort direction** is part of each sort value (for example `issued_desc`); there is no separate
`direction` parameter. A value that is not in the list, such as `learner_desc` or `holder_desc`,
gets a 400. This keeps the sorting a fixed list chosen by the database functions, so no
client text ever reaches an ORDER BY.

## 3. Response contracts

They follow the existing conventions in `src/server/api/handler.ts`. Every response has
`Cache-Control: no-store`.

**Paged reports (cohorts, learners, hours, certificates):**

```json
{ "data": [ ...rows... ],
  "meta": { "page": 1, "pageSize": 25, "total": 33, "totalPages": 2,
            "hasNext": true, "hasPrevious": false } }
```

For hours, `meta` also has `"view": "summary"` or `"view": "entries"`.

**Completion (not paged):**

```json
{ "data": { "organizationName": "...", "generatedAt": "2026-12-06T...Z",
            "summary": { "totalEnrollments": 2, ... }, "programs": [ ... ] } }
```

**My report:** `{ "data": [ ...the learner's own enrollments, newest first... ] }`. A learner with
no enrollments gets `{ "data": [] }`.

**Rows** are exactly the Stage 12.3 loader items, turned into JSON:

- calendar dates (enrolled on, activity date, issued on, ...) are plain `"YYYY-MM-DD"` text, read
  from the database as text with no timezone conversion;
- timestamps are ISO strings;
- minutes are whole numbers.

**Errors:**

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "...",
    "requestId": "...",
    "fieldErrors": { "sort": ["Unknown sort order."] }
  }
}
```

The values the client sent are never repeated back in an error.

## 4. Loaders reused

The handlers contain no SQL and no report logic. Each makes **one** loader call, and each loader
calls **one** 0035 database function.

| Endpoint       | Loader (`src/server/training/reports.ts`) | Database function (0035)   |
| -------------- | ----------------------------------------- | -------------------------- |
| completion     | `getCompletionReport`                     | `app.report_completion`    |
| cohorts        | `getCohortReport`                         | `app.report_cohorts`       |
| learners       | `getLearnerReport`                        | `app.report_learners`      |
| hours, summary | `getHoursSummaryReport`                   | `app.report_hours_summary` |
| hours, entries | `getHoursEntryReport`                     | `app.report_hours_entries` |
| certificates   | `getCertificateReport`                    | `app.report_certificates`  |
| my/report      | `getMyReport`                             | `app.my_report`            |

The logic for eligibility, approved hours, assessment state and certificate state stays in the
database functions, unchanged.

Small additions to `reports.ts`:

- **`hoursQuerySchema`.** Reads `view`, then checks the other parameters against the strict
  schema for that view. It reuses `hoursSummaryQuerySchema` and `hoursEntryQuerySchema` and
  produces `{ view, query }`.
- **`reportPageMeta(page)`.** Builds the `meta` object from a loader result.

## 5. Authorization

Everything goes through the existing `apiRoute` wrapper. There is no new authentication code and
no Clerk.

1. **Signed Cognito session cookie.** None or invalid → 401 `UNAUTHENTICATED`.
2. **Organization check.** The existing `evaluateOrgAccess` (Stage 5) looks up the organization
   by slug plus the session user, and finds the membership and role on the server.
3. **Permission check.**
   - The staff reports need `reports:view` (owner, admin, coordinator). Assessors and learners
     get 403 before any report query runs.
   - `my/report` needs `records:view-own`. Staff and assessors get 403.
4. **Second check in the loaders.** The loaders check the role again (`hasPermission(actor.role, "reports:view")`, or
   `records:view-own` for My report), and
   the 0035 functions check role and organization a third time inside the database (SQLSTATE
   42501 → 403). No database check was weakened.

## 6. Tenant isolation

- **Organization id.** The client never sends one. It comes only from `evaluateOrgAccess`, using
  the slug in the path plus the session user.
- **Another organization's slug.** If a user changes the slug to another organization's, they are
  not a member there, so they get **404 "Organization not found."**. That is the same answer as
  for a slug that does not exist, so it does not reveal that the organization exists. Tests check
  this for all six routes.
- **Faked identifiers.**
  - Query parameters such as `orgId`, `organizationId`, `role` and `userId` are refused (400).
  - Headers such as `x-org-id`, `x-user-role` and `x-user-id` are ignored: a learner sending
    `x-user-role: owner` still gets 403, and organization B's coordinator still sees only
    organization B.
- **My report.**
  - It has no parameter for choosing a learner, so one learner can never ask for another's report.
  - Learner B with organization R's slug gets 404.
- **Database row-level security** (with `app.current_org_id`/`app.current_user_id` set by
  `withDbContext`) still applies underneath.

## 7. Input validation

Strict Zod schemas (`z.strictObject`) check every parameter **before** any database call. Tests
confirm that no validation failure reaches the database.

- Ids must be UUIDs, for example `program=not-a-uuid` → 400.
- Status, category, eligibility and other choice values must come from the fixed lists.
- `sort` must be one of the listed values; direction is included in the value.
- `page` must be a whole number ≥ 1, and `pageSize` must be 1–100.
- `learner` search ≤ 100 characters; `number` search ≤ 40 characters.
- **Invalid combinations are refused, not ignored:**
  - `status` or date filters on the hours summary view;
  - `cohort` on certificates;
  - `page` on completion;
  - `learner` on cohorts;
  - any parameter on my/report.
- The same parameter twice → 400.
- Invalid values are never silently ignored. The API uses the strict schemas; the lenient
  parsers stay page-only.

## 8. Date-range validation

Date validation reuses `src/lib/date-range.ts` from the Stage 12.3 correction.

- **Format:** a real calendar day as `YYYY-MM-DD`, years 1900–2999. `2026-02-29` and
  `2026-13-01` are refused.
- **Order:** the start must not be after the end.
- **Length:** at most **10 years**.
  - Exactly 10 years is accepted (tested: `2016-03-05..2026-03-05` → 200).
  - One more day is refused.
  - A start of 29 February counts 10 years ending on 28 February.
- **Ranges covered:** hours entries (`submitted*`, `approved*`) and certificates (`issued*`,
  `expires*`).
- **Text only:** dates stay plain text end to end, with no timezone conversion. Days are UTC days
  as in Stage 12.3.
- **Error messages** name the range, for example: `"The approval date range can be at most 10
years."`

## 9. Pagination metadata

- **`total`.** The total number of matching rows, counted by the database function with
  `count(*) OVER ()` over the filtered rows. It is not the length of the page.
- **Rows fetched.** Only the requested page, with LIMIT/OFFSET inside the function. Nothing loads
  every row.
- **The other fields:**
  - `totalPages = ceil(total / pageSize)`;
  - `hasNext` and `hasPrevious` come from the loader;
  - filters apply to every page.
- **Empty result:**
  `{ data: [], meta: { page: 1, pageSize: 25, total: 0, totalPages: 0, hasNext: false, hasPrevious: false } }`.
- **Completion** is not paged and has no `meta`. **My report** is not paged (a learner has a
  handful of enrollments).
- **Tested on the real database:** 33 learners → page 1 has 25 rows with `total` 33 and
  `totalPages` 2, and page 2 has 8. A cohort filter with `pageSize=10&page=4` gives `total` 31 and
  1 row.

## 10. Errors and status codes

| Situation                                                              | Status  | `error.code`                            |
| ---------------------------------------------------------------------- | ------- | --------------------------------------- |
| Not signed in / bad session                                            | 401     | `UNAUTHENTICATED`                       |
| Signed in, wrong role (missing permission, or the database says 42501) | 403     | `FORBIDDEN`                             |
| Organization suspended                                                 | 403     | (existing Stage 5 behaviour, unchanged) |
| Unknown organization **or** not a member (non-disclosure)              | 404     | `NOT_FOUND`                             |
| Invalid parameter or combination                                       | 400     | `VALIDATION_FAILED` + `fieldErrors`     |
| Database unavailable                                                   | **503** | `UNAVAILABLE`                           |
| Anything unexpected                                                    | 500     | `INTERNAL`                              |

**Change to the shared wrapper.** I added an **opt-in** `mapError` option to
`ApiRouteOptions` in `src/server/api/handler.ts`. The report routes set
`mapError: reportErrorFor`. Before this change, a database outage _during the organization check_
became a 500, because the global `toAppError` does not treat connection errors as 503. Routes
that do not set `mapError` behave exactly as before.

**Nothing leaks in error bodies.** No SQL, function names, connection strings, stack traces, file
paths or database messages appear; tests check for `SELECT`, `app.report`, `postgres://`,
`pg_sleep`, `"    at "` and `.ts`.

**Logging.** The existing structured logger writes one line per request with the request id,
route, status and duration.

- For 5xx errors, the error is logged only as its type plus the database code (for example
  `dbCode: "XX000"`). The raw database message is redacted.
- Report rows and query values are never logged.

## 11. 503 behaviour

`reportErrorFor` uses the existing `isTemporarilyUnavailable` from Stage 11.10. It treats these
as "temporarily unavailable" and returns **503** with the message "Reports are temporarily
unavailable. Please try again in a moment.":

- `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`;
- Postgres 57P01/57P02/57P03 (shutdown or starting up), 53300 (too many connections) and
  08000–08006 (connection failures);
- "Connection terminated" / "timeout exceeded when trying to connect".

It checks the error and up to 3 levels of `cause`.

This works whether the database fails inside the loader or during the session/organization
check (the `mapError` change). Tests cover four kinds of unavailable error in both places.

## 12. Tests and exact results

**New test files:**

| File                               | Tests | What it covers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/api/reports-routes.test.ts` | 70    | The route handlers with a mocked organization check and database: 401 on all 6 routes; 403/404 never reach the database; the my/report permission; 30 validation cases, all 400 with no database call; date messages; exactly 10 years → 200; `meta` built from the database total (120 → `totalPages` 5); empty meta; hours `meta.view`; no meta on completion; `no-store`; 503 (4 error kinds × loader and organization check); a safe 500 with no leaks; redacted logs; 42501 → 403                                                                                                                                                                                                                                                                                                 |
| `tests/db/reports-api.test.ts`     | 37    | End to end on the **real test database** as the restricted app role, using real signed session cookies and two organizations: owner/admin/coordinator 200 on all 5 staff APIs; assessor and learner 403; 401; another organization's slug, an unknown slug and a non-member all → 404 with the same message; each tenant sees only its own rows; faked parameters and headers; my/report isolation (own enrollments only; staff 403; another organization's learner 404); data **equal to the loader output**; pagination meta; hours summary and entries; certificate states; nothing private in any response (descriptions, notes, reasons, verification codes); 19 validation cases with the field named; 5 invalid combinations; exactly 10 years accepted; no SQL in error bodies |

**Results (exact):**

- New real-database file alone: **37/37 passed** (after one fixture fix: a submitted hour entry may
  not carry a review note under the `hour_entries_lifecycle` constraint).
- Focused run, 10 files: **354/354 passed**. The files were the two new API files, the 12.3
  report and date-range tests, the 12.2/12.3 database report tests, the certificate API
  regression test, the permission and nav tests, and the handler tests.
- Full suite, parallel, 130 files: **2,465/2,465 passed** in each of 3 runs (70.6 s, 71.9 s,
  70.1 s).
- Full suite, sequential (`--maxWorkers=1`): **2,465/2,465 passed** (196.9 s).
- The total was 2,358 after Stage 12.3; 2,358 + 70 + 37 = 2,465.

## 13. Quality checks

| Check                                                                       | Result                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx prettier --check .`                                                    | Pass. The new DB test file was formatted first with `prettier --write` on that file only.                                                                                                                                         |
| `npm run typecheck` (`next typegen` + `tsc --noEmit`)                       | Pass                                                                                                                                                                                                                              |
| `npm run lint`                                                              | Pass: 0 errors and the same 2 old warnings (`progress.ts:509`, `:665`)                                                                                                                                                            |
| `npx drizzle-kit generate`                                                  | "No schema changes, nothing to migrate"                                                                                                                                                                                           |
| `npx drizzle-kit check`                                                     | "Everything's fine"                                                                                                                                                                                                               |
| `npm run db:check:migrations`                                               | "Migration checks passed (history, drift, append-only)"                                                                                                                                                                           |
| Leftover test rows                                                          | None (`t124` orgs: none, users: 0)                                                                                                                                                                                                |
| Production build, normal (15 workers)                                       | **Failed:** compiled and passed TypeScript, then a page worker crashed (`exited with code 3221226505`) with about 2.5 GB RAM free. This is the known low-memory problem on this laptop, not a code error.                         |
| Production build, with the documented temporary `experimental: { cpus: 4 }` | **Passed with 4 workers** (exit 0). The 6 new API routes appear in the route list. `next.config.ts` was restored from a backup in a `finally` block; its hash `32f12b85…f6b4d` matches and `git diff -- next.config.ts` is empty. |

## 14. Files

**New:**

- `src/app/api/v1/orgs/[slug]/reports/completion/route.ts`
- `src/app/api/v1/orgs/[slug]/reports/cohorts/route.ts`
- `src/app/api/v1/orgs/[slug]/reports/learners/route.ts`
- `src/app/api/v1/orgs/[slug]/reports/hours/route.ts`
- `src/app/api/v1/orgs/[slug]/reports/certificates/route.ts`
- `src/app/api/v1/orgs/[slug]/my/report/route.ts`
- `tests/api/reports-routes.test.ts`
- `tests/db/reports-api.test.ts`
- `docs/stage-12.4-implementation-report.md` (this file)

**Changed:**

- `src/server/api/handler.ts`: the opt-in `mapError` option, about 15 lines.
- `src/server/training/reports.ts` (untracked, from 12.3): added `hoursQuerySchema`,
  `HoursApiQuery` and `reportPageMeta`.

**Not changed:**

- migration 0035 and all older migrations;
- the database schema (no new tables);
- `package.json` (no new packages);
- the Stage 11.10 certificate register API.

## 15. Known limitations

1. **Past the last page.** Asking for a page past the end returns `data: []` with `total: 0`,
   because the count comes with the rows. This is the same as the Stage 11.10 register API.
   Clients should use `totalPages` from an earlier page.
2. **Sort direction is fixed per sort value.** There is no free `direction` parameter; for
   example, there is no `learner_desc`. This is deliberate.
3. **No per-status counts** in paged `meta`, only the total. The completion report gives the
   summary counts.
4. **Where the limits are enforced.** The 10-year limit is enforced by the application (Zod), not
   inside the 0035 functions; changing that would need a new migration, which is out of scope.
   The 100-row page size and 100,000 offset limits _are_ also enforced by the database.
5. **No exports.** CSV, Excel, PDF, evidence packs and export jobs are not part of this stage.
6. **No rate limiting** beyond what already exists. This is unchanged from the other APIs.
7. **No real-browser or real-Cognito check.** The tests use the project's signed test sessions;
   there is no live Cognito login here.

## 16. Manual API verification checklist

Sign in to the running app in a browser (the session cookie is sent automatically). Open each URL
or use the browser's network tools. `{slug}` is your organization.

1. As owner/admin/coordinator, open `/api/v1/orgs/{slug}/reports/completion` → 200 with
   `data.summary`.
2. `/api/v1/orgs/{slug}/reports/learners?pageSize=5` → 5 rows. Check that `meta.total` equals
   the count on the dashboard's Learner progress tab.
3. Add `&page=2` → the next 5, and `meta.hasPrevious` is true.
4. `/reports/hours` → `meta.view` is `summary`; `/reports/hours?view=entries&status=submitted` →
   pending entries only.
5. `/reports/certificates?status=revoked` → revoked certificates only, and no verification
   codes in the response.
6. `/reports/learners?sort=learner_desc` → 400 with `fieldErrors.sort`.
7. `/reports/learners?pageSize=101` → 400.
8. `/reports/hours?view=entries&approvedFrom=2010-01-01&approvedTo=2026-01-01` → 400 ("at most
   10 years"); `approvedFrom=2016-01-01&approvedTo=2026-01-01` → 200.
9. `/reports/hours?status=approved` (summary view) → 400.
10. Change `{slug}` to another organization's slug → 404 "Organization not found.".
11. Sign in as an assessor or learner → the staff report URLs return 403.
12. As a learner, `/api/v1/orgs/{slug}/my/report` → only your enrollments; `?userId=...` → 400.
13. Sign out → every URL returns 401.
14. Stop the database (`npm run db:stop`) and reload a report URL → 503 "Reports are temporarily
    unavailable...". Then `npm run db:start`.

## 17. Confirmation

- **Nothing committed and nothing pushed.** All Stage 12.1–12.4 work is uncommitted in the
  working tree.
- **No other changes:**
  - nothing deployed;
  - no AWS resources touched;
  - no production database touched;
  - the developer database `credentialtrack` was not modified.
- **Databases and containers used:**
  - Only the local test database `credentialtrack_test` was used for tests.
  - The local database container was stopped and restarted around the build, as before.
  - The `saas_*` containers were not touched.
- **Git and configuration:**
  - No `git reset`, `clean`, `stash` or checkout-discard.
  - Secrets and environment files were not changed or printed.
- **Not done:** no new packages, and migration 0035 and older migrations were not modified.
  Stage 12.5 has not been started.
