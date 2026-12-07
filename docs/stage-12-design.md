# Stage 12 — Reports and Evidence Packs: design and decisions (Stage 12.1)

Status: **DRAFT for review.** Nothing in this document is implemented. Baseline: `main` at
`51968b5` (Stage 11 committed, pushed, CI green). Next migration number: **0035**.

Labels used below:

- **APPROVED** — decided by the user (in the Stage 12 request or earlier stages).
- **RECOMMENDATION** — proposed here; needs approval (collected in §25).
- **ASSUMPTION** — believed true from the code; to be confirmed during implementation.
- **FACT** — verified in the repository during Stage 12.1 (file references given).

---

## 1. Executive summary

Stage 12 adds five staff reports (organization completion, cohorts, learner progress, training
hours, certificates), a learner's own report, CSV and PDF exports, and per-enrollment evidence
packs (ZIP), with secure, short-lived, audited downloads.

The design keeps every existing rule: PostgreSQL decides who sees what (forced RLS + trusted
`SECURITY DEFINER` functions), filtering/sorting/paging happen in PostgreSQL, numbers reuse the
existing eligibility, ledger and certificate-state logic, and files go through the existing
storage abstraction (`local` now, `s3` after Stage 9.8).

Key recommendations:

1. Reuse the **existing** `reports:view` permission (already in the role matrix for owner, admin,
   coordinator, but unused) and `records:view-own` for learners. No new permission.
2. One export pipeline for everything: a `report_exports` row per export; small CSVs are built
   during the request ("synchronous"), larger CSVs, PDFs and evidence packs in the background.
   Downloads always use the same short-lived signed link and the same database check.
3. ZIP: **`fflate` 0.8.3** (MIT, no dependencies, patched for its only advisory) — requires
   approval.
4. Retention: exported files are kept **7 days from completion**, then deleted; the export row and
   audit events remain.
5. No new AWS service is required for the local implementation. S3, the Lambda worker and
   scheduled clean-up depend on the deferred Stage 9.8 work. API Gateway is **not** part of
   Stage 12.

## 2. Scope and objectives

**In scope (APPROVED feature list):** organization completion reports, cohort reports, learner
progress reports, training hour reports, certificate reports, CSV exports, PDF exports, evidence
pack generation, a reporting dashboard and secure report downloads.

**Objectives:**

- Numbers in reports equal the numbers on the existing screens (no second calculation that can
  drift).
- No report reaches across organizations, and no learner sees another learner.
- Exports contain only what the reader needs (data minimisation, §9).
- Every export and download is audited without copying report contents into the audit log.
- Works fully on a developer machine with local storage; AWS pieces are added later without
  changing the database or service design.

**Out of scope:** scheduled/emailed reports, report builder (custom columns), cross-organization
or platform-wide reports, charts beyond simple counts, API Gateway, external integrations,
notifications, Excel (`.xlsx`) export.

## 3. Existing architecture and constraints (FACTS)

| Area                | What exists (and is reused)                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Roles / permissions | `src/server/authz/permissions.ts`: roles owner, admin, coordinator, assessor, learner. `reports:view` is **already defined** for owner/admin/coordinator (in `MANAGE_TRAINING`), used nowhere yet. Learners: `org:view`, `hours:submit-own`, `records:view-own`.                                                                                                                  |
| Page/API parity     | `src/server/training/ui-permissions.ts` maps each page/action to one permission; `apiRoute()` (`src/server/api/handler.ts`) declares the same permission per method.                                                                                                                                                                                                              |
| Database security   | Roles `credentialtrack_app` (runtime, RLS forced), `credentialtrack_owner` (migrations), `credentialtrack_rls` (owns definer functions, `search_path = pg_catalog`). Helpers `app.has_org_role`, `app.learner_can_view_hours`, `app.current_org_id`, `app.current_user_id`.                                                                                                       |
| Enrollments         | `enrollments.status` ∈ `active`, `completed`, `withdrawn`; `created_at` = enrollment date; `completed_at`, `withdrawn_at`, `withdrawal_reason` ∈ `staff`, `membership_removed`, `cohort_cancelled`.                                                                                                                                                                               |
| Hours               | `hour_entries.status` ∈ `submitted`, `approved`, `rejected`, `withdrawn`, `revoked`; `category` ∈ `classroom`, `practical`, `online`, `supervised_placement`, `other`; `activity_date` (date), `created_at` (submitted), `reviewed_at` (approved/rejected), `revoked_at`. Only `approved` counts (eligibility, ledger `buildLedger` in `src/server/training/ledger.ts`).          |
| Eligibility         | `app.evaluate_eligibility(org, enrollment)` (0029): one row per active requirement, `eligible`, `reason` ∈ `eligible`, `requirements_not_met`, `withdrawn`, `no_requirements`; staff (owner…assessor) or the learner (`learner_can_view_hours`). **One enrollment per call.**                                                                                                     |
| Progress %          | Calculated in TypeScript (`progress-calc.ts`, pure functions, `floor(100·Σscores/items)`, capped at 99 until complete). Not available in SQL.                                                                                                                                                                                                                                     |
| Assessments         | `assessments` (title, pass_mark, max_attempts, status); `assessment_attempts` (attempt_number, score_percent and passed are generated columns, status `recorded`/`voided`, `note` and `void_reason` are **staff-only**). Learner view `app.my_assessment_attempts` has no notes.                                                                                                  |
| Certificates        | `app.certificate_state` (`valid`/`expired`/`revoked`), `app.certificate_days_remaining`, `app.certificate_expiry_window` (30/60/90), `app.certificate_register` (0034, managers only, filters, sort, offset paging ≤ 100/page), `app.my_certificates`. Verification code column unreadable by the app role. Revocation reason staff-only.                                         |
| Audit               | `audit_events` (organization_id, actor_user_id, action, target_type, target_id, details jsonb ≤ 8 KB); action must match `^[a-z]+(\.[a-z_]+)+$` (**first segment has no underscore**). Written by trusted functions in the same transaction.                                                                                                                                      |
| Storage             | `FileStorage` (`src/server/storage/file-storage.ts`): `put(area, key, bytes, {contentType})`, `head`, `delete`, `createDownloadLink({key, fileName, contentType, disposition})` (5-minute links). Keys `<org uuid>/<uuid v4>` generated by PostgreSQL, never shown to browsers. Areas `incoming`, `files`. `put` does not restrict content type (only upload authorization does). |
| PDF                 | `pdf-lib` 1.17.1, Helvetica (Western European characters only), `certificate-pdf.ts` (`toFontText`, `wrapText`), certificate PDF ≤ 1 MiB, created on first download and stored (`certificate_documents`).                                                                                                                                                                         |
| Rate limits         | `src/server/rate-limit.ts`: in-memory sliding window per process.                                                                                                                                                                                                                                                                                                                 |
| Background work     | Next.js `after()` already used (`src/server/realtime/publisher.ts`). Lambda pattern: `src/lambda/certificate-expiry.ts` (store interface, idempotent batches, counts-only logging), not deployed.                                                                                                                                                                                 |
| API conventions     | `{ data, meta }`; register paging meta `{ page, pageSize, total, hasNext, hasPrevious }`; dates `YYYY-MM-DD` UTC inclusive; strict Zod (unknown params → 400); 503 when the database is down. File downloads: page route redirects to a short-lived link; API returns `{ url, expiresAt }`.                                                                                       |
| Learner routes      | `/org/[slug]/my-training`, `my-progress`, `my-hours`, `my-certificates`; API `/api/v1/orgs/{slug}/my/...`.                                                                                                                                                                                                                                                                        |
| Indexes (relevant)  | `hour_entries`: only `(organization_id, enrollment_id, learner_user_id)`. `enrollments`: `(organization_id, cohort_id)`, `(user_id, organization_id)`. `certificates`: enrollment, program, `(organization_id, status, expires_at)`, `(organization_id, issued_at DESC, id)`.                                                                                                     |
| Time                | No organization time zone; everything is UTC.                                                                                                                                                                                                                                                                                                                                     |

