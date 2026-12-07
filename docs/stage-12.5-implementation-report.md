# Stage 12.5 — CSV Exports: Implementation Report

Date: 2026-12-07. Status: **implemented and tested; NOT committed, pushed or deployed.**
Waiting for approval. Stage 12.7 has not been started.

## 1. Summary

Coordinators, admins and owners can now export the five staff reports as CSV files (six files,
because the hours report has two views). The export button sits on the reporting dashboard and
uses the filters on screen.

- **Small exports** (2,000 rows or fewer) are built during the request. The user then lands on
  "My exports", sees the new export already ready, and can download it.
- **Larger exports, and slow learner exports**, are queued and built by the existing background
  worker from Stage 12.6.
- **One pipeline only.** Every export is a `report_exports` row. Small exports go
  `queued → running → ready` inside the request (decision 1 of 2026-12-07), using the same worker
  code as background exports.
- **The rows come from the dashboard's own SQL.** No report calculation was duplicated: the
  dashboard loaders and the CSV builder call the same `REPORT_SQL` functions.
- **No migration.** Migrations 0000–0036 are unchanged. The next migration number is still 0037.

## 2. What was built

| Item                                      | Where                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------- |
| CSV writer (BOM, CRLF, quoting, formula)  | `src/lib/report-exports/csv.ts` (pure, no server imports)                   |
| Six CSV definitions (columns, paging)     | `src/server/exports/csv-reports.ts`                                         |
| Builders registered with the worker       | `src/server/exports/builders.ts`                                            |
| Request service (limits, sync/background) | `src/server/exports/requests.ts`                                            |
| Download service                          | `src/server/exports/download.ts`                                            |
| Download route (requester only)           | `src/app/org/[slug]/exports/[exportId]/download/route.ts`                   |
| "Export CSV" server action                | `src/app/org/[slug]/reports/export-actions.ts`                              |
| Export button on the dashboard            | `src/app/org/[slug]/reports/page.tsx`                                       |
| "Download CSV" link and status notice     | `src/app/org/[slug]/_training/export-views.tsx`, `reports/exports/page.tsx` |
| Shared SQL (no behaviour change)          | `src/server/training/reports.ts` (`REPORT_SQL`)                             |
| Worker dependencies helper                | `src/server/exports/local-worker.ts` (`exportWorkerDeps`)                   |

## 3. The six CSV files

The columns follow design §5 (staff version). The first line holds the column names; after that
come only data rows (decision "Columns only": no filter or title line).

| Report type     | File name example                                 | Rows                                               |
| --------------- | ------------------------------------------------- | -------------------------------------------------- |
| `completion`    | `credentialtrack-completion-<org>-2026-12-07.csv` | 1 organization summary row, then 1 row per program |
| `cohorts`       | `credentialtrack-cohorts-<org>-<date>.csv`        | 1 per cohort                                       |
| `learners`      | `credentialtrack-learners-<org>-<date>.csv`       | 1 per enrollment (learner progress)                |
| `hours_summary` | `credentialtrack-hours-summary-<org>-<date>.csv`  | 1 per learner / enrollment / category              |
| `hours_entries` | `credentialtrack-hours-entries-<org>-<date>.csv`  | 1 per hours entry                                  |
| `certificates`  | `credentialtrack-certificates-<org>-<date>.csv`   | 1 per certificate                                  |

Rules for the values:

- **Never in a file:** internal ids, verification codes, storage keys, hours descriptions,
  review notes, revocation reasons or withdrawal notes. Tests check every one of these.
- **Former members:** a learner who left shows as `(former member)`. In `hours_entries`, a
  reviewer who left also shows as `(former member)`.
- **Formats:** dates as `YYYY-MM-DD`; times as ISO 8601 UTC; numbers as plain digits.
- **The date in the file name** is the day the export completed (UTC). Unsafe characters in the
  organization slug are removed.

## 4. CSV format and formula-injection protection

- **Encoding:** UTF-8, starting with a byte-order mark (BOM, `EF BB BF`) so Excel shows accents
  such as "Zoë" correctly.
- **Line endings:** every line, including the last, ends with `\r\n`.
- **Quoting:** a cell that contains a comma, a double quote or a line break is wrapped in double
  quotes, and any quote inside it is doubled (RFC 4180).
