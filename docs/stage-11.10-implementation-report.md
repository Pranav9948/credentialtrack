# Stage 11.10 — Certificate Screens and API: Implementation Report

Status: **implemented and verified, awaiting approval.** Nothing has been committed, pushed or
deployed. No AWS resource was created or changed, and EventBridge was not configured. Stage 11.11
has not been started.

Date: 2026-12-06. HEAD: `7fce8b6` (unchanged). Migration added:
`drizzle/0034_certificate_register.sql`. Migrations 0000–0033 are unchanged.

---

## 1. Existing architecture reused

| Existing piece                                                                                                               | How Stage 11.10 uses it                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/org/[slug]/certificates` (Stage 11.8 expiry lists)                                                                         | **Extended, not duplicated.** It is now the certificate register; the 11.8 lists (within 30/60/90 days, expired, revoked, no expiry) are status filters of it. Old `?filter=…` links still work. |
| Trusted-function pattern (SECURITY DEFINER, owner `credentialtrack_rls`, `search_path = pg_catalog`)                         | Four new read-only functions (§2).                                                                                                                                                               |
| `app.certificate_state`, `app.certificate_expiry_window`, `app.certificate_days_remaining`, `app.certificate_expiry_summary` | The states, windows, day counts and header counts — computed with the database clock, as in 11.8.                                                                                                |
| `app.certificate_download_allowed` / `downloadCertificate` (11.7)                                                            | The learner list's "may download" flag and the new download API — no new download logic.                                                                                                         |
| `revokeCertificate` / `revokeCertificateAction` / `RevokeCertificateForm` (11.9)                                             | The revoke API and the revoke form on the new detail page.                                                                                                                                       |
| `apiRoute` wrapper (sessions, CSRF, Zod validation, organisation check, `{ data, meta }` / `{ error }` format)               | All five new API routes.                                                                                                                                                                         |
| `requireOrgPermission` → sign-in / `/access/forbidden` / not found                                                           | All new pages.                                                                                                                                                                                   |
| Offset paging with a `{ page, pageSize, hasNext, hasPrevious }` meta (Stage 10.8)                                            | The register (plus `total`).                                                                                                                                                                     |
| `OrgNav` permission-based items; `TRAINING_PAGE_PERMISSIONS`                                                                 | One new nav item; three new page permissions.                                                                                                                                                    |

## 2. Database changes (migration 0034)

1. **Index** `certificates_org_issued_idx (organization_id, issued_at DESC, id)` — the register's default order (newest first, id as tie-breaker).
2. **`app.certificate_register(org, status, program, learner, number, issuedFrom, issuedTo, expiresFrom, expiresTo, sort, limit, offset)`**:
   - one page of the register, with the total in each row;
   - owner/admin/coordinator only (others get 42501);
   - another organisation or no session → no rows.
3. **`app.certificate_detail(org, certificate)`**: one certificate for staff, including the revoker's name, the reason and when the PDF was generated. Never the code or storage key.
4. **`app.certificate_history(org, certificate)`**: the certificate's `certificate.*` audit events — only the action, the time and the actor's name (never the details); the latest 200, oldest first.
5. **`app.my_certificates(org)`**: the signed-in user's own certificates in the organisation, with the same visibility rule as the certificates table's RLS and a "may download now" flag.

All four functions: `EXECUTE` only for the app role. **No new table privileges** — the app role still cannot update certificates or read the code or reason columns.

## 3. Staff certificate register (`/org/[slug]/certificates`)

- **Header counts** for the whole organisation (issued, valid, expiring within 90 days, expired, revoked).
- **Status chips** with counts: All, Valid, Expiring soon (90 days), Within 60 days, Within 30 days, Expired, Revoked, No expiry date.
- **Filter form** (a plain GET form, so every view has its own link): status, program, learner (name or email), certificate number, issue date from/to, expiry date from/to, sort, and page size (25/50/100). It has "Apply filters" and "Reset filters" buttons.
- **Each row shows:** holder, title, program, number, a state badge, issue date, days remaining or expiry, and the revocation date.
- **Row actions:** "View certificate and history", "Download PDF", "Revoke…" (opens the detail page at the revoke form; only on non-revoked certificates), and "Learner progress".
- Verification codes are never shown.
- **Messages:**
  - invalid filters are listed in an alert and ignored, while the other filters still apply;
  - empty states explain why the list is empty;
  - "Showing 26–50 of 120 certificates";
  - Previous/Next links keep the filters.
- **Certificate detail page** (`/org/[slug]/certificates/[certificateId]`, new): details, the PDF status and download, the revocation details or revoke form, and the history.

**Default view change:** the page now opens on **All** (previously "Within 30 days").

## 4. Filters

| Filter                                                 | Rule                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `status`                                               | `all` (default), `valid` (not expired, not revoked — includes expiring soon), `expiring_30` / `expiring_60` / `expiring_90` (cumulative windows), `expired`, `revoked`, `no_expiry`. **A revoked certificate matches only `all` and `revoked`**, even if its expiry date is soon or absent (tested). |
| `program`                                              | A program id; another organisation's program simply matches nothing.                                                                                                                                                                                                                                 |
| `learner`                                              | Holder name **or** email contains the text (case-insensitive, 1–100 characters).                                                                                                                                                                                                                     |
| `number`                                               | Certificate number contains the text (case-insensitive, 1–40 characters).                                                                                                                                                                                                                            |
| `issuedFrom` / `issuedTo`, `expiresFrom` / `expiresTo` | `YYYY-MM-DD`, UTC calendar days, **both ends inclusive**; must be real dates; the range must not end before it starts. An expiry filter leaves out certificates that never expire.                                                                                                                   |
| `sort`                                                 | `issued_desc` (default), `issued_asc`, `expiry_asc` (no expiry last), `number_asc`, `holder_asc`.                                                                                                                                                                                                    |

How it is kept safe:

- **Validation happens twice:**
  - Zod in the app — the API is strict (unknown parameters or bad values → 400); the page is lenient (a bad value is ignored and reported);
  - the database function again (unknown values → 22023).
- **All filtering happens in PostgreSQL**, always inside the session's organisation.
- **Text searches are literal:** `%`, `_` and `\` are escaped, so input can never change the query (tested). Values are always sent as parameters, never pasted into SQL.

## 5. Database pagination — why offset

- **Offset/limit** with page numbers, as in the Stage 10.8 hours queue and the 11.8 lists:
  - page size 1–100 (default 25);
  - offset at most 100,000 (checked in Zod and in the function);
  - a stable order with the **certificate id as the final tie-breaker** (tested with two certificates issued at the same second);
  - the total from a window count in the same query, read in one `REPEATABLE READ` snapshot together with the header counts.
- **Why not cursor paging?** The project already uses page numbers everywhere. Staff need "page N of M" and totals, and the sizes are modest. Cursor paging would be needed only for very large organisations (see Limitations).

## 6. Learner "My certificates" page

**Route:** `/org/[slug]/my-certificates` — **not** `/org/[slug]/my/certificates`. This follows the existing learner pages (`my-progress`, `my-hours`, `my-training`). The API keeps its existing `/my/…` segment: `/api/v1/orgs/[slug]/my/certificates`.

**What it shows:**

- title, number, program, organisation;
- issue date, expiry or days remaining, and a state badge;
- for revoked certificates, a clear "revoked on … no longer valid" note;
- "Download PDF" only when the database allows it — never for revoked certificates (then "PDF download is not available.");
- a friendly empty state when there are no certificates.

**Privacy and security:**

- No ids, storage keys or verification codes are shown. The download link's address contains the certificate id, as the existing My progress link does.
- The database selects by the signed-in user. Nothing in the address names a learner, so a learner cannot ask for someone else's certificates.

## 7. Navigation

| Item                      | Who sees it                                     |
| ------------------------- | ----------------------------------------------- |
| "Certificates" (register) | Owner, admin, coordinator (unchanged from 11.8) |
| "My certificates" (new)   | Learners only                                   |

Navigation is a convenience only: every page and API checks the permission on the server, and the database checks again. Tests check both links for every role.

## 8. API routes and response format

All routes use `apiRoute`. Success: `{ "data": … }` (plus `meta` for the register). Error: `{ "error": { "code", "message", "requestId", "fieldErrors"? } }`. `Cache-Control: no-store`. Never stack traces, SQL, codes, storage keys or credentials.

| Method and path                                      | Permission                 | Result                                                                                                                      |
| ---------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/orgs/{slug}/certificates`               | `certificates:issue`       | Register page; query = the filters in §4 plus `page`, `pageSize`. `meta: { page, pageSize, total, hasNext, hasPrevious }`.  |
| `GET /api/v1/orgs/{slug}/certificates/{id}`          | `certificates:issue`       | Detail + revocation (with reason) + history. 404 if not in this organisation.                                               |
| `POST /api/v1/orgs/{slug}/certificates/{id}/revoke`  | `certificates:issue`       | Body `{ "reason": "…" }` (5–500, one line). 200 `{ id, number, revokedAt }`; 409 already revoked; 400 bad reason.           |
| `GET /api/v1/orgs/{slug}/certificates/{id}/download` | `org:view` + database rule | 200 `{ url, expiresAt }` (5-minute link); 404 when not allowed (all refusals look alike); 429 burst limit; 503 storage off. |
| `GET /api/v1/orgs/{slug}/my/certificates`            | `records:view-own`         | The learner's own certificates, with `organizationName` and `downloadUrl` (null when not allowed).                          |

