# Stage 13.2 – Integrations admin: implementation report

| Item       | Value                                                                                                                                                                 |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status     | Implemented, approved and **committed locally** (2026-12-15). Not pushed, not deployed; no AWS commands run.                                                          |
| Date       | 2026-12-14; status updated 2026-12-15                                                                                                                                 |
| Commits    | `8c9e932` (database), `0bb7ba3` (service, admin pages, adapters, tests)                                                                                               |
| Design     | [`stage-13-integrations-design.md`](stage-13-integrations-design.md)                                                                                                  |
| Migrations | 0048–0050 (commit `80437b6`), 0051 (Gate 1), 0052 (Gate 2), 0053 (durable secret rotation), the last three in commit `8c9e932`. Applied to the **test** database only |

## 1. What was built

| Part                | Files                                                                                                | Summary                                                                                                                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Database (Gate 1)   | `drizzle/0051_integration_cognito_tasks.sql`                                                         | Durable Cognito clean-up table, reserve → confirm → abandon, claim/complete/fail/retry, trigger on revocation, signing-secret list.                                                                    |
| Database (Gate 2)   | `drizzle/0052_integration_api_client_list.sql`                                                       | `app.integration_api_client_list`: an integration's API clients plus the reserved client name (needed for full Cognito updates).                                                                       |
| Database (rotation) | `drizzle/0053_integration_api_secret_ops.sql`                                                        | Every Cognito client-secret change is recorded before Cognito is called and finished afterwards; recovery functions. Design: [rotation recovery](stage-13.2-rotation-recovery-proposal.md), Section 5. |
| Adapters (Gate 1)   | `src/server/integrations/{kms,kms-fake,kms-aws,envelope,cognito,cognito-fake,cognito-aws,config}.ts` | KMS and Cognito behind interfaces; fakes for development (refused in production); configuration resolver.                                                                                              |
| Service (T7)        | `src/server/integrations/admin.ts`, `schemas.ts`                                                     | Coordinates PostgreSQL, KMS and Cognito; partial-failure handling; clean-up runner.                                                                                                                    |
| Admin UI (T8)       | `src/app/org/[slug]/settings/integrations/**`                                                        | List + create, detail page (details, API credentials, signing secrets, clean-up, status/ownership), one-time credential panel.                                                                         |
| Links (T8)          | `settings/settings-view.tsx`, `members/page.tsx`, `members/members-view.tsx`                         | "Manage integrations" card on Settings; members page notice listing acting members with links to reassign.                                                                                             |
| Redaction (T9)      | `src/server/log/redact.ts`                                                                           | New secret keys (`signature`, `ciphertext`, `datakey`, `plaintext`); `whsec_…` removed from any text.                                                                                                  |
| Docs (T10)          | `.env.example`, this report, design document status/IAM/steps                                        | Six `INTEGRATIONS_*` variables (commented, no values).                                                                                                                                                 |

## 2. Rules the implementation follows

1. **PostgreSQL is the authority.** A credential is usable only when PostgreSQL has an active row for
   it. Revocation, archiving and scope removal take effect in PostgreSQL first, immediately.
2. **Secrets are shown once.** Cognito client secrets and signing secrets exist only in the Server
   Action's response and in the browser memory of the one-time panel ("I have stored it" removes
   them). They are never written to the database (signing secrets only as KMS-envelope ciphertext),
   audit details, logs, URLs or page data.
3. **Least privilege.** The web app has KMS `GenerateDataKey` only (no Decrypt) and no Cognito
   client listing or `DescribeUserPoolClient`. `ListUserPoolClients` is reserved for the Stage 13.8
   clean-up worker (decision C).
4. **Owner/Admin checked twice.** Every Server Action re-checks `integrations:manage`; every
   database function re-checks Owner/Admin and the organization; RLS hides integrations from others.