- **Formula injection:** a text cell that starts with `=`, `+`, `-`, `@`, tab or carriage return
  gets a `'` in front. Spreadsheet programs then show it as text instead of running it.
  - Example: a learner named `=HYPERLINK("http://evil.test","click")` becomes
    `"'=HYPERLINK(""http://evil.test"",""click"")"`.
- **Numbers are not prefixed.** A real negative number stays a number. Only text cells are
  protected, which is what makes them safe.

## 5. Limits

| Limit                                  | Value                                | Where enforced                                                          |
| -------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------- |
| Rows per CSV                           | 100,000                              | before building (page-1 total) **and** while building                   |
| Bytes per CSV                          | 25 MiB                               | while building (stops early), then again in the worker and the database |
| Built during the request (sync)        | ≤ 2,000 rows                         | `exportMode()` from Stage 12.6                                          |
| Time for a sync build                  | 60 seconds, then moves to background | `requests.ts`                                                           |
| Export requests per user               | 20 per 10 minutes                    | in-memory limiter (convenience only)                                    |
| Downloads per user                     | 30 per 10 minutes                    | in-memory limiter                                                       |
| Active exports per user / organization | 2 / 5                                | database (0036), the authoritative limit                                |
| Export storage per organization        | 500 MB                               | database (0036)                                                         |

- A report with more than 100,000 rows is refused at request time with a clear message: "more
  than 100,000 rows; please narrow the filters".
- Rows and bytes are counted **while** the file is built, so an oversized file stops early and
  never uses much memory. This settles 12.6 deviation **D13** for CSV.
- The in-memory limiters are per process. They are not the real concurrency control; the
  database limits are, as the brief requires.
- Storage switched off → requests and downloads get 503 "Exports are not available right now".
  This settles 12.6 deviation **D10**.

## 6. Reading the data

- **One transaction per file.** The builder reads every page in a single
  `REPEATABLE READ, READ ONLY` transaction, so all pages come from the same moment and the file is
  consistent.
- **Pages of 100 rows.** It calls the Stage 12.2 report functions 100 rows at a time and stops
  after the first short page.
- **Permissions are checked twice:**
  - by the application, which needs the owner, admin or coordinator role;
  - by the database, whose report functions check the role themselves. A role the application
    wrongly believes in is refused with `42501`.
- **The background build runs as the requester.** The worker builds the file under the
  requester's user, organization and stored role. If the requester lost the role in the meantime,
  the export fails with `permission_lost` and no file is stored.
- **Stored filters are checked again before building.** A stored filter that fails validation
  is treated as tampering: the export fails as `internal`.
- **Learner progress exports with certain filters always run in the background.** These are the
  assessment status, eligibility and certificate status filters, and the "eligibility" sort. For
  them the database has to evaluate every enrollment before it can return any page.

## 7. Audit events

| Event                           | Written by                    | Details (no report data)                                                                         |
| ------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------ |
| `report.export_requested`       | database (0036)               | `report`, `format`, `scope`, `filters` (enum values only; `learnerFilter: true` instead of text) |
| `report.export_started`         | database (worker claim)       | `attempt`                                                                                        |
| `report.export_completed`       | database (worker complete)    | `report`, `format`, `rows`, `bytes`                                                              |
| **`report.exported`** (new)     | application, as the requester | `report`, `format: "csv"`, `mode: "sync"`, `rows`, `bytes`                                       |
| `report.export_failed`          | database                      | `code`, `attempt`                                                                                |
| `report.export_downloaded`      | database (download function)  | `report`, `format`                                                                               |
| `report.export_download_denied` | database                      | `reason` code                                                                                    |

- **Execution mode (decision 2).** The mode is recorded on `report.exported` as `mode: "sync"`.
  Background exports are recognisable by having `report.export_completed` without a
  `report.exported`. The mode **cannot** be added to `report.export_requested` without changing
  migration 0036, so it is not there (see D-5.4).
- **Privacy, tested.** The audit events never contain names, free-text filter values, storage
  keys, file contents or cell values. For example, a "Zoë" learner filter is stored only as
  `learnerFilter: true`.

## 8. Download