Status codes: 400 invalid input · 401 signed out · 403 wrong role / cross-site POST / suspended organisation · 404 unknown or other organisation (identical) · 409 already revoked · 429 too many downloads · 503 temporarily unavailable · 500 anything else (generic message).

Certificate **issuance** stays a server action (Stage 11.6); no issuance API was added (see Limitations).

## 9. Authorization matrix (pages, actions, API and database agree)

| Capability                                        | Owner / admin / coordinator                      | Assessor                         | Learner             | Signed out    |
| ------------------------------------------------- | ------------------------------------------------ | -------------------------------- | ------------------- | ------------- |
| Register page + API                               | Yes                                              | No (403 / "access denied")       | No (403)            | Sign-in / 401 |
| Certificate detail + history                      | Yes (own organisation)                           | No                               | No                  | Sign-in / 401 |
| Revoke (page action + API)                        | Yes                                              | No                               | No                  | 401           |
| Download PDF                                      | Any certificate of the organisation              | Never                            | Own, unless revoked | 401           |
| My certificates page + API                        | — (403: no "own" certificates)                   | — (403)                          | Own only            | Sign-in / 401 |
| An enrollment's certificates on the progress page | Yes (11.6)                                       | Yes, read-only (11.6, unchanged) | —                   | —             |
| Public verification                               | Everyone, minimum details only (11.7, unchanged) |                                  |                     |               |

