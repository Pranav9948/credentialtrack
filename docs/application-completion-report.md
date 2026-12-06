# CredentialTrack — Application completion report (Stage 11.11A)

Date: 2026-12-06 · Branch: `main` · HEAD: `7fce8b6` (same as `origin/main`) · Stages 11.2–11.10
and this report are **uncommitted** in the working tree.

Status words used: **PASS** (checked and passed), **FAIL**, **BLOCKED** (could not be done),
**NOT PERFORMED** (not done yet), **DEFERRED** (moved to a later stage on purpose).

---

## 1. Executive summary

The application features planned for Stages 1–11 are built: multi-tenant organizations with
roles, programs, cohorts, enrollments, training hours with review, learning materials, live
progress, assessments, eligibility, and the full certificate lifecycle (issue → PDF → public
verification → expiry → revocation → register).

Every automated check in Stage 11.11A **passed**: formatting, types, lint (2 pre-existing
warnings), migration checks, 14 focused test groups, the full suite (124 files, 2,237 tests), a
fresh PostgreSQL 17 database (35 migrations, 1,125 database tests), the production build, three
Docker images and CDK synthesis.

**CredentialTrack is not production-ready.** The AWS wiring for file storage, the scheduled
expiry job, monitoring and production settings are deferred (Section 19); **no manual browser
check has been performed** (Section 17); and production dependencies have one known high-severity
advisory (`convex` → `ws`).

## 2. Application scope

A B2B SaaS for organizations that train clinicians. Each organization is a tenant with owners,
admins, coordinators, assessors and learners. In scope: sign-in (Cognito), organizations and
invitations, Platform Admin, programs/cohorts/enrollments, courses and modules, requirements,
trainers, training hours (categories, reviewers, approval, revocation, ledger, audit history),
learning materials, live cohort progress, assessments and attempts, eligibility, certificates.
Out of scope so far: notifications (email), evidence packs, billing, reporting exports.

## 3. Final architecture

```
Browser ─HTTPS→ CloudFront ─secret header→ ALB → ECS Fargate (Next.js 16, node server.js)
                                                     │ TLS verify-full
                                                     ▼
                                RDS PostgreSQL 17 (private) — RLS + trusted functions
Cognito (Managed Login, OIDC + PKCE) · Secrets Manager · optional Convex (live progress)
File storage: local (dev) | S3 + CloudFront signed URLs (code ready, AWS wiring deferred)
Lambda handlers in src/lambda (file processing, certificate expiry) — not deployed
```

- **App:** Next.js App Router; Server Components + Server Actions for pages; `/api/v1` JSON API
  via `apiRoute()`; one shared permission map for pages and API.
- **Database:** three roles — `credentialtrack_owner` (migrations), `credentialtrack_app`
  (runtime; no superuser, no BYPASSRLS, RLS forced), `credentialtrack_rls` (owns `SECURITY
DEFINER` functions, `search_path = pg_catalog`).
- **Infrastructure as code:** AWS CDK — `CredentialTrack-Auth-{stage}` and
  `CredentialTrack-App-{stage}` (ap-southeast-2).

## 4. Completed Stage 9–11 functionality