- **Route.** `GET /org/[slug]/exports/[exportId]/download` follows the existing certificate
  download route. It requires sign-in and organization access, then calls the 0036 function
  `app.report_export_download`. That function checks four things: the user is the requester (R2),
  the export belongs to the same organization, it is ready and not expired, and the user still
  has the role.
- **Success.** A 302 redirect to a short-lived signed link: 5 minutes, attachment, with the safe
  file name and `text/csv; charset=utf-8`. The storage key never appears in a response.
- **Refusal.** A uniform 404, whatever the reason. The database records
  `report.export_download_denied`.
- **Other errors:**
  - 401: not signed in;
  - 403: organization suspended;
  - 429: download rate limit reached;
  - 503: storage off.

## 9. Tests and exact results

New test files:

| File                                    | Tests | What it covers                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/training/report-csv.test.ts`     |    29 | cell escaping and injection, BOM, CRLF, limits while building, exact headings, no id-like columns, values, former member, file names, filter validation, background rule, paging calls and transaction options, `too_many_rows`, timeout, `permission_lost`, tampered filters, request flow, duplicates, rate limit, error mapping |
| `tests/db/report-csv.test.ts` (real DB) |    15 | see the list below                                                                                                                                                                                                                                                                                                                 |

`tests/db/report-csv.test.ts` runs against the real database as the application role, with local
file storage in a temporary folder. It covers:

- **Contents.**
  - The learner CSV of 233 enrollments has the same rows, in the same order, as the dashboard's
    three pages.
  - The other five files match their dashboard numbers.
  - A program name with a comma and quotes survives intact.
  - "Zoë Ünïcode" survives intact.
  - The injection name and the `=Cohort+1` cohort name are prefixed with `'`.
  - BOM and CRLF are present.
  - No ids, verification codes or private text appear in any of the six files.
- **Filters.** A filtered CSV holds exactly the dashboard's filtered rows.
- **Permissions.**
  - Owner, admin and coordinator can export.
  - Assessor and learner are refused (`permission_lost`). If they claim to be a coordinator, the
    database refuses them (`42501`).
  - Another organization's coordinator gets `42501`.
  - Requests from an assessor or a learner get `ForbiddenError`.
- **Request → file.**
  - A small export is ready after the request, and the stored file equals the built file.
  - The four audit events are present, with no report data.
  - A filtered learner export is queued and scheduled; a duplicate request returns the same
    export; the worker then builds it.
  - Free-text filters never reach the audit.
  - A third active export of the same user is refused (database limit).
  - Storage off → 503.
  - A requester who lost the role before a background build → `permission_lost`, no file.
- **Download.**
  - The requester gets a signed link with the right file name, content type and key.
  - The owner, the admin, another coordinator, an assessor, a learner, another organization and
    an invalid id are all refused.
  - Exactly 1 download audit and 5 denied audits are recorded.
  - An expired export is refused.

Updated Stage 12.6 tests:

| File                                          | Change                                                             |
| --------------------------------------------- | ------------------------------------------------------------------ |
| `tests/training/report-exports.test.ts`       | the "Download" link replaces the disabled button                   |
| `tests/db/report-export-worker.test.ts`       | the builder list now has the six CSV types                         |
| `tests/server/export-local-worker.test.ts`    | passes an explicit empty builder list where it tests "no builders" |
| `tests/scripts/export-worker-options.test.ts` | the CLI logs six builders, so the "no builders" warning is gone    |

Focused results:

- Stage 12.5: 2 files, 44 tests, all passed.
- Stage 12.6 suites: 6 files, 107 tests, passed.
- Existing report suites after the `REPORT_SQL` refactor: 5 files, 214 tests, passed.

Full suite (2026-12-07): **138 files, 2,618 tests, all passed** in each of 3 parallel runs and 1
sequential run (`--no-file-parallelism`). Afterwards the test database had no leftover export,
`t125-` user or `t125-` organization rows.

## 10. Quality checks

