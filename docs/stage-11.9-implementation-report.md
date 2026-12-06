# Stage 11.9 — Certificate Revocation: Implementation Report

Status: **implemented and verified, awaiting approval.** Nothing has been committed, pushed or
deployed. No AWS resource was created or changed, and EventBridge was not configured. Stage 11.10
has not been started.

Date: 2026-12-06. HEAD: `7fce8b6` (unchanged). Migration added:
`drizzle/0033_certificate_revocation.sql` (the journal's next number after 0032). Migrations
0000–0032 are unchanged.

---

## 1. Architecture and design decisions

| Question                               | Decision                                                                                                                                                                                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where is revocation decided?           | **In PostgreSQL**, in the trusted function `app.revoke_certificate`. The app only checks the role first (to show a clear message) and then calls it.                                                                                                                                  |
| Who may revoke?                        | **Owner, admin and coordinator** — the same people who issue certificates (`certificates:issue`). Assessors and learners never can. Only inside the user's own organisation.                                                                                                          |
| Permanent?                             | **Yes.** The Stage 11.6 guard trigger (`certificates_guard`, migration 0030) already allows exactly one change in a certificate's life: valid → revoked. After that, nothing can change, for any role. There is no "un-revoke" anywhere. This stage did not need to change the guard. |
| Can an expired certificate be revoked? | **Yes.** Revocation says "do not rely on this record", which still matters after expiry. The audit event records whether it was `valid` or `expired` at the time.                                                                                                                     |
| Reason rules                           | Required. Spaces trimmed at both ends, **5 to 500 characters**, one line (no line breaks, tabs or other control characters). Checked in the form, in the service, in the database function **and** by a new table constraint, so no other path can store a bad reason.                |
| Who sees the reason?                   | **Staff only** (owner/admin/coordinator), on the enrollment progress page. Never learners, never public verification, never the audit log.                                                                                                                                            |
| What stays?                            | Everything: number, verification code, title, dates, requirement snapshot and the stored PDF. Revocation only adds status, date, who and reason.                                                                                                                                      |
| PDF downloads                          | Unchanged Stage 11.7 policy: staff can still download a revoked certificate's PDF (for records); the learner can no longer.                                                                                                                                                           |

The authentication and role model are unchanged. No new table and no new package.

## 2. Database changes (migration 0033)

1. **New constraint** `certificates_revocation_reason_format` on `certificates`: the reason is either empty (not revoked) or 5–500 characters, with no leading/trailing spaces and no control characters. The existing 0030 limit (≤ 1000, not blank) stays; the new one is stricter.
2. **New function `app.revoke_certificate(org, certificate, reason)`** (SECURITY DEFINER, owner `credentialtrack_rls`, `search_path = pg_catalog`):
   - Wrong or missing organisation/user in the session, or a certificate not in the organisation → **no rows** (all look the same, so nothing leaks).
   - Not owner/admin/coordinator → error 42501 "Only coordinators, admins and owners can revoke certificates".
   - Trims the reason and checks it → error 23514 with a clear message.
   - **Locks the certificate row** (`FOR UPDATE`), so two revocations at once cannot both succeed.
   - Already revoked → error 23514 "This certificate has already been revoked"; nothing is changed.
   - Updates the status and reason; the existing guard stamps the date (`now()`) and who did it.
   - Writes the audit event `certificate.revoked` **in the same transaction**: if the audit write fails, the revocation is rolled back too.
3. **New function `app.certificate_revocations(org, enrollment)`**: returns date, revoker's name and reason for the enrollment's revoked certificates — to owner/admin/coordinator only (everyone else gets no rows).
4. Both functions: `EXECUTE` revoked from PUBLIC and granted only to `credentialtrack_app`. **No new table privileges** for the app role: it still cannot update certificates directly or read the reason or code columns.

**Note on existing data:** adding the constraint fails if a database already holds a revoked certificate whose reason breaks the new rule. Before this stage, revocation could only be done by hand (there was no feature), so this is unlikely. Migration 0033 was applied only to the local **test** database and to the throwaway PostgreSQL 17 database — not to your `credentialtrack` database.

## 3. Application changes

- `src/server/training/certificates.ts`:
  - `revocationReasonSchema` (same rule as the database);
  - `revokeCertificate` (role check → id check → reason check → database function; "already revoked" becomes 409 Conflict);
  - `revocationErrorFor` (safe error messages);
  - `listCertificateRevocations` (staff-only details).
- `src/server/errors.ts`: safe messages for the three new database refusals.
- `src/app/org/[slug]/_training/actions.ts`: `revokeCertificateAction`, using the same pattern as revoking an hours approval.
- `src/server/training/ui-permissions.ts`: `revokeCertificate` → `certificates:issue`.
- **Staff UI** (enrollment progress page → Certificate section):
  - For staff, each non-revoked certificate has a collapsed "Revoke certificate" section with a warning, a required reason box (5–500 characters) and a red button that asks for confirmation. The button locks after success, and success or error messages are shown.
  - Once revoked, the form is gone. Staff see a red box with "Revoked on", "Revoked by" and "Reason (staff only)".
  - Dark-mode colours are included. On narrow screens the input and button stack, and long text wraps.
- **Public verification** (`/verify/[code]`): a revoked certificate still shows REVOKED and the revocation date. The expiry row is now labelled "Expiry date" instead of "Valid until", so a revoked certificate never reads as valid. The reason is never shown (the database function doesn't return it).
- Learner pages: unchanged — a revoked certificate shows the red "Revoked" badge and date, no reason.

## 4. Expiry interaction (Stage 11.8)

- Revoked certificates are never "valid" or "expiring": the state order is revoked > expired > valid.
- They drop out of the 30/60/90-day, expired and no-expiry lists and appear only under the "Revoked" filter.
- The scheduled expiry job never flags a revoked certificate, now or later.
- Flags and audit events written **before** revocation are kept as history.
- Race handling: if the expiry job is processing the certificate at that moment, the revocation waits and then succeeds (the earlier flag is a true fact). If the revocation happens first, the job skips the locked row and never flags it afterwards. Both orders are tested with real separate connections.

## 5. Files created and modified (Stage 11.9)

### Created

- `drizzle/0033_certificate_revocation.sql`, `drizzle/meta/0033_snapshot.json`
- `tests/db/certificate-revocation.test.ts` (28 tests)
- `tests/training/certificate-revocation.test.ts` (22 tests)
- `docs/stage-11.9-implementation-report.md` (this file)

### Modified

- `drizzle/meta/_journal.json` (new entry 0033)
- `src/server/db/schema.ts` (the new constraint)
- `src/server/errors.ts`
- `src/server/training/certificates.ts`
- `src/server/training/ui-permissions.ts`
- `src/app/org/[slug]/_training/actions.ts`
- `src/app/org/[slug]/_training/certificate-ui.tsx` (`details` slot, `RevocationDetails`, `RevokeCertificateForm`)
- `src/app/org/[slug]/_training/certificate-format.ts` (`verificationExpiryLabel`)
- `src/app/org/[slug]/enrollments/[enrollmentId]/progress/page.tsx`
- `src/app/verify/verify-ui.tsx`
- `tests/orgs/training-permissions.test.ts` (adds `revokeCertificate`: owner, admin, coordinator only)

## 6. What the tests cover

`tests/db/certificate-revocation.test.ts` (real database, application role):

- **Security:** function owner, SECURITY DEFINER, fixed search path, app EXECUTE, no PUBLIC; the app role still cannot update certificates or read the reason or code.
- **Authorization:** owner, admin and coordinator succeed (who and when are stamped by the database). Assessor and learner (even for their own certificate) are refused. Another organisation's certificate, either organisation id, no session, or an unknown id → nothing happens. The service gives clear 403/404 messages.
- **Validation:** empty, blank, too short (also after trimming), 501 characters, line break, tab, bell and DEL are all refused. 5 and 500 characters are accepted. The stored reason is trimmed. The table constraint blocks bad reasons on direct update and insert too.
- **Lifecycle:**
  - an expired certificate can be revoked;
  - a second revocation is refused (409 in the service) and changes nothing;
  - even the database administrator cannot un-revoke it or edit the reason, date or actor;
  - number, code, title, dates, snapshot and stored PDF are unchanged;
  - staff can still download the PDF and the learner can't;
  - the details are visible only to managers.
- **Public verification:** valid and expired verify as before. Revoked shows REVOKED and the date — with a future expiry, and also after expiry — and never the reason or the code.
- **Audit:** exactly one `certificate.revoked` event with the actor and safe details only (no code, no reason). If the audit write fails, nothing is revoked.
- **Expiry:** see §4.
- **Concurrency:** two simultaneous revocations (one wins, the other is refused, the first reason is kept, one audit event); job-first and revocation-first races.

`tests/training/certificate-revocation.test.ts` (no database): the reason rule, the error mapping, the role/id/reason pre-checks and the public wording.

## 7. Test results

| Run                                                                                                     | Result                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/db/certificate-revocation.test.ts` (new)                                                         | **28 / 28 passed**                                                                                                                                                                                                               |
| `tests/training/certificate-revocation.test.ts` (new)                                                   | **22 / 22 passed**                                                                                                                                                                                                               |
| Focused unit set (new unit file + `training-permissions` + Stage 11.6/11.7/11.8 certificate unit tests) | **5 files / 122 tests passed**                                                                                                                                                                                                   |
| **Full suite** (`REQUIRE_DATABASE_TESTS=1 npx vitest run --maxWorkers=1`)                               | **121 files / 2,165 tests passed, 0 failed** (Stage 11.8: 119 / 2,114). See the note below.                                                                                                                                      |
| **Fresh PostgreSQL 17** (`postgres:17`, 17.12, RDS-like non-superuser master, `deploy-migrate.mts`)     | **34 / 34 migrations** (0000 → 0033), exit 0                                                                                                                                                                                     |
| Function bodies on the fresh database                                                                   | **All 51 checked functions match** their last definition in the migration files (including the 2 new ones).                                                                                                                      |
| Security checks on the fresh database                                                                   | **PASSED**: all tables have RLS enabled and forced; 88 SECURITY DEFINER functions correct; app EXECUTE as expected for the new functions; still no app-role privileges on `certificate_documents` or `certificate_expiry_flags`. |
| Database tests against the fresh database                                                               | **54 files / 1,093 tests passed**. The fresh database recorded 9,650 transactions (confirming it was used). The container was then removed.                                                                                      |
| Drift                                                                                                   | `drizzle-kit generate`: "No schema changes"; `drizzle-kit check`: "Everything's fine"; `db:check:migrations`: "Migration checks passed (history, drift, append-only)", existing migrations unchanged.                            |
| Type check (`npm run typecheck`)                                                                        | **0 errors**                                                                                                                                                                                                                     |
| Prettier (`prettier --check .`)                                                                         | **All files formatted**                                                                                                                                                                                                          |
| ESLint (`npm run lint`)                                                                                 | **0 errors**; 2 warnings, both already present (`_e` in `progress.ts`)                                                                                                                                                           |

**Note on the full suite.** The first full run had **1 failure out of 2,165**: an eligibility test (`tests/db/eligibility.test.ts`, "no active requirements") hit its 5-second timeout after stalling for about 85 seconds. At that moment I was also running the drift checks and starting the PostgreSQL 17 container on the same machine. The file then passed on its own (13 / 13), and a second full run with nothing else running passed completely (the result in the table). I believe it was machine load, not a defect; it is reported here rather than hidden.

**Changes to existing tests:** only `training-permissions` (the new action, managers only). No test was weakened.

**Test mistakes found and fixed while writing the new tests** (no product defects):

- a function the app role correctly cannot call;
- a filter value that doesn't exist;
- a page size over the allowed 100.

## 8. Build result

- `npm run build` with the **normal** configuration (project database stopped to free memory): **exit 0**. "Compiled successfully", 44 / 44 pages generated.
- The low-memory workaround was not needed. `next.config.ts` was not touched; its SHA-256 is unchanged (`32f12b85…7f6b4d`).
- The project database was restarted afterwards and is healthy.

## 9. Dependency changes

None. No package was installed, upgraded or removed.

## 10. Manual browser checks (Stage 11.9): NOT PERFORMED

These need a person with a browser and test data; none has been performed.

| #   | Check               | Steps                                                                                                                                                                                              | Status        |
| --- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1   | Coordinator revokes | As a coordinator, open a learner's progress page → Certificate → "Revoke certificate". Enter a reason, confirm. A success message appears, the badge turns red "Revoked", and the form disappears. | NOT PERFORMED |
| 2   | Assessor cannot     | As an assessor, open the same page: no "Revoke certificate" option.                                                                                                                                | NOT PERFORMED |
| 3   | Bad reason refused  | Try an empty reason, 4 characters, or more than 500: the form refuses with a clear message and nothing changes.                                                                                    | NOT PERFORMED |
| 4   | Staff view          | After revoking, staff see "Revoked on", "Revoked by" and "Reason (staff only)".                                                                                                                    | NOT PERFORMED |
| 5   | Public page         | Open `/verify/{code}` for the revoked certificate: REVOKED, the revocation date, "Expiry date" (not "Valid until"), and **no reason**.                                                             | NOT PERFORMED |
| 6   | Reason private      | As the learner, My progress shows "Revoked" and the date, but no reason and no revoke option.                                                                                                      | NOT PERFORMED |
| 7   | PDF / history       | Staff can still download the PDF; the learner no longer sees the download link; number and dates are unchanged.                                                                                    | NOT PERFORMED |
| 8   | Dark mode           | The revoke section, the red details box and the messages are readable in dark mode.                                                                                                                | NOT PERFORMED |
| 9   | Narrow screen       | At about 360 px wide, the reason box and button stack and long text wraps without horizontal scrolling.                                                                                            | NOT PERFORMED |

**Outstanding from earlier stages (status unchanged):**

- Stage 11.6: 7 manual browser checks, **BLOCKED** (see the Stage 11.6 report, Section 17).
- Stage 11.7: 6 manual browser checks, **BLOCKED / not yet performed** (see the Stage 11.7 report, §17).
- Stage 11.8: 9 manual browser checks, **NOT PERFORMED** (see the Stage 11.8 report, §13).

## 11. Known limitations

1. **No notifications.** The learner is not emailed when a certificate is revoked; notifications are a later stage.
2. **Revocation is only on the enrollment progress page.** There is no bulk revocation and no revoke button on the Certificates list page.
3. **No REST API endpoint** for revocation yet; it is a server action only (like issuance in Stage 11.6).
4. **The audit event does not contain the reason.** The reason is stored on the certificate record only, which keeps it private. Anyone reviewing the audit log sees who revoked and when, and must open the certificate (as staff) to read why.
5. **"Revoked by" shows "(former member)"** if the revoker's user record is later removed.
6. **Existing data and the new constraint** — see the note in §2.

## 12. Git status

Nothing committed, staged, pushed or deployed. All Stage 11.2–11.8 work is preserved. The 11.9 work adds the files in §5; see the final `git status` in the handover message.