| Stage     | Feature                                                                                         | Status                            |
| --------- | ----------------------------------------------------------------------------------------------- | --------------------------------- |
| 9.1–9.7   | Learning materials: file rules, storage layer, upload workflow, secure access, UI, Lambda logic | Done, committed (d3b91cb)         |
| 9.8       | AWS storage infrastructure (S3, CloudFront signing, Lambda triggers)                            | **DEFERRED**                      |
| 9.9       | Stage 9 final checks                                                                            | **DEFERRED** (with 9.8)           |
| 10.1–10.9 | Hour categories, reviewers, approval/revocation, ledger, audit history, review queue            | Done, committed (7fce8b6)         |
| 11.1      | Stage 11 design                                                                                 | Approved                          |
| 11.2      | Assessments and criteria (migration 0026)                                                       | Done, uncommitted                 |
| 11.3      | Attempts and scoring (0027)                                                                     | Done, uncommitted                 |
| 11.4      | New requirement kinds, certificate settings (0028)                                              | Done, uncommitted                 |
| 11.5      | Eligibility engine (0029)                                                                       | Done, uncommitted                 |
| 11.6      | Certificate issuance (0030)                                                                     | Done, uncommitted                 |
| 11.7      | PDF, storage, public verification (0031)                                                        | Done, uncommitted                 |
| 11.8      | Expiry tracking + expiry Lambda handler (0032)                                                  | Done, uncommitted (not scheduled) |
| 11.9      | Revocation (0033)                                                                               | Done, uncommitted                 |
| 11.10     | Register, detail, My certificates, certificate API (0034)                                       | Done, uncommitted                 |
| 11.11A    | Final checks, guide, README, this report                                                        | Done, uncommitted                 |

## 5. Authentication and authorization

- Cognito Managed Login with OIDC authorization code + PKCE, state and nonce; encrypted
  session cookie; silent token refresh; logout with token revocation; open-redirect protection.
- Organization roles map to permissions in one matrix (`src/server/authz/permissions.ts`);
  pages (`requireOrgPermission`) and API (`apiRoute` `org.permission`) use the **same**
  permission per action (`src/server/training/ui-permissions.ts`).
- Source review (11.11A): all 42 `/api/v1` route files use `apiRoute()` and every exported
  method declares a permission. Other route handlers are public by design (health), use signed
  tokens (local file links, refused in production) or read the session themselves.
- Automated: focused group "auth/authz" PASS (29 files, 454 tests).

## 6. Multi-tenant security

- Every tenant table has **forced** row-level security using membership helpers that also
  enforce suspension; no Platform Admin exception for training data.
- Sensitive tables are not readable by the app role at all (`certificate_documents`,
  `certificate_expiry_flags`, the certificate `verification_code` column); access goes through
  trusted functions that check organization, role and (for learners) ownership.
- Cross-organization requests answer "not found" without confirming existence.
- Automated: focused group "tenant isolation / RLS" PASS (8 files, 276 tests); certificate
  groups include cross-organization and cross-learner cases.

## 7. Database and migration status

| Check                                                       | Result                                                    |
| ----------------------------------------------------------- | --------------------------------------------------------- |
| Journal: 35 entries, `idx` 0–34 sequential, tags match      | PASS                                                      |
| SQL files / snapshots                                       | 35 / 35                                                   |
| Committed migrations 0000–0025 unchanged (`git diff HEAD`)  | PASS (only `_journal.json` appended)                      |
| `drizzle-kit generate` (drift)                              | PASS — "No schema changes"                                |
| `drizzle-kit check`                                         | PASS                                                      |
| `npm run db:check:migrations` (history, drift, append-only) | PASS                                                      |
| Trusted functions match their latest definition (fresh DB)  | PASS — 55 / 55                                            |
| `SECURITY DEFINER` functions in schema `app`                | 92, owner `credentialtrack_rls`, `search_path=pg_catalog` |
| Next migration number                                       | 0035                                                      |

## 8. Certificate lifecycle

1. **Eligibility** — `app.evaluate_eligibility` decides; the page shows the database verdict.
2. **Issue** — managers only; the database locks and re-checks eligibility; one valid
   certificate per enrollment; number `CT-YYYY-XXXX-XXXX`; 96-bit verification code the app role
   cannot read directly.
3. **PDF** — created on first download (pdf-lib, Helvetica), stored privately, reused afterwards;
   short-lived links; downloads audited and rate-limited.
4. **Public verification** — `/verify/{code}`: holder, organization, title, number, state,
   dates; never email, ids or reasons; rate-limited.
5. **Expiry** — state computed live with the database clock (valid / expiring 30-60-90 /
   expired); the Lambda handler flags thresholds idempotently (not scheduled yet).
