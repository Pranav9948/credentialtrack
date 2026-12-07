# Stage 12.7 — PDF Exports: Implementation Report

Date: 2026-12-07. Status: **implemented and tested; NOT committed, pushed or deployed.**
Waiting for approval. Stage 12.8 has not been started.

## 1. Summary

Coordinators, admins and owners can now export the five staff reports as PDF files. That makes
six PDF types, because the training hours report has two views: summary and individual entries.

- **The button.** "Export PDF" sits next to "Export CSV" on the Reports page and uses the filters
  on screen.
- **How PDFs are built.** Every PDF is built in the background by the existing Stage 12.6 worker.
  The user lands on "My exports" and downloads the file there when it is ready.
- **Prerequisite first.** Before building PDFs, **migration 0037** was added with your approval
  (2026-12-07). The database itself now refuses a PDF larger than 10 MiB, and still refuses any
  CSV or ZIP larger than 25 MiB. This closes Stage 12.6 deviation **D12**.
- **No change to the earlier work:**
  - migrations 0000–0036 are unchanged;
  - no new package was added (only `pdf-lib`, already installed);
  - no new permission;
  - no second queue, worker, storage or report calculation.

## 2. Implemented PDF report types

| Report type     | Title in the PDF                                        | Page             | Rows                                  |
| --------------- | ------------------------------------------------------- | ---------------- | ------------------------------------- |
| `completion`    | Organization completion report                          | A4 landscape     | summary section + 1 row per program   |
| `cohorts`       | Cohort report                                           | **A3** landscape | 1 per cohort                          |
| `learners`      | Learner progress report                                 | **A3** landscape | 1 per enrollment                      |
| `hours_summary` | Training hours report - summary by learner and category | A4 landscape     | 1 per learner / enrollment / category |
| `hours_entries` | Training hours report - individual entries              | A4 landscape     | 1 per hours entry                     |
| `certificates`  | Certificate report                                      | A4 landscape     | 1 per certificate                     |

**The data.** Each PDF has the same rows as the dashboard and the CSV. They are read by the same
shared function (`readReportRows`) from the same trusted database functions (migration 0035). It
reads 100 rows at a time inside one read-only snapshot, as the requester.

**The columns** are design §5's, in its order. Headings and values use the dashboard's own
wording, imported from the dashboard's label modules:

- times: "10h 30m";
- percentages: "75%";
- averages: "1.3";
- "Former member" for someone who left;
- statuses such as "Pending review" and "Expiring within 30 days";
- dates: `YYYY-MM-DD` (UTC);
- empty values: blank, or "—" for missing numbers, as on the dashboard.

**Never in a PDF:** internal ids, verification codes, storage keys, hours descriptions, review
notes or revocation reasons. Tests check every PDF for these.

**No learner "My report" PDF.** The approved design lists it as a learner export (§16), but the
brief says not to build it unless the design requires it now, so it is not built.

## 3. Files changed and added

New:

| File                                                                       | What                                                        |
| -------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `drizzle/0037_report_export_format_limits.sql` (+ snapshot, journal entry) | size limit per format (§5)                                  |
| `src/server/exports/pdf-document.ts`                                       | the table document writer (layout, wrapping, limits)        |
| `src/server/exports/pdf-reports.ts`                                        | the six PDF definitions, filter line, building              |
| `tests/pdf-text.ts`                                                        | test helper: reads text and positions back from a saved PDF |
| `tests/training/report-pdf.test.ts`                                        | 31 tests without a database                                 |
| `tests/db/report-pdf.test.ts`                                              | 17 tests on the real database                               |

Changed:

| File                                            | Change                                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `src/server/db/schema.ts`                       | the `report_exports_file` CHECK: size per format (source of 0037's generated part)                                    |
| `src/server/exports/csv-reports.ts`             | the page-by-page read moved into `readReportRows` (shared; CSV output unchanged); `exportFileName(…, "csv" \| "pdf")` |
| `src/server/exports/builders.ts`                | one builder per report type builds the job's format (CSV or PDF)                                                      |
| `src/server/exports/requests.ts`                | `requestReportExport(actor, type, format, query)`; `requestCsvExport` kept                                            |
| `src/server/exports/download.ts`                | serves PDF files (`application/pdf`, `.pdf` name)                                                                     |
| `src/app/org/[slug]/reports/export-actions.ts`  | `exportReportPdfAction` (shares the CSV action's code)                                                                |
| `src/app/org/[slug]/reports/page.tsx`           | "Export PDF" button                                                                                                   |
| `src/app/org/[slug]/_training/export-views.tsx` | the notice names the format ("Learner progress PDF export is being created…")                                         |
| `tests/training/report-csv.test.ts`             | one assertion: the request's SQL parameters now include `"csv"` (§9)                                                  |

## 4. PDF layout and multi-page behaviour

- **Header.**
  - On page 1:
    - "CredentialTrack";
    - the report title;
    - the organization name;
    - "Generated 2026-12-07 14:05 UTC";
    - a filter line, e.g. "Filters: Program: Alpha; Learner: search applied; Eligibility:
      Eligible".
  - On later pages, one line: "CredentialTrack - <organization> - <title> (continued)".
- **The filter line never prints search text.** A learner or certificate-number search shows only
  as "search applied", because the text may contain a name (design §9). Program and cohort filters
  show their names, never ids.
- **Tables:**
  - headings are bold on a grey band, and **repeated at the top of every page** the table
    continues on;
  - every other row is lightly shaded;
  - long values wrap inside their column (up to 12 lines);
  - a row that does not fit **moves whole to the next page**. Rows are never split, clipped or
    shrunk; the font stays at 7.5 pt.
- **Column widths.** Columns get width by weight, but a column is never narrower than:
  - the longest word of its heading, so headings break between words, never inside one;
  - one date (`0000-00-00`) or one certificate number, which stay on one line.

  The cohort report (18 columns) needs more width than A4 for this (measured: 780 pt needed,
  770 pt available), so it uses A3 landscape, like the learner report (21 columns).

- **Footer on every page:** "CredentialTrack - Generated <time>" and "Page X of Y". Footers are
  drawn after the last row, so the page count is always correct.
- **Sections.** The completion report has an "Organization summary" section (each measure with
  its value), then a "Programs" table.
- **Empty reports** keep the table headings and say "No rows match the selected filters." A
  completion report with no programs says "There are no programs to show."
- **Fonts and characters** (inherited limitation). The standard fonts Helvetica and Helvetica-Bold
  are used, as in the certificate PDF. They cover English and most Western European letters
  ("Zoë", "Hôpital Saint-Éloi" print correctly). Other characters are simplified ("Ň" → "N") or
  replaced by "?" (e.g. Cyrillic or Chinese names). Control characters are removed. A Unicode font
  would need an extra package and a font file, which were not approved.
- **Deterministic.** The same rows and generation time always give the same bytes.

## 5. PDF size enforcement

The 10 MiB limit (and the design's 200-page limit) is enforced at **five** points:

1. **At request time.** The report's row count (one database call) is compared with what
   200 pages can hold at most (A4: 31 rows a page → 6,200 rows; A3: 48 a page → 9,600 rows).
   - Over that → refused at once: "This report is too long for a PDF (200 pages at most). Narrow
     the filters or export a CSV instead." Nothing is queued.
   - More than 100,000 rows is refused as for CSV.
   - Learner exports with the slow filters skip this count, as in 12.5; the build catches them.
2. **Before drawing.** The builder repeats the row-capacity check from the first page's count and
   stops with `too_large` before drawing anything.
3. **While drawing:**
   - **Pages.** Adding page 201 stops the build at once with `too_large`.
   - **Bytes.** Every drawing step adds to a running **upper-bound estimate** of the file size,
     based on the uncompressed drawing commands (pdf-lib compresses them, so the real file is
     smaller; a test checks the estimate is never below the real size). When the estimate passes
     10 MiB, the build stops at once with `too_large`. The saved file is checked once more.
4. **In the worker** (Stage 12.6, unchanged). A built file over the format's limit fails as
   `too_large` before anything is recorded or stored.
5. **In the database (0037).** `app.complete_report_export` refuses a PDF over 10,485,760 bytes
   (error 22023) before handing out a storage key, so nothing is recorded. The table CHECK
   `report_exports_file` also refuses it for every role, even with triggers off.

What happens to an oversized PDF:

| Requirement                         | How                                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------------------- |
| stop generating immediately         | the estimate or page counter throws during drawing                                      |
| clean up partial output             | the document exists only in memory; nothing was written, so nothing is left behind      |
| never store an oversized PDF        | no storage key is issued (worker check, then the database refuses); tested: no new file |
| never mark it ready                 | the export becomes `failed` with `too_large`; tested                                    |
| safe, friendly failure              | My exports shows "The file would be too large. Narrow the filters and try again."       |
| no internal errors or paths exposed | only the failure code is stored, logged and audited                                     |

**Migration 0037 in detail.**

- **Generated by drizzle-kit from the schema:** the old size CHECK is dropped and re-added as
  `size_bytes BETWEEN 1 AND CASE WHEN format = 'pdf' THEN 10485760 ELSE 26214400 END`.
- **Hand-written:** `app.complete_report_export` is re-created with CREATE OR REPLACE, as its owner
  `credentialtrack_rls`, using `SET ROLE` as migrations 0030–0036 do. Its body is 0036's plus one
  check. Owner, SECURITY DEFINER, `search_path` and grants are unchanged; a test checks them.
- **First test-database run.** It stopped with "must be owner of function" because the `SET ROLE`
  was missing. The migration ran inside a transaction, so nothing was applied. I added
  `SET ROLE`, checked that the test database was unchanged, and the migration then applied.
- **Data.** No existing data was changed: no PDF exports existed before.

## 6. Worker integration

- **No change to the shared worker interface.**
  - The registry is still keyed by report type.
  - Each report type's builder (`reportBuilder` in `builders.ts`) reads the claimed job's format
    and calls the CSV or PDF builder. Any other format or scope fails as `unsupported`.
  - The CSV path is unchanged; its 12.5 and 12.6 tests pass.
- **The PDF path uses the existing pipeline.** Request (`app.request_report_export`, format
  `pdf`) → queued → schedule → claim → running → build → check → store → complete → ready →
  expire → clean-up. There is no new queue, lease, retry or storage code.
- **What a PDF job inherits from 12.6:**
  - the existing limits: 2 active exports per user and 5 per organization, the 500 MB
    organization storage limit, and identical requests returning the existing export;
  - the existing retry rules: storage or database outages are retried (1 minute, then
    5 minutes); everything else is final;
  - the same safe failure codes.
- **Always in the background.** Design §11 says PDFs are always built in the background, so they
  never use the during-request path.
- **The other workers:**
  - the local in-process worker and `npm run exports:worker` build PDFs (same registry);
  - the Lambda keeps its own empty registry until 12.10, as before.

## 7. Authorization and tenant isolation

- **Who can request.** Owners, admins and coordinators can request PDFs (permission
  `reports:view`, checked by the action, the service and the database). Assessors and learners are
  refused.
- **Nothing from the client is trusted.** The organization and role come from the signed-in
  session, never from the form.
- **A wrong role or organization is refused by the database.** Tested cases:
  - an assessor or learner whom the application believes is a coordinator;
  - a coordinator of another organization who claims to be in this one.

  The request fails and the report functions refuse (42501). No export row is created for them.

- **Who builds the file.** The worker builds it as the requester with their current role. If the
  role was lost before the build → `permission_lost`, and no file is stored.
- **Who can download.** Only the requester can download (0036, R2). Tested refusals: the owner,
  the admin, another coordinator, an assessor, a learner, another organization, and another
  organization's user claiming this one. Each refusal is audited as
  `report.export_download_denied`.
- **Storage keys** never appear in a response, the UI, a log or an audit. The download is a
  5-minute signed link with an `.pdf` file name.

## 8. Audit behaviour

| Event                           | PDF                                                                                                 | Details (no report data)                  |
| ------------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `report.export_requested`       | yes                                                                                                 | report, format `pdf`, scope, safe filters |
| `report.export_started`         | yes (worker claim)                                                                                  | attempt                                   |
| `report.export_completed`       | yes                                                                                                 | report, format, rows, bytes               |
| `report.export_failed`          | on a final failure                                                                                  | code, attempt                             |
| `report.exported`               | **no**: written only for small CSVs built during the request (design §14: "synchronous file ready") | —                                         |
| `report.export_downloaded`      | each download link                                                                                  | report, format                            |
| `report.export_download_denied` | each refused download                                                                               | reason code                               |

- **Event names.** The brief listed `report.downloaded` / `report.download_denied`. Your
  decision (2026-12-07): **keep the existing names** `report.export_downloaded` /
  `report.export_download_denied` (design §14 and 0036). No database change.
- **Privacy, tested.** Audits never contain names, emails, rows, file contents, storage keys,
  verification codes, search text or error messages.

## 9. Test results

**New tests, all passing:**

| File                                | Tests | Covers    |
| ----------------------------------- | ----: | --------- |
| `tests/training/report-pdf.test.ts` |    31 | see below |
| `tests/db/report-pdf.test.ts`       |    17 | see below |

`tests/training/report-pdf.test.ts` covers:

- **Layout.**
  - Header, headings and footer on one page.
  - Multi-page: every row exactly once and in order; headings on every page; "Page X of Y"; a
    continuation header; rows above the footer.
  - Long text wraps and reads back complete.
  - A tall row moves whole to the next page.
  - Characters: kept, simplified or "?".
  - An empty table, and deterministic bytes.
- **No overflow,** checked by measuring every drawn string with the real font metrics.
- **Limits:**
  - 10 MiB and 200 pages;
  - the worker refuses 10 MiB + 1 for PDF but not for CSV;
  - the page limit, with exactly the limit allowed;
  - the estimate is at least the real size;
  - the **size boundary**: exactly the needed bytes succeeds, one byte less stops;
  - a small limit stops part-way;
  - the row capacity.
- **Columns:**
  - every report's headings fit with no word cut, and dates and numbers stay on one line;
  - the columns match the CSV / design §5;
  - no id-like headings;
  - display text for hours, percentages, averages, labels, dates and empty values;
  - the filter line never shows search text.
- **Building:**
  - 250 rows over 3 database pages, A3, every row;
  - the completion sections;
  - empty reports;
  - the filter line uses names;
  - too long to fit → refused before drawing; more than 100,000 rows refused;
  - the byte limit stops part-way;
  - `permission_lost`;
  - timeout.
- **Builders:**
  - six types registered;
  - a pdf job builds a PDF and a csv job a CSV;
  - zip and `own` scope are `unsupported`;
  - an invalid role gives `permission_lost`.
- **Requests:**
  - always background, and `pdf` is sent to the database;
  - too long → refused, nothing queued;
  - assessors and learners refused; unknown format or report refused;
  - storage off → 503.

`tests/db/report-pdf.test.ts` runs against the real database. It covers:

- **0037:**
  - a PDF of 10 MiB + 1 is refused by the function (nothing recorded, no key), and exactly
    10 MiB is accepted;
  - a CSV of 10 MiB + 1 is accepted and 25 MiB + 1 is refused;
  - the table CHECK refuses an oversized PDF even with triggers off;
  - the function keeps its owner, SECURITY DEFINER, search_path and grants.
- **Contents:**
  - a learner PDF of 123 rows over 3+ pages, with the same names in the same order as the
    dashboard's pages;
  - every heading word on every page, and "Page X of Y";
  - "10h 30m" for 630 minutes, the certificate number, "Eligible";
  - Cyrillic shown as "?";
  - all six reports: title, organization, headings and values;
  - an empty filtered report;
  - a filtered report: the dashboard's rows, and the search text not printed;
  - no ids, codes or private text anywhere.
- **Worker:**
  - request → queued and scheduled → worker → ready, with the stored file equal to the recorded
    size;
  - audits are requested / started / completed, with no data;
  - a 10 MiB + 1 builder result → failed `too_large`, no file stored, never ready;
  - the real builder stopping at the page limit → `too_large`, no file;
  - storage down → retried (queued, attempt 1, next attempt set), no key;
  - CSV unchanged (sync, `report.exported`).
- **Permissions:**
  - owner, admin and coordinator each request and download their own PDF (`application/pdf`,
    `.pdf` name, the key never in the link);
  - every other user and organization is refused, and the denials are audited;
  - assessors and learners are refused, and lied-about roles and organizations are refused by the
    database, with no rows created;
  - a role lost before the build → `permission_lost`;
  - the 2-per-user active limit applies to PDFs.

**Changed existing test (one assertion, not weakened).** In `tests/training/report-csv.test.ts`
the request's SQL used to contain the text `'csv'`; it now sends the format as a parameter. The
test now expects `"csv"` in the parameter list, which also checks the format explicitly.

**Focused runs** (all export and report suites: 12.2–12.7 report tests, export jobs, worker, CLI,
Lambda, schema integrity): **16 files, 420 tests, all passed**.

**Full suite (2026-12-07):**

| Run                         | Result                                                                                                                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| parallel 1, 2, 3            | **140 files, 2,666 tests, all passed** (each run)                                                                                                                                                 |
| sequential (first attempt)  | 2,665 passed, **1 failed**: `tests/db/hours-rls.test.ts` "8a learner withdraws first, then staff approve" - **timed out after 5 s** (that file took 126 s in this run instead of the usual ~11 s) |
| that file alone, 3 times    | 55 / 55 passed each time (~11 s)                                                                                                                                                                  |
| sequential (second attempt) | **140 files, 2,666 tests, all passed**                                                                                                                                                            |

The one failure is in an hours test unrelated to exports. It did not happen again and looks like
the Windows resource slowness seen before. As decided on 2026-12-07 (decision 4), I did not change
that test. After the runs, the test database had no leftover export, `t127-` user or `t127-`
organization rows.

## 10. Build and quality gates

| Check                         | Result                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `npx prettier --check .`      | passed                                                                                        |
| `npm run typecheck`           | passed (exit 0)                                                                               |
| `npm run lint`                | passed: 0 errors; the 2 old warnings in `progress.ts` only                                    |
| `npx drizzle-kit generate`    | "No schema changes, nothing to migrate" (0037 matches the schema)                             |
| `npx drizzle-kit check`       | "Everything's fine"                                                                           |
| `npm run db:check:migrations` | "existing migrations are unchanged … checks passed" (history, drift, append-only)             |
| `npm run build`               | passed: normal build, 15 workers, no workaround; `next.config.ts` unchanged (sha256 verified) |

## 11. Known limitations

- **Characters.** Western European characters only (the standard fonts). Other scripts print as
  "?" (see §4).
- **No visual check yet.** I could not render a page as an image: no PDF renderer is installed,
  and installing one was not allowed. The layout is checked by tests instead, which measure that
  every string is inside the margins, headings repeat, rows stay above the footer and words are
  not cut. Please open a sample PDF yourself (§12).
- **Long reports.** A PDF holds at most 200 pages (about 6,000–9,600 one-line rows). Longer
  reports are refused with a message suggesting CSV.
- **Dates without times.** Time columns (submitted / reviewed / revoked) show the date only, as
  the dashboard does. The CSV keeps the full UTC time.
- **Running locally.** The background worker runs inside the web server (Stage 12.6). After
  clicking "Export PDF", refresh My exports to see it become ready.
- **Rate limits** are per process; the database limits are the real protection (as in 12.5).
- **Lambda.** No PDF builders until 12.10, which is not deployed.

## 12. Manual browser checks (NOT performed; automated tests only)

0. First apply migration 0037 to your development database (`npm run db:migrate`). I applied
   it only to the test database.
1. As a coordinator, open Reports → Learner progress and click "Export PDF". The button shows
   "Working…", then My exports shows "Learner progress PDF export is being created…". Refresh;
   it should change to Ready with "Download PDF".
2. Open the PDF. Check the header, the filter line, the headings repeated on page 2, and
   "Page X of Y". Print preview should show A3 landscape (A4 for hours and certificates).
3. Export each tab once (Completion, Cohorts, Learners, Hours summary, Hours entries,
   Certificates).
4. As an admin, open the coordinator's download link. You should get 404.
5. Try a very large report as a PDF. You should get the "too long for a PDF" message.
6. Check that "Export CSV" still downloads straight away for a small report.

## 13. Deviations from `docs/stage-12-design.md`

### D-7.1 — Page size per report (A3 for two reports)

- **Design:** no page size given.
- **Built:** A4 landscape, but A3 landscape for the learner (21 columns) and cohort (18 columns)
  reports. Their headings and dates do not fit A4 without cutting words or shrinking text.

### D-7.2 — Completion layout

- **Design (§5A):** "summary row (and one row per program)".
- **Built:** the PDF shows the summary as an "Organization summary" section and the programs as
  a table.
  - The organization name is in the header.
  - `generated_at` is shown as "Data as of" in the summary.
- **Same data**, presented for reading.

### D-7.3 — Times shown as dates

- `submitted_at`, `reviewed_at` and `revoked_at` show `YYYY-MM-DD`, as on the dashboard.
- The CSV has the full ISO time.

### D-7.4 — Request-time refusal for "too long for a PDF"

- **Design (§10):** PDF ≤ 200 pages.
- **Built:** the row count is checked against what 200 pages can hold at most, so the user is
  told immediately instead of waiting for a background failure.
- This is a new user message, derived from the approved limit.

### D-7.5 — PDF builder imports the dashboard's label and format modules

- **Built:** labels and formats come from `src/app/org/[slug]/_training/*`, which are pure
  modules, so the PDF and the dashboard say exactly the same thing.
- **Note:** this is the first server module importing from `src/app`. The alternative is to move
  those labels to `src/lib`. That is a refactor I did not do without asking.

### D-7.6 — Migration 0037 replaces `complete_report_export`

- **Built:** CREATE OR REPLACE, body copied from 0036 plus the PDF size check.
- **Approved** ("Add 0037 first"). Recorded here because it re-creates a 0036 function rather
  than editing 0036.

### D-7.7 — Reads in pages of 100

- **Design:** pages of 1,000.
- **Built:** pages of 100, the same as the 12.5 decision ("100 rows, no migration").

## 14. Outstanding decisions

1. **Approve deviations D-7.1 to D-7.7**, especially D-7.5 (keep the import from `src/app`, or
   move the labels to `src/lib`).
2. **Stage 12.6 items still waiting for approval:** D1 `max_attempts`, D2 four extra failure
   codes, D6 `stale` after 3 abandoned attempts, D8 the `enrollments` unique constraint, D9 the
   `files` storage area.
   - D12 is **resolved** by 0037.
   - D10 and D13 were addressed in 12.5 (request rate limit, storage-off 503, checks while
     building).
3. **Stage 12.5 deviations D-5.1 to D-5.7** are still waiting for your approval.

## 14a. No AWS or production changes; git status

- Nothing was deployed.
- No AWS resources, Cognito settings or production databases were changed.
- Only the local test database (`credentialtrack_test`) received migration 0037.
- No packages were installed.
- Everything from Stages 12.1–12.7 is **uncommitted**. Nothing was reset, stashed or discarded.