Each layer checks the same `Permission` (`TRAINING_PAGE_PERMISSIONS` / `TRAINING_ACTION_PERMISSIONS` / `apiRoute`), the service checks it again, and the database function checks the role and organisation a third time.

## 10. Tenant isolation — what is tested with real PostgreSQL

- Organisation B's coordinator sees only B's certificates. Naming A's organisation returns nothing; A's program id filter matches nothing.
- A's coordinator gets "not found" for B's certificate (detail, history, revoke, download).
- A non-member of A gets 404 "Organization not found.", identical to an unknown organisation.
- A learner sees only their own certificates (page loader and API). Another learner's certificate, a revoked own certificate, and another organisation's certificate all give 404 on both download routes.
- A learner whose membership is disabled sees nothing.
- The revoke API refuses assessors and learners (even for their own certificate), other organisations' certificates and cross-site requests, and the certificate stays unchanged.
- Responses are checked for verification codes (with and without dashes), storage keys, "stack", SQL text and private reasons.

## 11. Error handling

- **401:** pages redirect to sign-in; the API returns 401 JSON.
- **403:** pages redirect to `/access/forbidden`; the API returns 403.
- **404:**
  - new `certificates/not-found.tsx`: "Certificate not found — this certificate does not exist, or you do not have access to it". The same page is shown for unknown, malformed and other-organisation ids.
  - the API returns "Certificate not found."
- **500:** new `error.tsx` boundaries for the register/detail and My certificates segments (same design as earlier stages). No technical details are shown.
- **503:**
  - Connection failures (database down, restarting, too many connections) become **"Certificates are temporarily unavailable. Please try again in a moment."**
  - Pages show this in place of the content, still with the navigation.
  - The API returns 503.
  - The pages handle this themselves because, in production, Next.js hides error messages from error boundaries.
- **Validation:**
  - Pages show "Some filters were not valid and were ignored: …".
  - The API returns 400 with `fieldErrors`.
  - The database's own refusals map to 400 / 403.

## 12. Tests and exact results