6. **Revocation** — managers only, reason 5–500 characters, permanent; the reason is staff-only.
7. **Register** — filters, sort and paging in PostgreSQL; detail with history; learners' own
   list.

## 9. API implementation

`/api/v1` with `{ data }` / `{ error: { code, message, requestId } }`, request ids, same-origin
check for writes, Zod validation (unknown fields rejected), `Cache-Control: no-store`, and no
stack traces or SQL in responses. Stage 11 adds 11 assessment endpoints and 5 certificate
endpoints (listed in the README). Certificate endpoints answer 503 with a safe message when the
database is unreachable. Issuance has no API endpoint (Server Action only). Automated: "register
/ My certificates / API" group PASS (3 files, 66 tests).

## 10. Automated test results

**Focused groups** (PowerShell, `--maxWorkers=1`, `REQUIRE_DATABASE_TESTS=1`, local test DB):

| #   | Group                                       | Files | Tests | Result |
| --- | ------------------------------------------- | ----: | ----: | ------ |
| 1   | Authentication and authorization            |    29 |   454 | PASS   |
| 2   | Tenant isolation and RLS                    |     8 |   276 | PASS   |
| 3   | Programs, courses, requirements, enrollment |    11 |   222 | PASS   |
| 4   | Training hours and approvals                |    11 |   185 | PASS   |
| 5   | Assessment management                       |     2 |    31 | PASS   |
| 6   | Assessment attempts and scoring             |     1 |    34 | PASS   |
| 7   | Eligibility engine and progress             |     5 |    72 | PASS   |
| 8   | Certificate issuance                        |     2 |    45 | PASS   |
| 9   | Certificate PDF and public verification     |     2 |    40 | PASS   |
| 10  | Certificate expiry (incl. Lambda handler)   |     3 |    49 | PASS   |
| 11  | Certificate revocation                      |     2 |    50 | PASS   |
| 12  | Register, My certificates, certificate API  |     3 |    66 | PASS   |
| 13  | Audit logging                               |     5 |   175 | PASS   |
| 14  | Trusted functions, schema guards, roles     |     5 |    41 | PASS   |

Groups overlap a little (for example `rls-helper-role` is in 2 and 14); certificate audit
events are checked inside groups 8–12. No test was skipped and none timed out.

**Full suite:** 124 files, **2,237 tests: 2,237 passed, 0 failed, 0 skipped, 0 timeouts**,
192 s, exit code 0.

## 11. Fresh PostgreSQL 17 results

Throwaway container `postgres:17` (**PostgreSQL 17.12**), RDS-like setup (non-superuser master
`ctadmin`), production migration script `scripts/db/deploy-migrate.mts`, then removed.

| Check                                     | Result                                                         |
| ----------------------------------------- | -------------------------------------------------------------- |
| Migrations applied                        | 35 / 35 (last `0034_certificate_register`)                     |
| App role verification (deploy script)     | PASS — RLS forced on all tables                                |
| Function comparison                       | PASS — 55 / 55 match                                           |
| Security script (owners, definer, grants) | PASS                                                           |
| `SECURITY DEFINER` functions              | 92                                                             |
| Database test suite (`tests/db`)          | **56 files, 1,125 tests passed, 0 failed, 0 timeouts** (117 s) |
| Transactions during the run               | 9,823                                                          |

## 12. RLS and security results