| Check                         | Result                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `npx prettier --check .`      | passed                                                                                        |
| `npm run typecheck`           | passed (exit 0)                                                                               |
| `npm run lint`                | passed: 0 errors; the 2 old warnings in `progress.ts` only                                    |
| `npx drizzle-kit generate`    | "No schema changes, nothing to migrate"                                                       |
| `npx drizzle-kit check`       | "Everything's fine"                                                                           |
| `npm run db:check:migrations` | "existing migrations are unchanged … checks passed"                                           |
| `npm run build`               | passed: normal build, 15 workers, no workaround; `next.config.ts` unchanged (sha256 verified) |
| CLI worker `--once`           | ran; logged the six builders; exit 0                                                          |

## 11. Deviations from the design (need approval)

### D-5.1 — Reads in pages of 100, not 1,000

- **Design (§6, §21):** the export worker reads pages of 1,000 rows, using a separate
  `p_limit` maximum of 1,000 for worker calls.
- **Built:** pages of 100, the existing limit of the 0035 functions.
- **Why:** a larger page would need a change to migration 0035 or a new migration 0037. You
  chose "100 rows, no migration".
- **Impact:** about 10 times more function calls. All of them run in one read-only transaction,
  so the file stays consistent. For learner exports with slow filters (see §6), every call
  evaluates all enrollments, which is why those always run in the background.

### D-5.2 — Small exports also produce `export_started` and `export_completed`

- **Design (§14):** these two events are for background exports. `report.exported` is for
  synchronous exports.
- **Built:** a small export uses the same worker core (decision 1), so it records
  requested → started → completed → exported.
- **Impact:** one or two extra audit rows per small export. Nothing is lost; the mode is on
  `report.exported`.

### D-5.3 — `report.exported` is written after the export is ready, in a separate step

- **Built:** the application writes it as the requester, right after the worker marks the export
  ready. If that insert fails, the error is logged and the export stays ready and downloadable.
- **Why:** writing it in the same transaction as completion would need the database's complete
  function to change (migration 0036).
- **Impact:** in a rare failure, a ready sync export may lack `report.exported`.
  `report.export_completed` is always there.

### D-5.4 — No `mode` on `report.export_requested`

- **Design (§14):** it lists `mode`.
- **Built:** 0036 writes this event inside `app.request_report_export`, and the mode is not
  known at that moment. Adding it would change 0036.
- **Status:** documented, as decision 2 instructed.

### D-5.5 — The download route was added now, not in 12.9

- **Built:** you chose "Add download now". The page route is in 12.5. The `/api/v1` endpoints
  stay in 12.9.

### D-5.6 — After "Export CSV" the user goes to "My exports"

- **Design (§11):** the response includes the download link.
- **Built:** the button takes the user to "My exports". A notice there says the export is ready,
  and a "Download CSV" link sits next to it.
- **Why:** one place for all exports, and no download link is handed out by a form response.

### D-5.7 — Only staff reports

- **Built:** there is no learner "my report" CSV. The 12.5 brief lists only the five staff
  reports.
- **Impact:** if a learner CSV is wanted, it is a small later addition.

## 12. Known limitations

- **The rate limits are per process** and reset when the server restarts. The database limits
  are the real protection.
- **A PDF job of a CSV report type would fail as `unsupported`** until Stage 12.7 picks the
  builder by format.
- **`hours_summary` / `hours_entries` are two report types for one dashboard tab.** The button
  exports whichever view is shown.
- **The background worker locally runs inside the web process** (Stage 12.6). There is no AWS
  deployment.
- **No API endpoint yet** (Stage 12.9).

## 13. Manual checklist (NOT performed; automated tests only)

1. As a coordinator, open Reports → Learners and click "Export CSV". You should land on
   My exports with the notice "ready". Download the file and open it in Excel: accents are
   correct and `=…` names show as text.
2. Filter Learners by eligibility and export. The status should be "Queued", then "Ready" after
   the worker runs.
3. As an admin, open the coordinator's download URL. You should get 404.
4. Export 21 times in 10 minutes. The 21st should show the rate-limit message.
5. Stop storage (unset the storage settings) and export. You should see "Exports are not
   available right now".

## 14. No AWS or production changes

- Nothing was deployed.
- No AWS resources or production database were changed.
- No packages were installed.
- Only the local test database (`credentialtrack_test`) was used.

## 15. Git status

Everything from Stages 12.1–12.6 and 12.5 is **uncommitted**, as instructed. Nothing was reset,
stashed or discarded.