**Constraints (APPROVED):** keep Next.js App Router, TypeScript, PostgreSQL as the only
authoritative database, Drizzle, forward-only migrations, forced RLS, trusted functions, Cognito,
the tenant model and the storage/certificate architecture. Convex stays limited to live progress.

## 4. Five report definitions

Common rules for every staff report:

- **Unit of a "learner":** a user with at least one enrollment in the organization. An
  "enrollment" is one learner in one cohort. A learner can have several enrollments.
- **Eligibility:** always from `app.evaluate_eligibility` (no second implementation, §15).
- **Approved hours:** `status = 'approved'` only. Revoked, rejected, withdrawn and submitted
  never count as approved.
- **Certificate state:** always `app.certificate_state` / `certificate_days_remaining`.
- **Training progress (RECOMMENDATION R6):** reports show **requirements met / total** (from
  `evaluate_eligibility`) and **approved vs required minimum hours**, not the TypeScript
  progress percentage — because filtering and sorting happen in PostgreSQL, and copying the
  percentage formula into SQL would create a second calculation that can drift. The dashboard may
  additionally show the existing percentage per row by calling the existing TypeScript
  calculator on the current page only (display, not filter/sort).

### A. Organization completion report

Purpose: one summary of the whole organization (or one program/cohort), plus one row per program.

Definitions:

| Measure                 | Rule                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| Total learners          | distinct `enrollments.user_id` in scope                                                           |
| Total enrollments       | count of enrollments in scope                                                                     |
| Completed enrollments   | `status = 'completed'`                                                                            |
| In-progress enrollments | `status = 'active'`                                                                               |
| Withdrawn enrollments   | `status = 'withdrawn'`                                                                            |
| Eligible enrollments    | `evaluate_eligibility(...).eligible = true` (withdrawn are never eligible)                        |
| Eligible learners       | distinct learners with at least one eligible enrollment                                           |
| Certificate holders     | distinct learners with at least one certificate whose state is `valid` (not expired, not revoked) |
| Completion %            | `floor(100 × completed / (total − withdrawn))`; `null` when the denominator is 0 (shown as "—")   |

**ASSUMPTION / RECOMMENDATION R7:** "completion" means the enrollment status `completed` (set by
staff), as in the existing enrollment workflow — not "eligible" and not "certified". Eligibility
and certificates are reported as separate measures.

### B. Cohort report

One row per cohort: details, counts by enrollment status, eligibility, assessment progress and
certificates.

### C. Learner progress report

One row per **enrollment** (a learner in two cohorts has two rows). Identity limited to name and
email (§9).

### D. Training hours report

Two views over the same data (RECOMMENDATION R8):

- **Summary** — one row per enrollment × category with minutes by status (approved, pending,
  rejected, withdrawn, revoked).
- **Entries** — one row per hour entry (status, dates, minutes, category). No description, notes
  or reasons in the staff report (§9).

### E. Certificate report

One row per certificate, the same rows as the existing register (`app.certificate_register`
rules), with learner email added for staff exports.

## 5. Exact report columns

Notation: **Type** is the API/CSV type (`text`, `int`, `date` = `YYYY-MM-DD` UTC,
`datetime` = ISO 8601 UTC, `bool`, `enum`). **F** = filterable, **X** = exportable (CSV/PDF).
**Roles:** M = owner, admin, coordinator (`reports:view`); L = the learner (own report, §8).
Internal ids are used only for links in the dashboard and are **never** exported.

### 5A. Organization completion — summary row (and one row per program)

| Column                  | Type     | Source                                   | Rule                               | F       | X   | Roles |
| ----------------------- | -------- | ---------------------------------------- | ---------------------------------- | ------- | --- | ----- |
| `organization_name`     | text     | `organizations.name`                     | —                                  | —       | ✓   | M     |
| `program_name`          | text     | `programs.name`                          | per-program rows only              | program | ✓   | M     |
| `program_status`        | enum     | `programs.status`                        | active / archived                  | —       | ✓   | M     |
| `total_learners`        | int      | `enrollments`                            | §4A                                | —       | ✓   | M     |
| `total_enrollments`     | int      | `enrollments`                            | §4A                                | —       | ✓   | M     |
| `active_enrollments`    | int      | `enrollments.status`                     | `active`                           | —       | ✓   | M     |
| `completed_enrollments` | int      | `enrollments.status`                     | `completed`                        | —       | ✓   | M     |
| `withdrawn_enrollments` | int      | `enrollments.status`                     | `withdrawn`                        | —       | ✓   | M     |
| `eligible_enrollments`  | int      | `app.evaluate_eligibility`               | `eligible = true`                  | —       | ✓   | M     |
| `eligible_learners`     | int      | `app.evaluate_eligibility`               | distinct learners                  | —       | ✓   | M     |
| `certificate_holders`   | int      | `certificates` + `app.certificate_state` | distinct learners with a valid one | —       | ✓   | M     |
| `certificates_valid`    | int      | `app.certificate_state`                  | state `valid`                      | —       | ✓   | M     |
| `certificates_expired`  | int      | `app.certificate_state`                  | state `expired`                    | —       | ✓   | M     |
| `certificates_revoked`  | int      | `certificates.status`                    | `revoked`                          | —       | ✓   | M     |
| `completion_percent`    | int/null | computed                                 | §4A                                | —       | ✓   | M     |
| `generated_at`          | datetime | database `now()`                         | snapshot time                      | —       | ✓   | M     |

### 5B. Cohort report — one row per cohort

| Column                   | Type         | Source                    | Rule                                                                          | F             | X   | Roles |
| ------------------------ | ------------ | ------------------------- | ----------------------------------------------------------------------------- | ------------- | --- | ----- |
| `cohort_name`            | text         | `cohorts.name`            | —                                                                             | cohort        | ✓   | M     |
| `cohort_status`          | enum         | `cohorts.status`          | planned / active / completed / cancelled                                      | cohort status | ✓   | M     |
| `start_date`, `end_date` | date         | `cohorts`                 | —                                                                             | —             | ✓   | M     |
| `program_name`           | text         | `programs.name`           | —                                                                             | program       | ✓   | M     |
| `total_learners`         | int          | `enrollments`             | distinct learners                                                             | —             | ✓   | M     |
| `active_learners`        | int          | `enrollments.status`      | enrollments `active`                                                          | —             | ✓   | M     |
| `completed_learners`     | int          | `enrollments.status`      | `completed`                                                                   | —             | ✓   | M     |
| `withdrawn_learners`     | int          | `enrollments.status`      | `withdrawn`                                                                   | —             | ✓   | M     |
| `requirements_total`     | int          | `credential_requirements` | active requirements of the program                                            | —             | ✓   | M     |
| `avg_requirements_met`   | numeric(4,1) | `evaluate_eligibility`    | mean of met requirements over non-withdrawn enrollments                       | —             | ✓   | M     |
| `approved_minutes_total` | int          | `hour_entries`            | approved only                                                                 | —             | ✓   | M     |
| `assessments_required`   | int          | `credential_requirements` | active `pass_assessment` requirements                                         | —             | ✓   | M     |
| `assessment_passes`      | int          | `assessment_attempts`     | non-withdrawn enrollments × required assessments passed (recorded and passed) | —             | ✓   | M     |
| `eligible_learners`      | int          | `evaluate_eligibility`    | §4A                                                                           | —             | ✓   | M     |
| `certificates_valid`     | int          | `certificate_state`       | —                                                                             | —             | ✓   | M     |
| `certificates_expired`   | int          | `certificate_state`       | —                                                                             | —             | ✓   | M     |
| `certificates_revoked`   | int          | `certificates.status`     | —                                                                             | —             | ✓   | M     |

### 5C. Learner progress — one row per enrollment