| Area                                                           | Automated tests                                     | Source review (11.11A)                        | Manual        |
| -------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------- | ------------- |
| Cognito sign-in, sessions, refresh                             | PASS                                                | Reviewed (unchanged since Stage 4)            | NOT PERFORMED |
| Unauthenticated access (401 / redirect)                        | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Role enforcement (pages = API)                                 | PASS                                                | PASS — all 42 API routes declare a permission | NOT PERFORMED |
| Cross-organization access                                      | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Cross-learner access                                           | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Forced RLS on tenant tables                                    | PASS (schema guards, deploy check, security script) | —                                             | —             |
| Trusted function owner / `search_path`                         | PASS (fresh DB)                                     | —                                             | —             |
| Restricted EXECUTE / no app privileges on sensitive tables     | PASS                                                | —                                             | —             |
| Audit events in the same transaction                           | PASS                                                | Reviewed                                      | —             |
| Direct table writes refused (guards)                           | PASS                                                | —                                             | —             |
| Verification code never exposed                                | PASS                                                | PASS — no code in API/UI output               | NOT PERFORMED |
| PDF access rules                                               | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Revocation permissions, permanence                             | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Expiry calculation (database clock)                            | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Input validation, safe error responses                         | PASS                                                | Reviewed                                      | NOT PERFORMED |
| Rate limiting (verify, downloads)                              | PASS (unit)                                         | Reviewed — per process only                   | NOT PERFORMED |
| Changed-file scan (debug code, `.only`/`.skip`, secrets, TODO) | —                                                   | PASS — nothing found                          | —             |

**The security review is not complete:** automated tests and a source review were done; no
manual or penetration testing was performed.

**Dependency audit** (`npm audit`, read-only, no fix applied):

| Scope                         | Findings                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production dependencies       | 2 high: `convex` → `ws` (GHSA-37g9-w4hg-h9qr, memory-exhaustion DoS). Pre-existing; fix is a major `convex` change.                                                                                                                                                                                                                                     |
| All (incl. development tools) | 9 total: 1 critical `cross-spawn` 7.0.6 (via ESLint; Windows command-injection advisories), 4 moderate (`esbuild` / `@esbuild-kit/*` via `drizzle-kit`), 1 low `minimatch`, plus the 2 above and `convex-test`. Package versions are unchanged from HEAD; the advisories were published since. Development-only — not in the runtime image's code path. |
| `infra/`                      | 2 low                                                                                                                                                                                                                                                                                                                                                   |

## 13. TypeScript, Prettier and ESLint results

| Check                    | Result                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx prettier --check .` | PASS (README and the new guide were formatted with Prettier — only those two files)                                                                                    |
| `npm run typecheck`      | PASS (0 errors)                                                                                                                                                        |
| `npm run lint`           | PASS — 0 errors, 2 warnings: unused `_e` in `src/server/training/progress.ts:509` and `:665`. **Pre-existing** (same code at HEAD, lines 398 and 535). Not suppressed. |

## 14. Production build results

`npm run build` (test database stopped first): **PASS**, exit code 0, the **normal** build
(15 workers; no low-memory workaround needed this time). Compiled in 5.2 s; 46 / 46 static pages;
89 route entries, including `/verify`, `/verify/[code]`, `/org/[slug]/certificates`,
`/org/[slug]/certificates/[certificateId]`, `/org/[slug]/my-certificates` and the 5
certificate API routes. 0 warnings, 0 errors. `next.config.ts` unchanged (SHA-256 verified).

## 15. Docker image build results

Built locally only; **nothing pushed**.

| Target     | Tag                                     | Result | Size    | User   | Command                                 |
| ---------- | --------------------------------------- | ------ | ------- | ------ | --------------------------------------- |
| `dev`      | `credentialtrack-local:stage11-dev`     | PASS   | 1.45 GB | root   | `npm run dev -- --hostname 0.0.0.0 ...` |
| `runner`   | `credentialtrack-local:stage11-app`     | PASS   | 437 MB  | `node` | `node server.js`                        |
| `migrator` | `credentialtrack-local:stage11-migrate` | PASS   | 1.44 GB | `node` | `node scripts/db/deploy-migrate.mts`    |

- No `.env*` files except `.env.example` (dev image); no secrets in environment variables,
  layers or history (checked with `docker image inspect` / `docker history` / file search).
- The build needs only `NEXT_PUBLIC_APP_URL` (placeholder used), no database or AWS connection.
- The `rds-ca` stage downloads the public Amazon RDS CA bundle over the network.
- No Docker `HEALTHCHECK`; ECS relies on the load balancer health check `/api/health`
  (defined in CDK). Acceptable.
- **Findings (not fixed):**
  1. The app image contains `vitest-report.json`, `drizzle/` and 7 files of
     `src/server/storage` (pulled in by Next.js output tracing). Pre-existing since Stage 9/10;
     no secrets (synthetic test names only), but unnecessary.
  2. `.dockerignore` does not exclude `.data/` (local file storage) or `vitest-report.json`. The
     folder does not exist now; if a developer uses local storage, those files would enter the
     `dev` / `build` contexts. Recommended: add both to `.dockerignore`.
  3. The `dev` image runs as root (development only).

## 16. CDK synthesis results

`npx cdk synth --quiet` in `infra/`, with AWS config and credential files pointed at nothing (no
credentials, no account lookups), output to a temporary folder. **PASS**, exit 0.
`infra/cdk.context.json` unchanged; no `infra/` file changed. **No deploy, destroy or AWS call.**

| Stack                      | Resources | Contents                                                                                                                                                                                                                              |
| -------------------------- | --------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CredentialTrack-Auth-dev` |        11 | Cognito user pool, domain, client, managed login branding, auth secret, custom resource                                                                                                                                               |
| `CredentialTrack-App-dev`  |        51 | VPC (4 subnets), 3 security groups, 3 secrets, RDS PostgreSQL 17 (`rds.force_ssl=1`), ECR (scan on push, keep 10), ECS cluster/service, 2 task definitions (app, migrator), ALB + secret-header rule, CloudFront, log group (1 month) |