| Run                                                                                   | Result                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/db/certificate-register.test.ts` (new)                                         | **18 / 18 passed** — functions' security, every status, program, learner, number, dates, combined, wildcards, database-side validation, sort order and ties, paging, maximum page size, roles, tenants, detail/history, learner list. |
| `tests/db/certificate-api.test.ts` (new)                                              | **14 / 14 passed** — all five routes: 401/403/404, filters, paging meta, 400 field errors (incl. an SQL-injection-looking value), revoke 200/409/400/403/404/CSRF, download rules (API and page route), learner list, no leakage.     |
| `tests/training/certificate-register.test.ts` (new)                                   | **34 / 34 passed** — strict vs lenient parsing, dates, links keeping filters, wording, 503/400/403 mapping, row mapping.                                                                                                              |
| Focused unit set (new unit file + `tests/orgs`)                                       | **9 files / 195 tests passed**                                                                                                                                                                                                        |
| **Full suite** (`REQUIRE_DATABASE_TESTS=1 npx vitest run --maxWorkers=1`)             | **124 files / 2,237 tests passed, 0 failed** (Stage 11.9: 121 / 2,165) — includes all 11.6–11.9 certificate tests (issuance, PDF, verification, expiry, revocation).                                                                  |
| **Fresh PostgreSQL 17** (`postgres:17`, 17.12, RDS-like master, `deploy-migrate.mts`) | **35 / 35 migrations** (0000 → 0034), exit 0                                                                                                                                                                                          |
| Function bodies (fresh DB)                                                            | **All 55 checked functions match** their last migration definition (4 new)                                                                                                                                                            |
| Security checks (fresh DB)                                                            | **PASSED**: RLS enabled and forced on all tables; 92 SECURITY DEFINER functions correct; app EXECUTE as expected for the new ones; still no app privileges on `certificate_documents` / `certificate_expiry_flags`                    |
| DB tests on the fresh database                                                        | **56 files / 1,125 tests passed**; 9,702 transactions recorded (confirms it was used); container removed                                                                                                                              |
| Drift                                                                                 | `drizzle-kit generate`: "No schema changes"; `drizzle-kit check`: "Everything's fine"; `db:check:migrations`: passed, existing migrations unchanged                                                                                   |
| Type check                                                                            | **0 errors**                                                                                                                                                                                                                          |
| Prettier (`prettier --check .`)                                                       | **All files formatted**                                                                                                                                                                                                               |
| ESLint (`npm run lint`)                                                               | **0 errors**; the same 2 old warnings (`_e` in `progress.ts`)                                                                                                                                                                         |

**Existing tests changed** (behaviour genuinely changed; none weakened):

- `tests/orgs/staff-nav.test.ts`: the learner's exact navigation list now ends with "my-certificates".
- `tests/orgs/training-permissions.test.ts`: the three new page permissions, plus a test that the register link is managers-only and "My certificates" is learners-only.

**Test mistakes fixed while writing:**

- the fixture broke the one-open-enrollment-per-cohort rule (fixed: each fixture certificate has its own cohort);
- a membership status value that doesn't exist.

No product defects were found.

## 13. Security verification

- The new functions follow the trusted-function pattern (checked by the tests and the fresh-database security script).
- No new table privileges for the app role.
- No privileged credentials in app code.
- Verification codes, storage keys and audit details are never selected for the new screens or APIs. Revocation reasons only go to managers.
- Rate limiting on the download API is shared with the page route (same limiter).
- The revoke API keeps the CSRF same-origin check.

## 14. Build result

- `npm run build` (normal configuration, project database stopped to free memory): **exit 0**. "Compiled successfully", **46 / 46** pages.
- All 5 new API routes are dynamic (ƒ). The register, detail and My certificates pages are partially prerendered (◐) with per-request content.
- `next.config.ts` untouched (SHA-256 `32f12b85…7f6b4d`); the low-memory workaround was not needed.
- The project database was restarted afterwards (healthy).

## 15. Files

### Created

- `drizzle/0034_certificate_register.sql`, `drizzle/meta/0034_snapshot.json`
- `src/server/training/certificate-register.ts`
- `src/app/org/[slug]/certificates/[certificateId]/page.tsx`, `src/app/org/[slug]/certificates/not-found.tsx`, `src/app/org/[slug]/certificates/error.tsx`
- `src/app/org/[slug]/my-certificates/page.tsx`, `src/app/org/[slug]/my-certificates/error.tsx`
- `src/app/api/v1/orgs/[slug]/certificates/route.ts`, `.../certificates/[certificateId]/route.ts`, `.../[certificateId]/revoke/route.ts`, `.../[certificateId]/download/route.ts`
- `src/app/api/v1/orgs/[slug]/my/certificates/route.ts`
- `tests/db/certificate-register.test.ts`, `tests/db/certificate-api.test.ts`, `tests/training/certificate-register.test.ts`
- `docs/stage-11.10-implementation-report.md`

### Modified

- `drizzle/meta/_journal.json` (entry 0034); `src/server/db/schema.ts` (the index)
- `src/app/org/[slug]/certificates/page.tsx` (the register)
- `src/app/org/[slug]/_training/certificate-format.ts` (register labels, links, wording, history labels)
- `src/app/org/[slug]/_training/certificate-ui.tsx` (`ServiceUnavailable`, `isServiceUnavailable`; revoke form accepts any certificate with a number)
- `src/server/training/certificates.ts` (exports its date helper)
- `src/server/training/ui-permissions.ts`, `src/components/org-nav.tsx`
- `tests/orgs/staff-nav.test.ts`, `tests/orgs/training-permissions.test.ts`

## 16. Known limitations

1. **Offset paging:** fine for expected sizes; very large organisations (over 100,000 rows deep) would need cursor paging.
2. **Text search** uses "contains" matching without a trigram index; it may slow down with very many certificates.
3. **No issuance API:** issuance remains a server action (Stage 11.6).
4. **History** shows the latest 200 events, without details (by design: details can contain internal data).
5. **The download link address contains the certificate id** (as before). It is not shown as text, and it can't be used by anyone else (the database checks every download).
6. **Default register view** changed from "Within 30 days" to "All"; the 30-day view is one click away and old links still work.
7. **Learner route name** is `/my-certificates` (the project's convention), not `/my/certificates` as suggested.
8. **No notifications** (later stage). **AWS** wiring remains Stage 9.8.

## 17. Manual browser checks (Stage 11.10): NOT PERFORMED

| #   | Check                  | Steps                                                                                                                                                                                                 | Status        |
| --- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1   | Register               | As a coordinator, open Certificates: header counts, chips with counts, list rows with all fields, no verification codes.                                                                              | NOT PERFORMED |
| 2   | Every filter           | Try each status chip, program, learner (name and email), number, each date range, sort and page size; then "Reset filters". Try a backwards date range: a clear warning, other filters still applied. | NOT PERFORMED |
| 3   | Pagination             | With more than 25 certificates: Previous/Next keep the filters; "Showing x–y of N" is right; a page beyond the end shows the "nothing on this page" message.                                          | NOT PERFORMED |
| 4   | Detail and history     | "View certificate and history": details, PDF status, history with names; revoked: date, who and reason.                                                                                               | NOT PERFORMED |
| 5   | My certificates        | As a learner: own certificates only, states (valid / expiring / expired / revoked), revoked note, empty state for a new learner.                                                                      | NOT PERFORMED |
| 6   | Navigation by role     | Owner/admin/coordinator see "Certificates", not "My certificates"; learners the opposite; assessors neither. Typing the URLs directly is refused.                                                     | NOT PERFORMED |
| 7   | PDF download           | Staff: any certificate; learner: own valid/expired yes, revoked no.                                                                                                                                   | NOT PERFORMED |
| 8   | Revocation permissions | Coordinator revokes from the detail page; an assessor cannot reach the register or detail page.                                                                                                       | NOT PERFORMED |
| 9   | Error pages            | An unknown certificate id → "Certificate not found"; stop the database and reload → "temporarily unavailable"; signed out → sign-in.                                                                  | NOT PERFORMED |
| 10  | Dark mode              | Register, filters, chips, detail, My certificates readable in dark mode.                                                                                                                              | NOT PERFORMED |
| 11  | Narrow screen          | At about 360 px: the filter form stacks to one column, chips wrap, long names and numbers wrap, no horizontal scrolling.                                                                              | NOT PERFORMED |

**Outstanding from earlier stages (status unchanged):**

- Stage 11.6: 7 checks, **BLOCKED** (Stage 11.6 report, Section 17).
- Stage 11.7: 6 checks, **BLOCKED / not yet performed** (Stage 11.7 report, §17).
- Stage 11.8: 9 checks, **NOT PERFORMED** (Stage 11.8 report, §13).
- Stage 11.9: 9 checks, **NOT PERFORMED** (Stage 11.9 report, §10).

## 18. Git status

Nothing committed, staged, pushed or deployed. All Stage 11.2–11.9 work is preserved. The files in
§15 are added on top; see the final `git status` in the handover message.