| Column                   | Type     | Source                                  | Rule                                                           | F                  | X   | Roles |
| ------------------------ | -------- | --------------------------------------- | -------------------------------------------------------------- | ------------------ | --- | ----- |
| `learner_name`           | text     | `users.name`                            | —                                                              | learner (contains) | ✓   | M, L  |
| `learner_email`          | text     | `users.email`                           | staff only                                                     | learner (contains) | ✓   | M     |
| `program_name`           | text     | `programs.name`                         | —                                                              | program            | ✓   | M, L  |
| `cohort_name`            | text     | `cohorts.name`                          | —                                                              | cohort             | ✓   | M, L  |
| `enrollment_status`      | enum     | `enrollments.status`                    | active / completed / withdrawn                                 | enrollment status  | ✓   | M, L  |
| `enrolled_on`            | date     | `enrollments.created_at`                | UTC date                                                       | —                  | ✓   | M, L  |
| `completed_on`           | date     | `enrollments.completed_at`              | when completed                                                 | —                  | ✓   | M, L  |
| `withdrawn_on`           | date     | `enrollments.withdrawn_at`              | when withdrawn                                                 | —                  | ✓   | M, L  |
| `withdrawal_reason`      | enum     | `enrollments.withdrawal_reason`         | staff / membership_removed / cohort_cancelled (never the note) | —                  | ✓   | M     |
| `required_minutes`       | int/null | `credential_requirements` (`min_hours`) | null when no minimum-hours requirement                         | —                  | ✓   | M, L  |
| `approved_minutes`       | int      | `hour_entries`                          | approved only                                                  | —                  | ✓   | M, L  |
| `pending_minutes`        | int      | `hour_entries`                          | `submitted` only                                               | —                  | ✓   | M, L  |
| `requirements_met`       | int      | `evaluate_eligibility`                  | count met                                                      | —                  | ✓   | M, L  |
| `requirements_total`     | int      | `evaluate_eligibility`                  | count of active requirements                                   | —                  | ✓   | M, L  |
| `assessments_passed`     | int      | `assessment_attempts`                   | required assessments with a recorded passing attempt           | —                  | ✓   | M, L  |
| `assessments_required`   | int      | `credential_requirements`               | active `pass_assessment` requirements                          | —                  | ✓   | M, L  |
| `assessment_status`      | enum     | derived                                 | `none_required` / `passed_all` / `in_progress`                 | assessment status  | ✓   | M, L  |
| `eligibility_status`     | enum     | `evaluate_eligibility.reason`           | eligible / requirements_not_met / withdrawn / no_requirements  | eligibility status | ✓   | M, L  |
| `certificate_number`     | text     | `certificates`                          | latest certificate of the enrollment, if any                   | —                  | ✓   | M, L  |
| `certificate_status`     | enum     | `certificate_state`                     | none / valid / expired / revoked                               | certificate status | ✓   | M, L  |
| `certificate_expires_on` | date     | `certificates.expires_at`               | —                                                              | —                  | ✓   | M, L  |

### 5D. Training hours

**Summary view — one row per enrollment × category** (categories without entries are omitted;
the PDF/dashboard may show zero rows for all five like the ledger):

| Column              | Type | Source                  | Rule                                                                       | F        | X   | Roles |
| ------------------- | ---- | ----------------------- | -------------------------------------------------------------------------- | -------- | --- | ----- |
| `learner_name`      | text | `users.name`            | —                                                                          | learner  | ✓   | M, L  |
| `learner_email`     | text | `users.email`           | staff only                                                                 | learner  | ✓   | M     |
| `program_name`      | text | `programs.name`         | —                                                                          | program  | ✓   | M, L  |
| `cohort_name`       | text | `cohorts.name`          | —                                                                          | cohort   | ✓   | M, L  |
| `category`          | enum | `hour_entries.category` | five categories                                                            | category | ✓   | M, L  |
| `submitted_minutes` | int  | `hour_entries`          | all entries except `withdrawn` (submitted + approved + rejected + revoked) | —        | ✓   | M, L  |
| `approved_minutes`  | int  | `hour_entries`          | `approved`                                                                 | —        | ✓   | M, L  |
| `pending_minutes`   | int  | `hour_entries`          | `submitted`                                                                | —        | ✓   | M, L  |
| `rejected_minutes`  | int  | `hour_entries`          | `rejected`                                                                 | —        | ✓   | M, L  |
| `revoked_minutes`   | int  | `hour_entries`          | `revoked` (never approved)                                                 | —        | ✓   | M, L  |

**Entries view — one row per hour entry:**

| Column          | Type     | Source                       | Rule                                          | F                     | X   | Roles |
| --------------- | -------- | ---------------------------- | --------------------------------------------- | --------------------- | --- | ----- |
| `learner_name`  | text     | `users.name`                 | —                                             | learner               | ✓   | M, L  |
| `learner_email` | text     | `users.email`                | staff only                                    | learner               | ✓   | M     |
| `program_name`  | text     | `programs.name`              | —                                             | program               | ✓   | M, L  |
| `cohort_name`   | text     | `cohorts.name`               | —                                             | cohort                | ✓   | M, L  |
| `activity_date` | date     | `hour_entries.activity_date` | —                                             | —                     | ✓   | M, L  |
| `category`      | enum     | `hour_entries.category`      | —                                             | category              | ✓   | M, L  |
| `minutes`       | int      | `hour_entries.minutes`       | —                                             | —                     | ✓   | M, L  |
| `status`        | enum     | `hour_entries.status`        | submitted/approved/rejected/withdrawn/revoked | approval status       | ✓   | M, L  |
| `submitted_at`  | datetime | `hour_entries.created_at`    | —                                             | submission date range | ✓   | M, L  |
| `reviewed_at`   | datetime | `hour_entries.reviewed_at`   | approval or rejection time                    | approval date range   | ✓   | M, L  |
| `reviewer_name` | text     | `users.name` (reviewed_by)   | "(former member)" if removed                  | —                     | ✓   | M     |
| `revoked_at`    | datetime | `hour_entries.revoked_at`    | —                                             | —                     | ✓   | M, L  |

### 5E. Certificates — one row per certificate

| Column               | Type     | Source                            | Rule                                          | F                  | X   | Roles |
| -------------------- | -------- | --------------------------------- | --------------------------------------------- | ------------------ | --- | ----- |
| `certificate_number` | text     | `certificates.certificate_number` | public identifier                             | number (contains)  | ✓   | M, L  |
| `learner_name`       | text     | `users.name`                      | —                                             | learner (contains) | ✓   | M, L  |
| `learner_email`      | text     | `users.email`                     | staff only                                    | learner (contains) | ✓   | M     |
| `program_name`       | text     | `programs.name`                   | —                                             | program            | ✓   | M, L  |
| `certificate_title`  | text     | `certificates.title`              | —                                             | —                  | ✓   | M, L  |
| `issued_on`          | date     | `certificates.issued_at`          | —                                             | issue date range   | ✓   | M, L  |
| `expires_on`         | date     | `certificates.expires_at`         | empty = no expiry                             | expiry date range  | ✓   | M, L  |
| `days_remaining`     | int/null | `app.certificate_days_remaining`  | null for revoked / no expiry                  | —                  | ✓   | M, L  |
| `status`             | enum     | `app.certificate_state` + window  | valid / expiring_30/60/90 / expired / revoked | certificate status | ✓   | M, L  |
| `revoked_on`         | date     | `certificates.revoked_at`         | revoked only                                  | —                  | ✓   | M, L  |

**Never** in any report: verification code, storage key, internal ids, revocation reason,
requirements snapshot JSON.

## 6. Report filters