- Secrets come from Secrets Manager (no plain-text passwords in templates); no IAM statement
  with `Action: "*"`.
- Dev removes resources on stack deletion (`DESTROY`); prod uses `RETAIN` / `SNAPSHOT` and
  deletion protection — by design.
- Warnings: "AWS account unknown; using a placeholder Cognito domain" (expected without
  credentials) and the CDK cross-stack-reference feature-flag notice (informational).
- **Not represented** (deferred, Section 19): S3 file bucket, CloudFront signing key,
  application Lambdas, EventBridge schedule, alarms/monitoring, Convex settings,
  `FILE_STORAGE_*` environment for the app task.

## 17. Manual verification status

| Source                                                                       | Checks | Status                  |
| ---------------------------------------------------------------------------- | -----: | ----------------------- |
| Stage 11.6 report                                                            |      7 | BLOCKED                 |
| Stage 11.7 report                                                            |      6 | BLOCKED / NOT PERFORMED |
| Stage 11.8 report                                                            |      9 | NOT PERFORMED           |
| Stage 11.9 report                                                            |      9 | NOT PERFORMED           |
| Stage 11.10 report                                                           |     11 | NOT PERFORMED           |
| [Stage 11 manual testing guide](stage-11-manual-testing-guide.md) (25 areas) |    all | NOT PERFORMED           |

No manual check is marked PASS on the basis of automated tests.

## 18. Documentation updates

- **README.md** updated: current status (not production-ready), target users and core workflow,
  project structure, Stage 8–11 features, certificate permissions, audit events, assessment and
  certificate API tables, optional environment variables, tests, Docker and CDK synth commands,
  limitations, and what the CDK stack does not include yet.
- **New:** `docs/stage-11-manual-testing-guide.md`, `docs/application-completion-report.md`.
- Unchanged: `docs/DEPLOYMENT.md` (Stage 7.7; still accurate for what CDK deploys, but does not
  cover file storage, Convex or the expiry schedule — see item D13).

## 19. Deferred work