5. **No false success.** When a follow-up step fails, the action returns a **warning** that says
   exactly what is unfinished (e.g. "revoked …; removing it from the credential service is not
   finished yet").

## 3. Failure handling

| Operation             | Order                                                           | If something fails                                                                                                                                                                                                                                                                                                       |
| --------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Issue API credential  | reserve (PG) → create client (Cognito) → confirm (PG)           | Cognito refuses → reservation closed as `not_created`. No answer → reservation stays open (expires after 15 min; the 13.8 worker finds any orphan by its reserved name `ct-<task id>`). Confirm refused → client id recorded for deletion, deleted now if possible, else retried. Always "No API credential was issued". |
| Change scopes / name  | PG update → update every active Cognito client (full settings)  | PG already enforces the new scopes. Failed Cognito updates are counted and reported as a warning; "Retry sync" repeats them.                                                                                                                                                                                             |
| Rotate client secret  | begin (PG, 0053) → add secret (Cognito) → finish (PG)           | Cognito refuses → closed as `reverted`. No answer → left to the recovery runner. Finish fails → the new secret is deleted again (only while the operation is provably open) and nothing is reported as issued; if that fails too, the runner deletes it (see the rotation proposal, Section 5).                          |
| Finish rotation       | begin (PG, 0053) → delete secret (Cognito) → finish (PG)        | Already gone → success (`already_gone`). Last secret → `not_deleted`. No answer, other refusal or a failed finish → the runner completes the deletion from Cognito's facts and writes the completion audit (`recovered: true`).                                                                                          |
| Revoke / archive      | PG (immediate; trigger records the Cognito deletion) → clean-up | A failed deletion is kept with backoff (1 m, 5 m, 15 m, 1 h, then 6 h); after 10 attempts "needs attention" with a Retry button. Deleting a client that is already gone counts as done.                                                                                                                                  |
| Issue signing secret  | generate → KMS envelope → PG                                    | KMS failure → nothing stored. The plaintext data key is zeroed after use.                                                                                                                                                                                                                                                |
| Clean-up on page view | after the page is sent, at most once a minute per organization  | Never throws; failures are recorded on the task and logged by code only.                                                                                                                                                                                                                                                 |

## 4. Tests added

| File                                             | Tests | Covers                                                                                                                                                                                             |
| ------------------------------------------------ | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/db/integrations-admin.test.ts`            | 27    | Real test database + fakes: full flows, every failure path in Section 3, limits, rate limit, coordinator refused, other organization refused, no secret in logs, audit, task rows or page data.    |
| `tests/integrations/integration-actions.test.ts` | 12    | Server Actions: permission refusals, sign-in redirect, one-time values only in the response, warnings for unfinished follow-up steps, archive confirmation, generic message for unexpected errors. |
| `tests/integrations/catalogue.test.ts`           | 2     | Form choices equal the database catalogue.                                                                                                                                                         |
| `tests/log/logging.test.ts` (extended)           | 3     | Signing secrets, signature headers and envelope fields are redacted.                                                                                                                               |

## 5. Verification (2026-12-14)

These are the results at the end of the 13.2 work, before 0053 was added. The latest full-suite result is
in Section 7.

| Check                         | Result                                         |
| ----------------------------- | ---------------------------------------------- |
| `npx vitest run` (full)       | 150 files, 2775 tests passed                   |
| `npm run typecheck`           | passed                                         |
| `npx eslint`                  | 0 errors, 2 warnings (existing, `progress.ts`) |
| `npx prettier --check .`      | passed                                         |
| `npm run db:check:migrations` | passed (history, no drift, append-only)        |

## 6. Limitations and follow-ups

- **Orphans after an unanswered create** are removed only by the Stage 13.8 worker (the web app
  may not list clients). Until then such a client exists in Cognito but can never be used.
- Rotation compensation and the "deleted in Cognito but not recorded" case are now handled by
  migration 0053 (recorded operations + recovery runner) and covered by automated tests; see
  [`stage-13.2-rotation-recovery-proposal.md`](stage-13.2-rotation-recovery-proposal.md), Section 5.
- Rate limits and the page-view clean-up throttle are **per server process**.
- The fake Cognito keeps clients in memory: restarting the dev server forgets them.
- `next build` was not run (low-memory machine); type checking covers the route types.

## 7. Status on 2026-12-15

| Item                                       | State                                                                                                                                                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migrations 0051–0053                       | Test database only. Test database: 57 migrations (0000–0056). Development database: 48 (up to 0047). Production: not migrated by this work                                                                 |
| Tests added with 0051 and 0053             | `tests/db/integration-cognito-tasks.test.ts`, `tests/db/integration-api-secret-ops.test.ts`, and the rotation block in `tests/db/integrations-admin.test.ts`. The counts in Section 4 are from before 0053 |
| Latest full suite (all of Stage 13 so far) | 164 files, 3,053 tests passed, two runs in a row                                                                                                                                                           |
| AWS                                        | KMS and Cognito were tested with fakes and mocked clients only, never against the real services                                                                                                            |
| Still open                                 | The clean-up worker that removes orphaned Cognito clients (13.8); `next build` was not run for this stage                                                                                                  |