| Filter                        | A completion | B cohort | C learner | D hours | E certificates | Validation                                                                                                                             |
| ----------------------------- | :----------: | :------: | :-------: | :-----: | :------------: | -------------------------------------------------------------------------------------------------------------------------------------- |
| Program                       |      ✓       |    ✓     |     ✓     |    ✓    |       ✓        | uuid; must belong to the organization (else empty result, never an error that confirms existence)                                      |
| Cohort                        |      ✓       |    ✓     |     ✓     |    ✓    |       —        | uuid; same rule                                                                                                                        |
| Learner (name/email contains) |      —       |    —     |     ✓     |    ✓    |       ✓        | 1–100 characters, trimmed; `LIKE` wildcards escaped (as in 0034)                                                                       |
| Enrollment status             |      —       |    —     |     ✓     |    —    |       —        | `all` (default) / active / completed / withdrawn                                                                                       |
| Cohort status                 |      —       |    ✓     |     —     |    —    |       —        | `all` / planned / active / completed / cancelled                                                                                       |
| Training category             |      —       |    —     |     —     |    ✓    |       —        | one of the five, or `all`                                                                                                              |
| Approval status (hours)       |      —       |    —     |     —     |    ✓    |       —        | `all` / submitted / approved / rejected / withdrawn / revoked                                                                          |
| Assessment status             |      —       |    —     |     ✓     |    —    |       —        | `all` / none_required / passed_all / in_progress                                                                                       |
| Eligibility status            |      —       |    —     |     ✓     |    —    |       —        | `all` / eligible / requirements_not_met / withdrawn / no_requirements                                                                  |
| Certificate status            |      —       |    —     |     ✓     |    —    |       ✓        | as the register: all / valid / expiring_30 / expiring_60 / expiring_90 / expired / revoked / no_expiry (C: none/valid/expired/revoked) |
| Issue date range              |      —       |    —     |     —     |    —    |       ✓        | `YYYY-MM-DD`, inclusive UTC days                                                                                                       |
| Expiry date range             |      —       |    —     |     —     |    —    |       ✓        | same                                                                                                                                   |
| Submission date range         |      —       |    —     |     —     |    ✓    |       —        | on `created_at`, same                                                                                                                  |
| Approval date range           |      —       |    —     |     —     |    ✓    |       —        | on `reviewed_at` of approved entries, same                                                                                             |
| Number contains               |      —       |    —     |     —     |    —    |       ✓        | 1–40 characters                                                                                                                        |

**Rules (same as the Stage 11.10 register):**

- **Dates:** `YYYY-MM-DD` only; "from" means `>= day 00:00 UTC`, "to" means `< next day
00:00 UTC` (inclusive whole days). A range wider than 10 years or a "from" after "to" is a
  validation error in the API and a friendly warning on the page (the other filters still apply).
- **Defaults:** all statuses, no dates, sort per report (below), page 1, page size 25.
- **Sorting** (whitelist, stable id tie-breaker): A program name; B start date desc / name /
  program; C learner name / program / enrollment date / eligibility; D activity date desc /
  submitted desc / learner; E issued desc (as register) / issued asc / expiry asc / number /
  holder.
- **Paging:** offset paging like 0034; page size 1–100 (dashboard/API), offset ≤ 100,000; the
  export worker reads in pages of 1,000 through the same functions (RECOMMENDATION: a separate
  `p_limit` maximum of 1,000 for worker calls, still role-checked).
- **Empty results:** an empty page with `total = 0` and a clear message; a page past the end
  returns empty with the real total (as in 11.10).
- **Invalid filters:** API — 400 `VALIDATION_FAILED` with field errors; pages — the lenient parser
  ignores unknown parameters and resets invalid values to defaults (as `parseRegisterQuery`).
- **Everything in PostgreSQL:** filters, sort, counts and paging are done by the trusted
  functions; the server never loads all rows into memory. Exports stream page by page.

## 7. Role and permission matrix

**RECOMMENDATION R1:** reuse `reports:view` (owner, admin, coordinator) and `records:view-own`
(learner). Assessors get no general reports (APPROVED proposal in the Stage 12 request).

| Action                                                          | Owner  | Admin  | Coordinator | Assessor | Learner              |
| --------------------------------------------------------------- | :----: | :----: | :---------: | :------: | -------------------- |
| View the five staff reports (dashboard/API)                     |   ✓    |   ✓    |      ✓      |    ✗     | ✗                    |
| Export staff reports (CSV/PDF)                                  |   ✓    |   ✓    |      ✓      |    ✗     | ✗                    |
| View own report (My report)                                     |   —    |   —    |      —      |    —     | ✓ own enrollments    |
| Export own report (CSV/PDF)                                     |   —    |   —    |      —      |    —     | ✓ own                |
| Create an evidence pack for any enrollment                      |   ✓    |   ✓    |      ✓      |    ✗     | ✗                    |
| Create own evidence pack                                        |   —    |   —    |      —      |    —     | ✓ own enrollments    |
| Download an export they requested                               |   ✓    |   ✓    |      ✓      |    ✗     | ✓ (own exports only) |
| Download an export another user requested                       | **R2** | **R2** |      ✗      |    ✗     | ✗                    |
| See the list of all exports in the organization (metadata only) |   ✓    |   ✓    |      ✗      |    ✗     | ✗                    |

**RECOMMENDATION R2:** only the **requester** may download an export (least privilege; links
are personal). Owners and admins may see every export's **metadata** (who, what, when, status)
for oversight, but not download others' files — they can request their own copy. (Alternative:
owners/admins may also download — decide in §25.)

**Enforcement at every layer (no hidden-link security):**

| Layer          | How                                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI             | `requireOrgPermission(slug, TRAINING_PAGE_PERMISSIONS.reports…)`; nav item shown by permission                                                                                                                            |
| Server service | `requireOrgPermission`/actor role re-checked before each call                                                                                                                                                             |
| API            | `apiRoute({ org: { permission: "reports:view"                                                                                                                                                                             | "records:view-own" } })` |
| Database       | every report function checks `p_org_id = app.current_org_id()` and `app.has_org_role(org, owner/admin/coordinator)`; learner functions check `app.current_user_id()` owns the enrollment and `app.learner_can_view_hours` |
| Export worker  | builds the file **as the requester** (same database context and checks, at generation time); a requester who lost the role gets a failed export                                                                           |
| Download       | trusted function checks requester, organization, status `ready`, not expired, and the requester's **current** role/membership; audited                                                                                    |

Tenant isolation: every function filters by the organization from the session context, never from
an argument alone; cross-organization ids return nothing (404 at the API, as today).

## 8. Learner report access

**Route (RECOMMENDATION R9):** `/org/[slug]/my-report` (project convention `my-*`), nav item
"My report" for `records:view-own`. API: `GET /api/v1/orgs/{slug}/my/report`.

Content (own enrollments only, one section per enrollment):

| Section          | Content                                                                                  | Source (existing)                         |
| ---------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------- |
| Progress summary | program, cohort, status, enrolled/completed dates, requirements met / total, eligibility | `app.evaluate_eligibility` (learner path) |
| Training hours   | approved / pending minutes, totals by category                                           | ledger (`getMyHourLedgers`)               |
| Assessments      | each required assessment: passed or not, attempts used / maximum, best score             | `app.my_assessment_attempts` (no notes)   |
| Eligibility      | verdict and unmet requirements                                                           | `app.evaluate_eligibility`                |
| Certificate      | number, title, issue/expiry dates, state, days remaining, download link when allowed     | `app.my_certificates`                     |
| Evidence pack    | "Create evidence pack" per enrollment and the list of their own exports                  | §18                                       |

Rules: only `app.current_user_id()`'s enrollments; access follows `app.learner_can_view_hours`
(active membership, organization active). No internal ids as text, no verification codes, no
storage keys, no assessor notes or void reasons, no certificate revocation reasons. A learner who
is removed loses access (existing rule); withdrawn enrollments remain visible while they are a
member (existing rule).

## 9. Privacy and data classification

| Class                         | Examples                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Public**                    | certificate number, certificate title, holder name, organization name, state and dates **as shown on `/verify`**                                                                                             |
| **Organization-confidential** | program/cohort names and dates, counts, statuses, eligibility verdicts, category totals                                                                                                                      |
| **Personal data**             | learner name, learner email, enrollment dates, hours and statuses, assessment results, reviewer names                                                                                                        |
| **Sensitive internal**        | assessor attempt notes, void reasons, completion notes, hours review notes, hours activity descriptions, hours revocation reasons, withdrawal notes, export filter text (may contain a name)                 |
| **Never exportable**          | passwords, tokens, cookies, session data, verification codes, storage keys / object names, internal ids, secrets, certificate revocation reasons, requirements snapshot JSON, Cognito subjects, IP addresses |