| #   | Item                                       | Description                                                                                                                                                                                                  | Current status                                                                          | Why deferred                                      | Dependencies                            | Blocks production?                                                                     |
| --- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------- |
| D1  | Stage 9.8 hosting / storage infrastructure | Private S3 bucket (encryption, versioning, public-access block), CloudFront + OAC + signed URLs, signing key in Secrets Manager, least-privilege IAM, Lambda + S3 `verifying/` trigger                       | DEFERRED; not in CDK                                                                    | User chose to do hosting work as a separate phase | D2, AWS account access, approval        | **Yes** (materials and certificate PDFs unavailable in AWS)                            |
| D2  | AWS SDK packages                           | `@aws-sdk/client-s3`, `@aws-sdk/s3-presigned-post` for S3 mode and the Lambda entry points                                                                                                                   | Awaiting package approval                                                               | Packages need approval                            | User approval                           | **Yes** (for S3 mode)                                                                  |
| D3  | S3 production validation                   | Run uploads, verification and downloads against a real bucket                                                                                                                                                | NOT PERFORMED (code tested with a fake S3)                                              | Needs D1, D2                                      | D1, D2                                  | **Yes**                                                                                |
| D4  | EventBridge expiry schedule                | Deploy `src/lambda/certificate-expiry.ts` with a daily schedule                                                                                                                                              | Handler built and tested; not deployed or scheduled                                     | Part of 9.8                                       | D1, D5, VPC access to RDS               | No for display (state is live); **yes** for expiry audit events / future notifications |
| D5  | Database role for scheduled jobs           | Decide whether the job uses the app role or a dedicated minimal role that may only execute `app.flag_certificate_expiry`                                                                                     | Undecided (handler uses `DATABASE_URL`)                                                 | Production credentials are 9.8                    | Decision, migration (0035+)             | Recommended before D4                                                                  |
| D6  | Cognito production configuration           | Production stage, real callback/logout URLs, custom domain, MFA/password policy review, email sending (SES)                                                                                                  | Dev configuration only                                                                  | No production environment yet                     | Domain, AWS account                     | **Yes**                                                                                |
| D7  | Production secrets management              | Rotation for database passwords and session/Convex/storage secrets; secrets for optional features in ECS                                                                                                     | DB and auth secrets in Secrets Manager; no rotation; optional-feature secrets not wired | 9.8                                               | D1                                      | **Yes** (rotation policy and wiring)                                                   |
| D8  | Datadog / Sentry                           | Error tracking, metrics, alarms, dashboards                                                                                                                                                                  | Not integrated; only structured logs to CloudWatch                                      | Not yet planned into a stage                      | Accounts, packages (approval)           | **Yes** (operability)                                                                  |
| D9  | Convex limitations                         | Live progress optional; not configured in CDK; live snapshot not refreshed by time alone; `convex` → `ws` advisory                                                                                           | Works locally when configured                                                           | Optional feature                                  | Convex deployment, D7                   | No (feature turns off)                                                                 |
| D10 | Manual browser checks                      | Section 17 and the manual testing guide                                                                                                                                                                      | NOT PERFORMED                                                                           | Needs a person with a browser and test accounts   | Running environment, test Cognito users | **Yes**                                                                                |
| D11 | Security and operational limitations       | Per-process rate limits; verification code in URL (access logs); orphaned stored objects after cascade deletes; no storage clean-up job; access-log retention decision                                       | Documented                                                                              | Need shared store / infra decisions               | D1 (WAF or shared rate-limit store)     | Partly (WAF / rate limits recommended)                                                 |
| D12 | Dependency vulnerabilities                 | `convex` → `ws` (high, production); dev-tool advisories (`cross-spawn` critical, `esbuild` moderate, `minimatch` low)                                                                                        | Reported, not fixed (no `npm audit fix`)                                                | Fixes need major upgrades and approval            | Approval; testing                       | Review needed (high in production deps)                                                |
| D13 | Documentation / operations                 | DEPLOYMENT.md for storage, Convex, expiry schedule; runbooks (restore, rotation, incident); Stage 9.9 final checks                                                                                           | Not written                                                                             | Depends on D1–D8                                  | D1–D8                                   | **Yes** (runbooks)                                                                     |
| D14 | Open product decisions                     | Renewal/reissue of expired certificates; notifications; issuance API; non-Latin PDF fonts (`@pdf-lib/fontkit`); pre-existing `min_hours` NULL CHECK gap (since 0012); cursor paging for very large registers | Documented in stage reports                                                             | Later stages                                      | Decisions                               | No (except fonts for non-Latin names)                                                  |
| D15 | Small hardening items found in 11.11A      | Add `.data/` and `vitest-report.json` to `.dockerignore`; trim traced files from the app image                                                                                                               | Reported, not changed                                                                   | Stage 11.11A is verification only                 | Approval                                | No                                                                                     |