| Field group                                    |      Dashboard       |         CSV         |   PDF   |   Evidence pack    |           Audit details           | Download metadata |
| ---------------------------------------------- | :------------------: | :-----------------: | :-----: | :----------------: | :-------------------------------: | :---------------: |
| Counts, statuses, program/cohort names         |          ✓           |          ✓          |    ✓    | ✓ (own enrollment) |                 ✗                 |         ✗         |
| Learner name                                   |          ✓           |          ✓          |    ✓    |  ✓ (the learner)   |                 ✗                 |         ✗         |
| Learner email                                  |       ✓ staff        |       ✓ staff       | ✓ staff |  ✓ (the learner)   |                 ✗                 |         ✗         |
| Reviewer / assessor names                      |       ✓ staff        |       ✓ staff       | ✓ staff |      ✗ (R10)       |                 ✗                 |         ✗         |
| Hours activity description                     |          ✗           |          ✗          |    ✗    |      ✓ (R10)       |                 ✗                 |         ✗         |
| Hours review note, revocation reason (hours)   |          ✗           |          ✗          |    ✗    |      ✗ (R10)       |                 ✗                 |         ✗         |
| Assessor notes, void reasons, completion notes |          ✗           |          ✗          |    ✗    |         ✗          |                 ✗                 |         ✗         |
| Certificate number / title / dates / state     |          ✓           |          ✓          |    ✓    |         ✓          |             number ✗              |         ✗         |
| Certificate revocation reason                  | ✗ (detail page only) |          ✗          |    ✗    |         ✗          |                 ✗                 |         ✗         |
| Report type, format, row count, size, sha256   |          ✓           |          —          |    —    |      manifest      |                 ✓                 |         ✓         |
| Filter values                                  |          ✓           | header line (staff) |    ✓    |         —          | ids and flags only (no free text) |         ✗         |