## 20. Known limitations

- Rate limits are in memory and per process; reset on restart; locally all clients share one
  verification bucket; production depends on the load balancer's `X-Forwarded-For`.
- PDFs print Western European characters only; the PDF keeps the holder name from its first
  download.
- An expired certificate still blocks issuing a new one until revoked (renewal not designed).
- Live progress is not refreshed by the passage of time alone.
- Register uses offset paging (limit 100 per page, offset ≤ 100,000) and "contains" search
  without a trigram index.
- Certificate history shows the latest 200 events, without details.
- No email notifications (issue, expiry, revocation).
- Issuance has no API endpoint; revocation and the register do.
- The verification code is part of the `/verify/{code}` URL (printed on the PDF), so
  infrastructure access logs would record it.
- Deleting an organization would cascade-delete its audit events and leave stored files
  behind (there is no delete feature).
- Older items: no rate limiting on organization creation or invitations; Platform Admin
  grants are not in the audit log.

## 21. Production readiness assessment

**Not production-ready.** The application code, database security and automated verification
are in good shape for a staging deployment, but production needs at least: D1–D3 (storage in
AWS), D6 (Cognito production), D7 (secrets rotation/wiring), D8 (monitoring), D10 (manual
checks), D13 (runbooks), a decision on D12 (`ws` advisory), and D4/D5 if expiry events or
notifications are required. This report does not claim any environment is deployed.

## 22. Complete Git status

At the end of Stage 11.11A (nothing staged, committed, pushed or tagged):

- Branch `main`, HEAD `7fce8b6` = `origin/main`.
- **Modified (26):** `README.md`, `drizzle/meta/_journal.json`, `package.json`,
  `package-lock.json` (pdf-lib 1.17.1 only), 16 files under `src/app`, `src/components` and `src/server`
  (training actions/format/UI/pages, org nav, schema, errors, realtime snapshot, training
  services), and 6 test files.
- **Untracked:** migrations `0026`–`0034` + snapshots; 14 API route files; Stage 11 pages
  (assessments, certificates, my-certificates, verify) and UI helpers; `src/lambda/certificate-expiry.ts`; `src/server/rate-limit.ts`; 9 training services; 19 test files;
  `docs/stage-11-design.md`, the 11.2–11.10 reports, and the two new 11.11A documents.
- Ignored and untouched: `.env*` files, `.next/`, `node_modules/`, `infra/cdk.out/`,
  `infra/cdk.context.json`, `vitest-report.json`.

## 23. Recommended next steps

1. Review this report and approve Stage 11.11B (commit in logical groups, push, watch CI).
2. Perform the manual testing guide in a local or staging environment; record results.
3. Approve the AWS SDK packages and plan Stage 9.8 (storage, Lambda, EventBridge, job role).
4. Decide on the `convex` → `ws` advisory (upgrade path or accept with justification).
5. Add monitoring (Sentry/Datadog), secrets rotation and operations runbooks.
6. Apply the small hardening items (D15) in a separate, reviewed change.
7. Prepare the Cognito production configuration and a staging environment.