**RECOMMENDATION R10 (evidence pack minimisation):** include the activity description (it is the
learner's own evidence of what they did) but no reviewer names, notes or reasons; revoked hours
appear as "approval revoked" with date only.

**Tenant boundary for files:** every export row and storage key carries the organization id
(`<org uuid>/<uuid>` keys, as today); the file contains data of that organization only; the
download check compares the export's organization with the session's organization; S3 object
names are one-way hashes (existing `objectName`).

**File names** (shown to the user, not logged): `credentialtrack-<report>-<org slug>-<UTC
date>.csv`; evidence pack `evidence-<certificate number or "enrollment">-<UTC date>.zip` — no
learner name in the file name (it is personal data and appears in browser history and download
folders).

## 10. Export size limits (RECOMMENDATION R11)

| Limit                              | Value                                | Why                                                                             | Configurable |
| ---------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------- | ------------ |
| Synchronous CSV rows               | ≤ 2,000 rows                         | builds in well under a second; keeps request time short                         | constant     |
| CSV rows (background)              | ≤ 100,000 rows                       | matches the register's maximum offset; far above expected organization size     | constant     |
| CSV file size                      | ≤ 25 MB                              | same as the largest material type; fits memory comfortably                      | constant     |
| PDF pages                          | ≤ 200 pages                          | ~5,000 table rows; beyond that CSV is the right format                          | constant     |
| PDF file size                      | ≤ 10 MB                              | pdf-lib builds in memory; keeps worker memory bounded                           | constant     |
| Evidence pack files                | ≤ 20 files                           | summary PDF, 4–6 CSVs, certificate PDF, manifest, README — room to spare        | constant     |
| Evidence pack total (uncompressed) | ≤ 25 MB                              | memory-bounded ZIP creation                                                     | constant     |
| Individual attachment              | ≤ 10 MB (certificate PDF is ≤ 1 MiB) | learning materials are **not** included (program content, not learner evidence) | constant     |
| Active jobs per user               | 2 (queued + running)                 | stops accidental floods                                                         | constant     |
| Active jobs per organization       | 5                                    | fairness between users; protects the database                                   | constant     |
| Export requests per user           | 20 per 10 minutes                    | same pattern as downloads (in-memory limiter)                                   | constant     |
| Download link lifetime             | 5 minutes                            | existing `DOWNLOAD_LINK_SECONDS`                                                | existing     |
| Export storage per organization    | 500 MB of live exports               | separate from the 2 GiB materials quota; protects local disk and S3 cost        | constant     |

"Configurable" = named constants in one module (12.6), not environment variables, to keep tests
deterministic; they can move to environment settings later. Limits are enforced **before**
building (row count from the function's `total_count`) and **while** building (byte counters);
exceeding a limit fails the export with a clear code (`too_many_rows`, `too_large`).

## 11. Synchronous and background export strategy (RECOMMENDATION R3)

One pipeline: every export is a `report_exports` row (§22). The difference is only **who builds
the file and when**.

| Case                           | Mode        | Behaviour                                                                                  |
| ------------------------------ | ----------- | ------------------------------------------------------------------------------------------ |
| CSV with `total_count ≤ 2,000` | synchronous | built during the request; row created already `ready`; response includes the download link |
| CSV with more rows             | background  | row `queued`; the page shows progress; "My exports" lists it                               |
| Any PDF report                 | background  | as above                                                                                   |
| Evidence pack                  | background  | as above                                                                                   |

**Status lifecycle:** `queued → running → ready → expired`, or `queued/running → failed`.
`expired` and `failed` are final.

| Topic                        | Rule                                                                                                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Queuing                      | `app.request_report_export` validates, checks limits (§10) and inserts the row + audit event in one transaction                                                                         |
| Worker (local, now)          | after the response, Next.js `after()` (already used for live progress) calls the worker for that export; a periodic sweep on the next request picks up anything left                    |
| Worker (AWS, later)          | the same worker module as a Lambda (pattern of `src/lambda/certificate-expiry.ts`), triggered by a schedule or a queue — **deferred** (Stage 9.8 / §20)                                 |
| Claiming                     | `app.claim_report_export` — `FOR UPDATE SKIP LOCKED` on the oldest `queued` row (or a `running` row whose claim is older than 10 minutes); sets a new claim token, `running`, attempt+1 |
| Concurrent worker protection | completion/failure require the **current** claim token; a stale worker's late result is refused (same idea as the 9.4 material claim)                                                   |
| Retry                        | up to 3 attempts for transient failures (database or storage errors); then `failed` with a code                                                                                         |
| Duplicate requests           | an identical request (same user, report, format, normalised filters) while one is `queued`/`running` returns the existing export (unique partial index on a request hash)               |
| Failure handling             | `failed` with a safe code (`too_many_rows`, `too_large`, `permission_lost`, `storage_unavailable`, `internal`); partial files are deleted; audit `report.export_failed`                 |
| Expiration                   | `expires_at = completed_at + 7 days` (§13); downloads refused after it even before clean-up runs                                                                                        |
| Download authorization       | §19                                                                                                                                                                                     |
| Storage off                  | requests are refused with 503 "Exports are not available right now" (same as certificate downloads); dashboards still work                                                              |

## 12. ZIP library recommendation (REQUIRES APPROVAL — nothing installed)

| Option                       | For                                                                                                           | Against                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. `fflate`**              | small, widely used, no dependencies, ZIP + DEFLATE + CRC-32 done correctly, sync API simple for bounded sizes | a new package to keep updated                                                                                                                                                                        |
| B. Minimal custom ZIP writer | no package                                                                                                    | we must implement CRC-32, local/central headers, UTF-8 flags, DOS dates, (ZIP64 not needed) and DEFLATE or store-only; more code to test and maintain; easy to get subtly wrong for some unzip tools |

**RECOMMENDATION R4: Option A, `fflate` exactly `0.8.3`.**

| Item              | Value (checked on the npm registry and GitHub Advisory Database during 12.1)                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Package / version | `fflate@0.8.3` (exact pin, no `^`)                                                                                                                                                                                                                           |
| License           | MIT                                                                                                                                                                                                                                                          |
| Dependencies      | none (0 runtime dependencies); 17 files, ~0.8 MB unpacked                                                                                                                                                                                                    |
| Maintenance       | first published 2020; 0.8.0 (2023-05), 0.8.2 (2024-02), **0.8.3 (2026-05-16)**; single maintainer (`101arrowz`)                                                                                                                                              |
| Security          | one advisory, GHSA-px8p-9vwx-vf98 (medium): `unzipSync` infinite loop on malformed ZIP64 archives; affects `< 0.8.3`, **fixed in 0.8.3**. It concerns **reading** ZIPs; CredentialTrack only **creates** ZIPs from its own data and never unzips user files. |
| How it is used    | `zipSync` with explicit file entries built in memory (sizes bounded by §10); server-side only                                                                                                                                                                |
| Why preferable    | correctness of a well-tested format implementation, smaller attack surface than larger archivers (no streams of external files, no native code)                                                                                                              |

Install only after approval; it would be the only new runtime dependency of Stage 12.

## 13. Retention policy (RECOMMENDATION R5)

| Question             | Recommendation                                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is 7 days enough?    | Yes: exports are snapshots, cheap to regenerate; shorter keeps personal data copies to a minimum                                                                                            |
| Starts at            | **completion** (`completed_at`), so a slow job still gets the full window                                                                                                                   |
| Expired downloads    | refused by the database check (`now() >= expires_at`) — no reliance on clean-up having run                                                                                                  |
| Deleting files       | a clean-up function marks due rows `expired` in batches and returns their keys to the worker, which deletes the objects (`FileStorage.delete`, idempotent) and confirms (`file_deleted_at`) |
| Clean-up failure     | rows stay `expired` with `file_deleted_at` empty and are retried next run; downloads are already refused; S3 lifecycle rule on the exports prefix is a second safety net (Stage 9.8)        |
| Failed/queued jobs   | failed exports have no file; queued jobs older than 24 hours are failed (`stale`)                                                                                                           |
| Audit after deletion | audit events and the `report_exports` row (metadata only, no storage key exposure) **remain**                                                                                               |
| Evidence packs       | same 7 days; can be regenerated at any time                                                                                                                                                 |
| Trigger              | locally: opportunistic (after requests, at most once per 10 minutes per process); AWS: scheduled Lambda (deferred)                                                                          |

## 14. Audit event design

Action names must match `^[a-z]+(\.[a-z_]+)+$` (FACT) — so `evidence_pack.generated` is **not**
valid; all events use the `report.` prefix. `target_type = 'report_export'`,
`target_id = export id`. Actor = requester for user actions, `NULL` for system clean-up (as the
expiry job).

| Event                            | When                                             | Actor      | Safe details                                                                                                                                                |
| -------------------------------- | ------------------------------------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report.export_requested`        | row created (any mode)                           | requester  | `report`, `format`, `mode` (sync/background), `filters` (ids and enum values only; `learnerFilter: true` instead of the text), `scope` (organization / own) |
| `report.exported`                | synchronous file ready                           | requester  | `report`, `format`, `rows`, `bytes`                                                                                                                         |
| `report.export_started`          | background claim                                 | requester  | `attempt`                                                                                                                                                   |
| `report.export_completed`        | background file ready                            | requester  | `report`, `format`, `rows`, `bytes`                                                                                                                         |
| `report.export_failed`           | final failure                                    | requester  | `code` (§11), `attempt`                                                                                                                                     |
| `report.evidence_pack_generated` | evidence pack ready                              | requester  | `files`, `bytes`, `learnerSelf: true/false` (the enrollment is the target via `enrollmentId`)                                                               |
| `report.export_downloaded`       | each download link issued                        | downloader | `report`, `format`                                                                                                                                          |
| `report.export_download_denied`  | a refused download (exists, not allowed/expired) | caller     | `reason` code                                                                                                                                               |
| `report.export_expired`          | retention reached                                | NULL       | —                                                                                                                                                           |
| `report.export_deleted`          | file removed from storage                        | NULL       | —                                                                                                                                                           |

**Never in audit details:** report contents, learner names/emails, free-text filter values,
file names, storage keys/object names, download URLs, verification codes, certificate numbers,
error messages (only codes). Timestamps and organization come from the audit row itself.

## 15. Proposed database design (overview)

```
organizations 1─* report_exports *─1 users (requested_by)
                        │
                        └─0..1 enrollments (evidence packs: the enrollment)
report functions (0035) ──read── enrollments, cohorts, programs, hour_entries, assessment_attempts,
                                  credential_requirements, certificates, users
                         ──call── app.evaluate_eligibility, app.certificate_state,
                                  app.certificate_days_remaining, app.certificate_expiry_window
```

**Eligibility in set-based reports (RECOMMENDATION R12):** call the existing per-enrollment
function from SQL (`CROSS JOIN LATERAL app.evaluate_eligibility(org, e.id)`) so there is exactly
one implementation. 12.2 measures it with a 5,000-enrollment fixture (target: summary < 2 s);
only if too slow, propose a set-based internal function that **both** `evaluate_eligibility` and
the reports call (a forward migration replacing the body, with tests proving identical results).

## 16. Proposed API routes (design only; conventions confirmed from code)

All under `/api/v1/orgs/{slug}`, built with `apiRoute()`, `{ data, meta }`, strict Zod, 503 when
the database is down.

| Method + path                                       | Permission                           | Purpose                                                                                             |
| --------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `GET  /reports/completion`                          | `reports:view`                       | Report A (summary + per program)                                                                    |
| `GET  /reports/cohorts`                             | `reports:view`                       | Report B (paged)                                                                                    |
| `GET  /reports/learners`                            | `reports:view`                       | Report C (paged)                                                                                    |
| `GET  /reports/hours?view=summary\|entries`         | `reports:view`                       | Report D (paged)                                                                                    |
| `GET  /reports/certificates`                        | `reports:view`                       | Report E (paged)                                                                                    |
| `POST /report-exports`                              | `reports:view`                       | `{ report, format: "csv"\|"pdf", filters }` → small CSV: `201` ready + link; otherwise `202` queued |
| `GET  /report-exports`                              | `reports:view`                       | own exports; owners/admins `?scope=organization` for metadata                                       |
| `GET  /report-exports/{exportId}`                   | `reports:view` or `records:view-own` | status of one own export                                                                            |
| `GET  /report-exports/{exportId}/download`          | `reports:view` or `records:view-own` | `{ url, expiresAt }` (database-checked)                                                             |
| `POST /enrollments/{enrollmentId}/evidence-pack`    | `reports:view`                       | staff evidence pack → `202`                                                                         |
| `GET  /my/report`                                   | `records:view-own`                   | learner report data                                                                                 |
| `POST /my/report-exports`                           | `records:view-own`                   | learner CSV/PDF of own report                                                                       |
| `POST /my/enrollments/{enrollmentId}/evidence-pack` | `records:view-own`                   | learner's own evidence pack → `202`                                                                 |
| `GET  /my/report-exports`                           | `records:view-own`                   | learner's own exports                                                                               |

Errors: 400 validation, 401, 403 role, 404 not found / other organization, 409 duplicate active
export returns the existing one as `200` (not an error), 422 limit exceeded (`too_many_rows`),
429 rate limit, 503 storage or database unavailable.

## 17. Proposed UI routes

| Route                                                        | Who                | Content                                                                                                                             |
| ------------------------------------------------------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `/org/[slug]/reports`                                        | `reports:view`     | dashboard; tabs `?report=completion\|cohorts\|learners\|hours\|certificates`; filters; summary figures; "Export CSV" / "Export PDF" |
| `/org/[slug]/reports/exports`                                | `reports:view`     | My exports (status, size, expiry, download); owners/admins: organization list (metadata)                                            |
| `/org/[slug]/my-report`                                      | `records:view-own` | learner report (§8), exports and evidence packs                                                                                     |
| `/org/[slug]/exports/[exportId]/download`                    | requester          | route handler: database check, audit, redirect to the short-lived link (pattern of the certificate download route)                  |
| `/org/[slug]/enrollments/[enrollmentId]/progress` (existing) | `reports:view`     | adds "Create evidence pack" for staff                                                                                               |

Navigation: "Reports" (staff with `reports:view`) and "My report" (learners). Error pages
(`error.tsx`, `not-found.tsx`) and the inline "temporarily unavailable" pattern from 11.10.

## 18. Evidence pack contents and manifest

One ZIP per **enrollment** (RECOMMENDATION R13):

```
evidence-CT-2026-7KQ4-M2XD-2026-12-06.zip
├── README.txt                     what the pack is, generated time (UTC), how to verify the hashes
├── summary.pdf                    learner name+email, organization, program, cohort, dates, status,
│                                  requirements and whether met, eligibility verdict, certificate
├── hours-approved.csv             approved entries: date, category, minutes, description, approved on
├── hours-revoked.csv              approvals later revoked: date, category, minutes, revoked on (no reason)
├── assessments.csv                attempts: assessment, attempt no., score %, passed, recorded on, voided yes/no (no notes)
├── completions.csv                course/module completions: name, completed on, revoked yes/no (no notes)
├── certificate.pdf                the stored certificate PDF, if a certificate exists and is not revoked*
└── manifest.json                  see below
```

\* Revoked certificates: the PDF is **not** included (staff can still download it from the detail
page); `summary.pdf` states "revoked on <date>" without a reason.

`manifest.json` (no internal ids, no codes):

```json
{
  "format": "credentialtrack-evidence-pack",
  "version": 1,
  "generatedAt": "2026-12-06T10:15:00Z",
  "organization": "Org A",
  "learner": { "name": "…", "email": "…" },
  "program": "Clinical Basics",
  "cohort": "Cohort 1",
  "certificate": { "number": "CT-2026-7KQ4-M2XD", "state": "valid", "verifyAt": "/verify" },
  "files": [{ "name": "summary.pdf", "bytes": 12345, "sha256": "…" }]
}
```

The ZIP's own SHA-256 is stored on the export row and shown on "My exports", so a recipient can
check the file is unchanged. The certificate's verification link is **not** printed in the
manifest (it is already on the certificate PDF); the manifest only points to `/verify`.

## 19. Secure download architecture

```
browser → /org/{slug}/exports/{id}/download  (or API …/download)
        → session + organization (requireOrgPermission)
        → app.report_export_download(org, export)    -- trusted function, one transaction:
              requester = current user? (R2) · same organization · status 'ready'
              · now() < expires_at · requester still has the permission (role/membership)
              · writes report.export_downloaded (or ..._denied) · returns the storage key
        → rate limit (per user) → FileStorage.createDownloadLink (5 minutes, attachment,
          Content-Disposition with the safe file name) → 302 / { url, expiresAt }
```

- The storage key is read only inside the server (never in a response), exactly like
  `app.certificate_download`.
- Local driver: signed, encrypted, short-lived links (existing). S3: CloudFront signed URLs
  (Stage 9.8).
- Content types: `text/csv; charset=utf-8`, `application/pdf`, `application/zip`; responses use
  the existing `FILE_RESPONSE_HEADERS` (no sniffing, no cache, sandbox).
- **CSV formula-injection protection:** any cell beginning with `=`, `+`, `-`, `@`, tab or carriage
  return is prefixed with `'`; quotes doubled; UTF-8 with BOM; `\r\n` line endings.

## 20. AWS dependencies

| Item                                       | Status / plan                                                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Stage 9.8 storage (S3, CloudFront signing) | **Deferred.** Exports use the existing abstraction; local storage in development                                      |
| AWS SDK packages                           | **Not approved**; nothing installed. S3 mode unavailable until approved                                               |
| S3 export storage                          | after 9.8: same bucket, `files` area (or a new `exports` area, decided in 12.6), lifecycle rule as backup to clean-up |
| Lambda export worker                       | code may be written and tested like the expiry Lambda; **deployment deferred**                                        |
| Scheduled clean-up (EventBridge)           | **deferred**; local opportunistic clean-up meanwhile                                                                  |
| Worker database role                       | same open decision as D5 (Stage 11): app role vs a dedicated job role                                                 |
| API Gateway                                | **not included** in Stage 12 (APPROVED direction); the Next.js `/api/v1` serves exports                               |
| CDK                                        | no change in 12.1; synth-only additions in 12.10 at the earliest                                                      |

Nothing in Stage 12 claims an AWS deployment.

## 21. Migration 0035 proposal — report data functions

**Design only; not created.**

| Function (all `SECURITY DEFINER`, owner `credentialtrack_rls`, `search_path = pg_catalog`, `STABLE`, `EXECUTE` to `credentialtrack_app` only, no PUBLIC)                             | Returns                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| `app.report_completion(p_org, p_program, p_cohort)`                                                                                                                                  | one summary row + one row per program (`row_kind`)    |
| `app.report_cohorts(p_org, p_program, p_cohort, p_cohort_status, p_sort, p_limit, p_offset)`                                                                                         | rows of §5B + `total_count`                           |
| `app.report_learners(p_org, p_program, p_cohort, p_learner, p_enrollment_status, p_assessment_status, p_eligibility, p_certificate_status, p_sort, p_limit, p_offset)`               | rows of §5C + `total_count`                           |
| `app.report_hours_summary(p_org, p_program, p_cohort, p_learner, p_category, p_sort, p_limit, p_offset)`                                                                             | rows of §5D summary + `total_count`                   |
| `app.report_hours_entries(p_org, p_program, p_cohort, p_learner, p_category, p_status, p_submitted_from, p_submitted_to, p_approved_from, p_approved_to, p_sort, p_limit, p_offset)` | rows of §5D entries + `total_count`                   |
| `app.report_certificates(...)` — same filters as `app.certificate_register` plus email; or reuse `certificate_register` for the dashboard and add this only for exports              | rows of §5E + `total_count`                           |
| `app.my_report(p_org)`                                                                                                                                                               | the learner's own enrollments (§8), learner path only |

Every function: `p_org_id = app.current_org_id()`; staff functions require
`app.has_org_role(org, {owner, admin, coordinator})`; filters validated (unknown sort/status →
`22023`, like 0034); `LIKE` wildcards escaped; `p_limit` 1–100 for interactive calls and 1–1000
for the export worker (separate argument check); `p_offset` ≤ 100,000.

Indexes (only if `EXPLAIN` on the 12.2 fixture justifies them):
`hour_entries (organization_id, created_at)`, `hour_entries (organization_id, reviewed_at) WHERE
status = 'approved'`, `enrollments (organization_id, status)`. Each new index is listed in the
schema-integrity hot-path guard (as in 0034).

No new tables in 0035. No change to existing functions (R12 fallback would be a separate,
explicitly approved change).

## 22. Migration 0036 proposal — `report_exports`

**Design only; not created.**

| Column                                                                      | Type                                               | Notes                                                                                                                    |
| --------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `id`                                                                        | uuid PK                                            |                                                                                                                          |
| `organization_id`                                                           | uuid NOT NULL → organizations (cascade)            |                                                                                                                          |
| `requested_by_user_id`                                                      | uuid → users (set null)                            | requester                                                                                                                |
| `scope`                                                                     | enum `organization` / `own`                        | staff report vs learner's own                                                                                            |
| `report_type`                                                               | enum                                               | `completion`, `cohorts`, `learners`, `hours_summary`, `hours_entries`, `certificates`, `my_report`, `evidence_pack`      |
| `format`                                                                    | enum `csv` / `pdf` / `zip`                         | CHECK: `zip` ⇔ `evidence_pack`                                                                                           |
| `enrollment_id`                                                             | uuid NULL                                          | evidence pack only; composite FK `(organization_id, enrollment_id)`                                                      |
| `parameters`                                                                | jsonb NOT NULL                                     | validated filters; ≤ 2 KB; never returned to other users                                                                 |
| `request_hash`                                                              | text NOT NULL                                      | sha256 of user + type + format + normalised parameters                                                                   |
| `status`                                                                    | enum `queued`/`running`/`ready`/`failed`/`expired` |                                                                                                                          |
| `attempts`                                                                  | smallint NOT NULL DEFAULT 0                        | ≤ 3                                                                                                                      |
| `claim_token`                                                               | uuid NULL / `claimed_at`                           | worker claim (§11)                                                                                                       |
| `failure_code`                                                              | text NULL                                          | CHECK in the fixed code list                                                                                             |
| `row_count`, `size_bytes`, `sha256`                                         | int, int, text                                     | set when ready; size ≤ limits                                                                                            |
| `storage_key`                                                               | text NULL                                          | `<org>/<uuid v4>` generated by PostgreSQL; **no app-role column privilege** (read only via `app.report_export_download`) |
| `created_at`, `started_at`, `completed_at`, `expires_at`, `file_deleted_at` | timestamptz                                        | `expires_at = completed_at + 7 days`                                                                                     |

Constraints and indexes: unique partial index on `(request_hash)` where status in
(`queued`,`running`); index `(organization_id, requested_by_user_id, created_at DESC)`;
index `(status, expires_at)` for clean-up; index `(status, created_at)` for claiming.

Security: forced RLS; **no direct table privileges** for the app role (as `certificate_documents`);
all access through trusted functions with a guard trigger refusing direct changes:

| Function                     | Who                      | Does                                                                  |
| ---------------------------- | ------------------------ | --------------------------------------------------------------------- |
| `app.request_report_export`  | managers / learner (own) | validates, limits, de-duplicates, inserts, audits                     |
| `app.claim_report_export`    | worker                   | claims one job (`SKIP LOCKED`), returns parameters + requester id     |
| `app.complete_report_export` | worker (current claim)   | records size/sha256/rows, generates the storage key, `ready`, audits  |
| `app.fail_report_export`     | worker (current claim)   | retry or `failed`, audits                                             |
| `app.report_export_download` | requester                | §19                                                                   |
| `app.my_report_exports`      | requester                | own list (no keys)                                                    |
| `app.org_report_exports`     | owner / admin            | metadata list                                                         |
| `app.expire_report_exports`  | clean-up                 | batches of due rows → keys for deletion; `app.confirm_export_deleted` |

## 23. Security and tenant isolation considerations

- Organization comes from the session context in every function; ids from other organizations
  return nothing.
- The worker builds files **as the requester** (sets the same database context the requester's
  session would), so the report functions apply the requester's current role; a role lost
  between request and build → `failed (permission_lost)`.
- Learners can only target their own enrollments (`app.current_user_id()` and
  `learner_can_view_hours`).
- Exports never include data classes marked "never exportable" (§9); tests assert this by
  scanning generated CSV/PDF/ZIP text for codes, keys and ids.
- CSV injection protection (§19); PDF text through `toFontText` (no control characters).
- Storage keys generated by PostgreSQL; never in responses, logs or audit details.
- Rate limits are per process (existing limitation) — documented, not solved in Stage 12.
- Logs: counts and codes only (as the expiry job); no filter text, names or file names.
- Download links are personal, short-lived, `attachment`, `no-store`.
- Evidence packs contain personal data → only the learner or a manager can create them; the
  downloader must be the requester (R2).

## 24. Testing strategy

| Level              | What                                                                                                                                                                                                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database (real PG) | every report function: numbers equal existing sources (eligibility verdict per enrollment, ledger totals, certificate states); role matrix (5 roles × each function); cross-organization; learner own-only; filters, sort, paging, boundaries (UTC days), invalid input codes; performance fixture (5,000 enrollments) |
| Export table       | lifecycle, claim/stale-claim races (two connections), duplicate requests, limits per user/org, expiry, download checks (requester, role lost, other organization, expired), audit atomicity, no app-role table privilege                                                                                               |
| Services / API     | same permission per page and endpoint (`training-permissions` pattern); validation; 503 paths; rate limits                                                                                                                                                                                                             |
| Files              | CSV escaping and injection cases; UTF-8/BOM; PDF page/size limits; ZIP opens and `manifest.json` hashes match; no codes/keys/ids/reasons/notes inside any file                                                                                                                                                         |
| Worker             | retries, failure codes, partial-file clean-up, idempotent completion, logs contain no personal data (Lambda-style tests)                                                                                                                                                                                               |
| Parallel safety    | **the full suite in parallel ×3 and sequentially ×1** before every commit (lesson from Stage 11 CI); export tests isolated by organization and not dependent on global counts                                                                                                                                          |
| Manual             | Stage 12 manual testing guide (dashboard, exports, evidence pack opening in Windows/macOS unzip tools, dark mode, narrow screens)                                                                                                                                                                                      |

## 25. Decisions requiring user approval

| #   | Decision                                                                                                                 | Recommendation                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| R1  | Reuse existing `reports:view` (owner/admin/coordinator) and `records:view-own`; no assessor reports                      | Approve                                           |
| R2  | Only the requester downloads an export; owners/admins see organization export **metadata** only                          | Approve (alternative: owners/admins may download) |
| R3  | One export pipeline; synchronous CSV ≤ 2,000 rows, everything else background via `after()` locally                      | Approve                                           |
| R4  | Add `fflate@0.8.3` (exact) for ZIP creation                                                                              | Approve installation in 12.8                      |
| R5  | Retention 7 days from completion; rows and audit kept; opportunistic local clean-up                                      | Approve                                           |
| R6  | Reports show requirements met/total and approved vs required hours, not the TypeScript progress %, for filtering/sorting | Approve                                           |
| R7  | "Completion" = enrollment status `completed`; eligibility and certificates separate measures                             | Approve                                           |
| R8  | Hours report has two views: summary (enrollment × category) and entries                                                  | Approve                                           |
| R9  | Learner page `/org/[slug]/my-report` (project convention)                                                                | Approve                                           |
| R10 | Evidence pack includes hours activity descriptions; no reviewer names, notes or reasons                                  | Approve                                           |
| R11 | Export limits in §10                                                                                                     | Approve (or adjust numbers)                       |
| R12 | Reports call `app.evaluate_eligibility` per enrollment (one implementation); optimise only if measured slow              | Approve                                           |
| R13 | Evidence pack per enrollment; revoked certificate PDF not included                                                       | Approve                                           |
| R14 | Learner email shown to staff in reports and exports; never in audit/log/file names                                       | Approve                                           |
| R15 | No API Gateway in Stage 12                                                                                               | Already the stated direction — confirm            |

## 26. Stage 12 implementation sequence

| Step  | Content                                                                                      | Depends on          |
| ----- | -------------------------------------------------------------------------------------------- | ------------------- |
| 12.1  | This design                                                                                  | —                   |
| 12.2  | Migration 0035 report functions + database tests + performance fixture                       | R1, R6–R8, R12, R14 |
| 12.3  | Reporting dashboard + My report page + navigation                                            | 12.2, R9            |
| 12.4  | Report API endpoints                                                                         | 12.2                |
| 12.5  | CSV export (synchronous path) — requires 0036 table for the single pipeline                  | 12.6 table part, R3 |
| 12.6  | Migration 0036 `report_exports`, worker (local), limits, clean-up, My exports                | R2, R3, R5, R11     |
| 12.7  | PDF exports                                                                                  | 12.6                |
| 12.8  | Evidence packs (after `fflate` approval)                                                     | 12.6, R4, R10, R13  |
| 12.9  | Secure downloads (route, API, audit, rate limits) — partly built with 12.5/12.6              | 12.6                |
| 12.10 | AWS code (S3 exports prefix, Lambda worker, schedule) — synth only                           | Stage 9.8, AWS SDK  |
| 12.11 | Final checks (parallel ×3 + sequential, fresh PG17, build, Docker, CDK synth), guide, report | all                 |

**Proposed adjustment:** build the `report_exports` table (0036) **before** the CSV step, i.e.
order 12.2 → 12.3 → 12.4 → 12.6 → 12.5 → 12.9 → 12.7 → 12.8, so even the first CSV uses the
single audited download path. (Step numbers kept as in the plan for reference.)

## 27. Deferred work and known limitations

- AWS: S3 storage, CloudFront signing, Lambda worker deployment, EventBridge clean-up, worker DB
  role (D1–D5 of the completion report) — unchanged by Stage 12.
- Background work locally runs inside the web process (`after()`); a restart can interrupt a job —
  the stale-claim rule (§11) resumes it on the next sweep.
- Rate limits are per process.
- PDFs print Western European characters only (existing font limitation).
- Reports are point-in-time snapshots; live updates are not added to the dashboard.
- Progress percentage is not available as a filter/sort field (R6).
- Offset paging up to 100,000 rows (as the register).
- Evidence packs do not include learning materials or uploaded documents.
- No scheduled or emailed reports; no Excel format; no API Gateway.
- Assessor-scoped reports (e.g. only cohorts they train) are not included (R1).
