# CredentialTrack

A multi-tenant clinician training and compliance platform. Training providers and hospital
education teams use it to run programs and cohorts, deliver course materials, assess learners
with trainer-written assessments, decide eligibility, and issue certificates that anyone can verify. It also produces
reports and evidence packs, plus an audit trail behind every decision.

> Portfolio project, built independently. **Synthetic data only**: no real people, patients or
> clinical records.

## Contents

- [Why it exists](#why-it-exists)
- [Who uses it](#who-uses-it)
- [Core workflow](#core-workflow)
- [What is built, and how far](#what-is-built-and-how-far)
- [Architecture](#architecture)
- [Tech stack and status](#tech-stack-and-status)
- [Key engineering decisions](#key-engineering-decisions)
- [Engineering evidence](#engineering-evidence)
- [Developer documentation](#project-structure) (setup, API, database, tests)

## Why it exists

Clinical training is full of compliance questions that are hard to answer from spreadsheets
and e-mail:

- Has this clinician completed every required course and module?
- Did they pass the trainer's assessment, and who marked it?
- Is their certificate still valid, and can a third party check that it is genuine?
- Can we show an auditor exactly who approved what, and when?

CredentialTrack keeps these answers in one place. Each **organization** is an isolated tenant,
and every rule that matters (who may see a record, whether a learner is eligible, whether a
certificate is valid) is enforced by the database itself, not only by the user interface.

## Who uses it

| Role                | Typical person                      | Main tasks                                                                    |
| ------------------- | ----------------------------------- | ----------------------------------------------------------------------------- |
| Owner / Admin       | Head of education, training manager | Set up the organization, invite staff and learners, settings                  |
| Coordinator         | Program coordinator                 | Programs, requirements, cohorts, enrollments, issuing certificates, reports   |
| Assessor (trainer)  | Clinical educator, supervisor       | Write and mark assessments, mark practical sessions complete in their cohorts |
| Learner (clinician) | Nurse, junior doctor, allied health | Study materials, ask for and answer assessments, download certificates        |
| Public verifier     | Employer, regulator                 | Check a certificate code online, without signing in                           |
| Platform Admin      | Service operator                    | Suspend or reactivate organizations; **no access** to training records        |

## Core workflow

1. An owner creates the organization and invites staff and learners.
2. A coordinator creates a **program** with ordered **courses** and **modules**, uploads
   **learning materials** (PDF, Word, Excel, PowerPoint, PNG/JPEG images, MP4 video) and sets the certificate title and
   validity. Every course and the **trainer's assessment** are required automatically; single
   modules can be required as well.
3. The coordinator opens a **cohort**, assigns a trainer (an assessor) and enrolls learners.
4. **Course completion is automatic.** A learner opens each file and presses **Mark as done**, or
   watches each video to the end. When every material of a course is done, the course and its
   modules complete themselves. A course marked **practical** is completed by the trainer or
   staff instead; learners cannot mark it.
5. **Trainer-written assessment.** When every course is complete, the learner clicks **Ask for
   assessment** → the trainer is notified, writes the questions with marks per question and the
   passing marks → the learner is notified and sends the answers → the trainer is notified and
   marks each answer (partial marks allowed).
6. A total at or above the passing marks is a **pass**. PostgreSQL then finds the learner
   **eligible** (every requirement met) and **issues the certificate automatically**. Staff can
   also issue it from the learner's progress page if the learner is eligible and has none yet.
7. The learner downloads the certificate PDF, and anyone can verify it at `/verify/<code>`.
8. Certificates **expire** or are **revoked**, and staff track them in the certificate register.
9. Staff run **reports** and download per-learner **evidence packs** (CSV, PDF and ZIP)
   through short-lived, audited links.

Each step of the assessment creates an **in-app notification** (the bell in the header and
`/org/{slug}/notifications`). No e-mail is sent.

## What is built, and how far

The status labels are strict:

- **Live on AWS:** part of the version deployed to the dev environment on AWS (commit
  `509a5ec`, image `app-v8`). Sign-in, organization creation and the dashboard were checked
  in a browser there. The other deployed features were checked by automated tests and in a
  browser locally, not yet end-to-end on AWS.
- **Built and tested:** code and automated tests are in `main`, and CI passes, but it is not
  deployed.
- **Local only:** verified on a developer machine, often with simulated outside services.
- **Not started.**

| Area                                                                                                                                                                                                                     | Status                                                                                                                             | Evidence                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in (Amazon Cognito, OAuth 2.0 + PKCE), sessions, profile                                                                                                                                                            | **Live on AWS**                                                                                                                    | [src/server/auth/](src/server/auth/), `e199c1c`, `72a4419`                                                                                                             |
| Organizations, invitations, five roles, permission matrix, Platform Admin                                                                                                                                                | **Live on AWS**                                                                                                                    | [permissions.ts](src/server/authz/permissions.ts), `4826da1`                                                                                                           |
| Tenant isolation with PostgreSQL row-level security (RLS)                                                                                                                                                                | **Live on AWS**                                                                                                                    | [drizzle/](drizzle/), [tests/authz/](tests/authz/), `dc781de`                                                                                                          |
| Programs, requirements, courses, modules, cohorts, trainer assignment, enrollments                                                                                                                                       | **Live on AWS**                                                                                                                    | `7729079`, `e807e2f`, `0b49191`                                                                                                                                        |
| Automatic course completion from materials (files marked done, videos watched to the end); practical courses completed by the trainer                                                                                    | **Live on AWS**                                                                                                                    | `509a5ec`, [docs/user-guides/](docs/user-guides/)                                                                                                                      |
| Learning materials with secure file storage (S3 + signed CloudFront links)                                                                                                                                               | **Live on AWS**                                                                                                                    | `d3b91cb`, [infra/lib/file-storage.ts](infra/lib/file-storage.ts)                                                                                                      |
| Cohort progress, with optional real-time updates (Convex)                                                                                                                                                                | Progress is **live on AWS**. The Convex part is **built and tested** but not set up on AWS, and the app works without it           | `e5302bc`, [convex/](convex/)                                                                                                                                          |
| Trainer-written assessments (request → questions → answers → marks) with in-app notifications; eligibility; automatic certificate on a pass; certificates (PDF, public verification, expiry state, revocation, register) | **Live on AWS**, except the scheduled expiry job, which is built but not scheduled (screens work out expiry live)                  | `509a5ec`, `e312059`, [src/server/training/](src/server/training/)                                                                                                     |
| Reports, CSV/PDF exports and ZIP evidence packs (export worker Lambda)                                                                                                                                                   | **Live on AWS**                                                                                                                    | `2c3e243`, [docs/stage-12-design.md](docs/stage-12-design.md)                                                                                                          |
| External API and integrations: API Gateway, Lambda authorizer, signed webhooks, DynamoDB idempotency, event processor and replay, KMS                                                                                    | **Built and tested**, not deployed (the infrastructure is written as CDK code)                                                     | `5659df6`, `56bb847`, `79adc33`, `858f670`, [docs/stage-13-integrations-design.md](docs/stage-13-integrations-design.md), [integrator guide](docs/integrator-guide.md) |
| AI training assistant: answers from approved materials (RAG) with citations and refusals, through Amazon Bedrock                                                                                                         | **Built and tested with a simulated model.** Bedrock has never been called, and live use stays off until real answers are reviewed | `ff64dcc`, [docs/stage-14.8-verification-report.md](docs/stage-14.8-verification-report.md)                                                                            |
| In-app reminders (expiring certificates, cohorts ending)                                                                                                                                                                 | **Built and tested**, not deployed                                                                                                 | `5a0fd0b`                                                                                                                                                              |
| n8n automation: Automation API, overdue notices, scheduled reports, outgoing signed webhooks, 10 workflows                                                                                                               | **Local only**. Workflows are committed but inactive, and e-mail uses a fake sender. Off by default (`AUTOMATION_FEATURES`)        | `fca5762`, `257aea3`, [docs/stage-15.10-verification-report.md](docs/stage-15.10-verification-report.md)                                                               |
| n8n hosting on AWS, real e-mail (SES)                                                                                                                                                                                    | **Not started**                                                                                                                    | [docs/progress-report.md](docs/progress-report.md)                                                                                                                     |
| Monitoring (Datadog, Sentry, CloudWatch alarms), CloudTrail set-up, content security policy, final security review                                                                                                       | **Not started.** Logs are structured JSON (Pino) with secret redaction and go to CloudWatch Logs                                   | [docs/stage-14-16-preparation.md](docs/stage-14-16-preparation.md)                                                                                                     |

**What runs on AWS today.** A dev environment in `ap-southeast-2` runs the Stage 12 version of
the app (image `app-v8`, database at migration 0047). It has one ECS Fargate task behind
CloudFront and an Application Load Balancer, with RDS PostgreSQL 17, Cognito, an S3 file
bucket with signed CloudFront links, and the export and file-processing Lambdas. Stages 13–15
are not deployed yet. The `migrate-v9` image for the next release has been built, scanned and
pushed to ECR, and each deployment step is approved separately.

This is a **dev environment, not a production service**: no real users or data, no monitoring
alarms yet, and the remaining hardening is listed in
[Known limitations](#known-limitations-and-production-considerations).

## Architecture

```
                 Browser (React 19, Next.js App Router pages, Server Actions)
                                   │ HTTPS
                          Amazon CloudFront ──► S3 (files, exports; signed links only)
                                   │
                    Application Load Balancer
                                   │
               ECS Fargate: Next.js 16 server (Node.js 24)
        ┌──────────────┬───────────┴─────────┬──────────────────────┐
        │              │                     │                      │
  Amazon Cognito  RDS PostgreSQL 17     Secrets Manager        Convex (optional,
  (sign-in, PKCE) (source of truth,     (database and          derived progress
                   forced RLS)           app secrets)           snapshots only)

  Lambdas: file processor (S3 events), export worker (EventBridge, every minute)
  ── written as code, not deployed yet ──
  API Gateway HTTP API ─► Lambda authorizer ─► integration API / webhook intake
        └─► DynamoDB (idempotency, rate limits) ─► event processor ─► PostgreSQL
  Reminder Lambda (EventBridge), assistant reader Lambda (Bedrock), n8n ─► Automation API
```

- **One codebase, two halves.** React pages and Server Actions run in the Next.js App Router,
  and all business logic lives in server-only modules in [src/server/](src/server/). The same
  service functions serve the pages, the versioned JSON API ([src/app/api/v1/](src/app/api/v1/))
  and the Lambdas, so the rules are written once.
- **PostgreSQL is the single source of truth.** Course completion, eligibility and
  certificate state are worked out in the database. Convex, DynamoDB and n8n hold only derived
  or operational data, so none of them can make an official decision.
- **Infrastructure as code.** Everything on AWS is AWS CDK (TypeScript) in [infra/](infra/),
  split into separate stacks (Auth, App, Integrations, Reminders) so each can be deployed and
  rolled back on its own. The infrastructure has its own tests, and CI synthesizes it offline.

## Tech stack and status

| Technology                                    | What it is used for                                                                                              | Status                                                      |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Next.js 16 (App Router), React 19, TypeScript | Whole web app: 44 pages, 41 route handlers, Server Actions                                                       | Live on AWS                                                 |
| Tailwind CSS 4                                | User interface                                                                                                   | Live on AWS                                                 |
| PostgreSQL 17, Drizzle ORM, node-postgres     | 51 tables, 62 migrations (0000–0061), forced RLS, trusted `SECURITY DEFINER` functions, separate database roles  | Live on AWS (database at 0047; later migrations not yet)    |
| Amazon Cognito                                | Managed Login, OAuth 2.0 code flow with PKCE, a machine-to-machine client for the external API                   | Sign-in live; machine client written as code                |
| Amazon ECS Fargate, ECR, ALB, CloudFront      | Container hosting, image registry, HTTPS                                                                         | Live on AWS (rollback-safe ECR rules written, not yet live) |
| Amazon RDS                                    | PostgreSQL 17 in private subnets, verified TLS; deletion protection and snapshot-on-delete written, not yet live | Live on AWS                                                 |
| Amazon S3                                     | Learning materials, certificate PDFs, report exports; private bucket, signed CloudFront links                    | Live on AWS                                                 |
| AWS Lambda, EventBridge                       | File processor, export worker (live); certificate expiry, reminders, integrations, assistant reader              | Partly live; the rest written as code                       |
| API Gateway (HTTP API), DynamoDB, KMS         | External API, webhook intake, idempotency keys, encrypted signing secrets                                        | Written as code, tested, not deployed                       |
| AWS Secrets Manager                           | Database credentials, session keys, file-signing key                                                             | Live on AWS                                                 |
| Amazon Bedrock                                | AI training assistant (Claude through an Australian inference profile)                                           | Simulated model in tests only; never called                 |
| Convex                                        | Real-time cohort progress snapshots (no names or e-mails stored)                                                 | Built and tested; not set up on AWS                         |
| n8n (self-hosted)                             | Reminders, overdue notices, scheduled reports, webhook delivery                                                  | Local only                                                  |
| Pino                                          | Structured JSON logs with secret and e-mail redaction, request IDs                                               | Live on AWS (CloudWatch Logs)                               |
| Datadog, Sentry                               | Monitoring and error tracking                                                                                    | **Not implemented**                                         |
| AWS CloudTrail                                | Default account event history used as evidence during deployment work; no trail is set up in code                | **Not configured**                                          |
| Vitest, GitHub Actions, Docker                | Unit, database and infrastructure tests; CI with a PostgreSQL 17 service; multi-stage images                     | In use                                                      |

## Key engineering decisions

1. **Tenant isolation in three layers.** Every request goes through an application permission
   check, explicit `organization_id` filters, and PostgreSQL row-level security. The app's
   database role cannot bypass RLS. If no tenant context is set, nothing is visible.
   [Multi-tenancy and access control](#multi-tenancy-and-access-control).
2. **The database owns compliance decisions.** Course completion, assessment results,
   eligibility and certificate state are worked out by trusted database functions, so a bug in one page or API
   cannot issue a certificate the rules don't allow.
3. **Append-only evidence.** Completions and certificates are revoked, not deleted, and who did
   it is recorded. Marked assessments are kept. Members who leave keep their history, and each
   sensitive action writes an audit event.
4. **Secure integrations.** External calls are signed with HMAC, protected against replays and
   made idempotent through DynamoDB. Signing secrets are encrypted with KMS, and outgoing
   webhooks are blocked from private addresses.
5. **AI with guardrails.** The assistant answers only from materials that staff have approved,
   cites page or slide, refuses unsupported or clinical questions, screens questions for
   personal data, and is off by default.
6. **Safe deployments.** Migrations run as a separate ECS task in stages. Images are built
   from a clean worktree at an approved commit and scanned with Trivy, and ECR rules (written,
   not yet deployed) keep rollback images from expiring. A CloudFormation change set is checked for database replacement before any change.

## Engineering evidence

- **67 commits** from 2026-11-27 to 2026-12-20, each a reviewed stage or step (`git log`).
- **217 test files.** The last full run had **213 files and 4,526 tests, 0 failed**
  (2026-12-19). The CDK infrastructure has 114 tests of its own. Tests cover cross-tenant
  isolation, RLS, permission guards on every route, and concurrency.
- **Deliberate-break testing.** For example, 73 of 73 database security breaks were caught in
  Stage 14, and 11 of 11 tampered n8n workflows were rejected in Stage 15.
- **CI** ([ci.yml](.github/workflows/ci.yml)): format, lint, type check, migration drift and
  append-only check, all tests against PostgreSQL 17, a guard that fails if any test was
  skipped, production build and health check, infrastructure tests and offline `cdk synth`,
  and a Docker build. The latest run on `fd17334` passed.
- **Security scanning.** Release images are scanned with pinned Trivy before they are
  published. Findings without a fix are recorded, not hidden.
- **Documentation.** Each stage has a design, implementation report and verification report
  in [docs/](docs/). There is also a step-by-step [deployment guide](docs/DEPLOYMENT.md), an
  [integration runbook](docs/integration-runbook.md) whose recovery steps were rehearsed on
  AWS, and [user guides](docs/user-guides/).

## Project structure

```
src/
  app/                 Pages and route handlers (frontend + backend endpoints)
    auth/              /auth/login, /auth/callback, /auth/logout, /auth/error
    dashboard/         Protected: signed-in home (your organizations + pending invitations)
    profile/           Protected: view profile, edit full name (Server Action)
    orgs/              /orgs (organization picker), /orgs/new (create an organization)
    org/[slug]/        Tenant pages: dashboard, members, staff, settings, programs, cohorts,
                       courses, assessment requests, certificates, reports, notifications
                       (staff); my-training, my-progress, my-assessments, my-certificates,
                       my-report (learners)
    verify/            Public certificate verification: /verify and /verify/<code> (no sign-in)
    admin/             /admin (Platform Admin only)
    access/            "Access denied" and "Organization suspended" pages
    api/health/        GET /api/health (liveness), GET /api/health/ready (database readiness)
    api/files/         Local-development file storage links (signed, short-lived)
    api/v1/            Versioned JSON API (see "API" below)
  lambda/              AWS Lambda handlers: file processing and report exports (deployed); certificate
                       expiry, reminders, integrations, automation API, assistant reader (not deployed)
  components/          Reusable UI (header, organization list, invitations)
  lib/env.ts           Public settings (NEXT_PUBLIC_*), validated with zod
  server/              Server-only code (never sent to the browser)
    env.ts             Server settings and secrets, validated with zod
    errors.ts          Shared error types and the database-error translator
    log/               Structured JSON logging (Pino), secret redaction, request IDs
    api/               apiRoute() wrapper for /api/v1 route handlers
    auth/              Sessions, cookies, OIDC client, token refresh, redirects
    db/                Drizzle schema, connection pool, withDbContext() (RLS context)
    authz/             Permission matrix, requireOrgPermission(), requirePlatformAdmin()
    orgs/              Organizations, members, invitations
    admin/             Platform Admin operations
    users/             User sync at sign-in, "who am I" (getMe)
    training/          Programs, cohorts, enrollments, materials, automatic completion,
                       progress, trainer assessments, notifications, eligibility,
                       certificates (issue, PDF, verify, expiry, revoke, register)
    storage/           File storage: "local" (development) or "s3" (AWS)
    realtime/          Live cohort progress (optional, Convex)
    exports/           Reports, CSV/PDF exports, evidence packs (export worker)
    integrations/      External API, signed webhooks, event processing (not deployed)
    assistant/         AI training assistant (simulated model; not deployed)
    reminders/         In-app reminders (not deployed)
    automation/        Automation API for n8n (local only, off by default)
    rate-limit.ts      In-memory, per-process request limits (verification, downloads)
  proxy.ts             "Door guard" for protected routes
convex/                Convex functions for live progress (optional)
drizzle/               SQL migrations 0000-0061 (tables generated; RLS, guards and trusted
                       functions hand-written)
scripts/db/            Database setup, checks, deploy-time migration and Platform Admin scripts
scripts/ci/            CI guard: fails if any test was skipped
tests/                 Vitest unit + integration tests (synthetic data, mocked Cognito)
infra/                 AWS CDK app: Cognito + Secrets Manager (auth stack); VPC, RDS, ECR, ECS
                       Fargate, load balancer and CloudFront (app stack)
docs/                  Deployment guide, design, stage reports, manual testing guides
```

## Authentication

### How it works

CredentialTrack uses the **OAuth 2.0 authorization code flow with PKCE**. Users type their
password only on Cognito's hosted pages, never on ours.

```
Browser            Next.js server                         Amazon Cognito
   │  GET /dashboard     │                                       │
   │────────────────────►│ proxy.ts: no session → /auth/login    │
   │  GET /auth/login    │                                       │
   │────────────────────►│ create state + nonce + PKCE verifier  │
   │◄────────────────────│ (encrypted 10-min cookie) → redirect  │
   │  sign up / sign in / verify email / reset password          │
   │────────────────────────────────────────────────────────────►│
   │◄──────────────── redirect /auth/callback?code&state ────────│
   │────────────────────►│ check state ─ code + secret + PKCE ──►│
   │                     │◄──────────── ID, access, refresh token│
   │                     │ verify ID token (signature, iss, aud, │
   │                     │ exp, nonce) → encrypted session cookie│
   │◄────────────────────│ redirect to original page             │
```

| Feature                               | Where                                                                           |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| Sign up / sign in                     | Cognito Managed Login (via `/auth/login`, `?screen=signup` for sign-up)         |
| Email verification, password recovery | Cognito Managed Login                                                           |
| Session                               | Encrypted `ct_session` cookie, 7 days, renewed silently every hour              |
| Protected routes                      | `src/proxy.ts` (`/dashboard`, `/profile`) + `requireSession()` in pages/actions |
| Sign out                              | `POST /auth/logout`: revoke refresh token, delete cookie, Cognito logout        |
| Profile                               | `/profile`: update full name with the user's own access token                   |

### Security measures

- **No passwords on our servers**: Cognito hosts all credential pages.
- **PKCE, state and nonce** on every sign-in; the ID token signature is verified against
  Cognito's public keys, as well as issuer, audience, expiry and nonce.
- **Session cookie**: AES-256-GCM encrypted (unreadable and tamper-proof), `HttpOnly`,
  `SameSite=Lax`, `Secure` + `__Host-` prefix on HTTPS. Tokens never reach browser JavaScript.
- **Defense in depth**: the proxy guards routes; every protected page and Server Action
  re-checks the session.
- **Open-redirect protection**: `returnTo` only accepts same-site paths.
- **CSRF**: sign-out is POST-only with an Origin check; Server Actions are Origin-checked by Next.js.
- **Security headers**: framing blocked (`frame-ancestors 'none'`), `nosniff`, strict referrer
  policy, HSTS on HTTPS.
- **Secrets**: server-only (`src/server/env.ts`, no `NEXT_PUBLIC_` prefix), stored in AWS
  Secrets Manager, never logged or committed. Users can only write the `email` and `name`
  attributes in Cognito.

To protect a new section, add it to `config.matcher` in `src/proxy.ts` **and** call
`requireSession()` in its pages and actions.

## Multi-tenancy and access control

### How tenants are isolated

Each **organization** (a training provider) is a tenant. Every tenant-owned table has an
`organization_id`. Access is checked in **three independent layers**:

1. **Application checks** - every organization page and action calls
   `requireOrgPermission(slug, permission)` (or `checkOrgPermission` in Server Actions). It
   verifies the session, looks up the user's **active membership** in the organization from
   the URL, rejects suspended organizations and checks the role's permission.
2. **Explicit filters** - every query filters by `organization_id` (and user id) itself.
3. **PostgreSQL row-level security (RLS)** - every query runs through `withDbContext()`, which
   opens a transaction and sets `app.user_id` / `app.org_id` (transaction-local, so they never
   leak to the next request). Policies on all five tables decide which rows are visible or
   writable. **If no context is set, nothing is visible** (fails closed).

| Situation                                            | Result                             |
| ---------------------------------------------------- | ---------------------------------- |
| Not signed in / old session without a database id    | Redirect to sign-in                |
| Organization does not exist, or you are not a member | 404 (indistinguishable on purpose) |
| Member of a suspended organization                   | "Organization suspended" page      |
| Member whose role lacks the permission               | "Access denied" page               |

### Database roles

| Role                    | Purpose                                                                                                           | Notes                                                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `credentialtrack_app`   | The **only** role the app and the database tests use                                                              | Not a superuser, `NOBYPASSRLS`, cannot create/alter tables or switch roles; can update only specific columns |
| `credentialtrack_owner` | Owns the schema; runs migrations                                                                                  | Credentials only in `.env.db`; RLS is forced, so it sees no tenant rows                                      |
| `credentialtrack_rls`   | Cannot log in; owns small `SECURITY DEFINER` helpers used by RLS policies (e.g. "is the user an owner of org X?") | Needed to avoid policy recursion; helpers return only booleans/ids                                           |

The app refuses to start if `DATABASE_URL` uses the owner or a superuser account.
`npm run db:check` proves the app role's restrictions against the running database.

### Organization roles and permissions

Defined in one place: [`src/server/authz/permissions.ts`](src/server/authz/permissions.ts).
This table shows the permissions of the live version (`509a5ec`). Later stages add permissions
for integrations and the AI assistant, which are not deployed.

| Permission                                                         | owner | admin | coordinator | assessor | learner |
| ------------------------------------------------------------------ | :---: | :---: | :---------: | :------: | :-----: |
| View organization                                                  |  ✅   |  ✅   |     ✅      |    ✅    |   ✅    |
| Update organization                                                |  ✅   |  ✅   |             |          |         |
| View members                                                       |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Manage members (invite, change role, remove)                       |  ✅   |  ✅   |             |          |         |
| Manage owners (grant, change, remove the owner role)               |  ✅   |       |             |          |         |
| View programs and cohorts                                          |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Create and edit programs and cohorts                               |  ✅   |  ✅   |     ✅      |          |         |
| View all enrollments                                               |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Enrol, withdraw and complete learners                              |  ✅   |  ✅   |     ✅      |          |         |
| Write and mark assessments, mark practical sessions                |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Issue and revoke certificates                                      |  ✅   |  ✅   |     ✅      |          |         |
| View reports and create exports                                    |  ✅   |  ✅   |     ✅      |          |         |
| Own records: training, progress, assessments, certificates, report |       |       |             |          |   ✅    |

Assessors write and mark assessments, and mark practical sessions, only for cohorts they train
(or for programs where they are the program's assessor).

Learners see a cohort and its program only through an **active or completed** enrollment made
during their **current** membership (withdrawn enrollments, and anything from an earlier
membership, never give access). They cannot enrol themselves. The training rules are enforced by
the application **and** by row-level security; tests derive the expected database behavior from
`permissions.ts`.

Rules enforced by the application **and** by database guard triggers:

- Only owners can give, change or remove the owner role, or invite/revoke owner invitations.
- Nobody can change or remove their own membership on the members page.
- Every organization always keeps **at least one active owner**. Owner changes are serialized
  per organization, so two owners demoting each other at the same moment cannot leave zero.
- Any signed-in user can create an organization and becomes its first owner.
- Learners see only their own membership, not other members.

### Invitations

- Owners and admins invite by **email for an exact role**; invitations expire after **14 days**
  (the database allows at most 30). No email is sent - the person sees the invitation under
  "Pending invitations" after signing in and clicks **Accept**.
- An invitation can be accepted only by a signed-in user whose **Cognito-verified** email
  matches it. Unverified emails are never stored, so they can never match.
- Expired, revoked, already accepted, or someone else's invitations cannot be accepted;
  accepting always uses the invited role and closes the invitation.
- Invitations to suspended organizations are not offered.

### Platform Admin

- Decided **only** by `users.is_platform_admin` in the database, read fresh on every request
  (never from the session or Cognito). PostgreSQL's RLS reads the same flag.
- `/admin` lists all organizations, creates an organization for a provider (with an **owner
  invitation** for the provider's email - the admin does **not** become a member), suspends and
  reactivates organizations, and shows read-only member lists. Viewing a member list is
  recorded in that organization's audit log.
- Platform Admins cannot open organization pages (no membership) and there is no UI to read
  tenant data. Normal users get a 404 at `/admin`.
- **The database enforces the same limits (least privilege).** A Platform Admin can only: see
  organization rows and member _counts_; see the members of one organization at a time (in that
  organization's context); create the provider's first owner invitation for an organization it
  created with no members yet; see the invitations it created; change an organization's
  _status_ (not its name or URL); and write the five admin audit event types. It cannot join
  organizations, change or remove members, read or revoke a tenant's invitations, read any audit
  log, or delete organizations. The owner-protection guard does not treat it as an owner.
- The flag can only be changed with the CLI (database administrator credentials from `.env.db`;
  the person must have signed in once with a verified email):

```bash
npm run admin:grant  -- --email person@example.com
npm run admin:revoke -- --email person@example.com
```

### Organization portal and settings

`/org/{slug}/dashboard` is the organization portal home: its navigation shows only the sections
your role may use (each page still checks permissions on the server). **Settings**
(`/org/{slug}/settings`) lets **owners and admins** change the organization name, contact email
and contact phone; everyone else gets "access denied". The URL (slug) can **never** change - the
app's database role has no permission to update it. Changes are audited as
`organization.updated` (changed field names only). A Platform Admin can suspend an organization
but cannot change its name or contact details.

### Staff

`/org/{slug}/staff` lists the organization's **staff** (owners, admins, coordinators and
assessors) with name, email, role and status; learners are not shown there (they appear under
**All members**). Owners, admins, coordinators and assessors can open it; learners get "access
denied". Only **owners and admins** can invite staff, change roles and remove staff, using the
same Server Actions and rules as the members page: only an owner can invite, change or remove an
owner, nobody changes their own membership, and every action re-checks permission on the server.

### Training screens

Server-rendered pages with Server Actions, built on the shared training services (every rule stays
there and in the database). Each action re-checks the same permission the API uses
(`src/server/training/ui-permissions.ts`).

| Page                                           | Who                          | What                                                                                                                           |
| ---------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `/org/{slug}/programs`                         | staff                        | List programs (owners, admins and coordinators create them); assessors see **My cohorts (trainer)**                            |
| `/org/{slug}/programs/{id}`                    | staff                        | Courses, credential requirements, certificate settings, program assessor, cohorts; edit, archive or unarchive                  |
| `/org/{slug}/courses/{id}`                     | staff                        | Modules, learning materials (upload, replace, archive), **Practical session** setting                                          |
| `/org/{slug}/cohorts/{id}`                     | staff                        | Trainers, enrollments (enrol, complete, withdraw); edit the cohort and its status (planned → active → completed, or cancelled) |
| `/org/{slug}/cohorts/{id}/progress`            | staff                        | Cohort summary, requirements and each learner's progress                                                                       |
| `/org/{slug}/enrollments/{id}/progress`        | staff                        | One learner: progress, eligibility, completion history, practical sessions, assessments, certificate, evidence pack            |
| `/org/{slug}/assessment-requests` and `/{id}`  | staff who assess             | Tabs **To do**, **Waiting for answers**, **Marked**; write the questions, mark the answers                                     |
| `/org/{slug}/certificates` and `/{id}`         | owners, admins, coordinators | Certificate register with filters; detail, PDF, revocation                                                                     |
| `/org/{slug}/reports` and `/reports/exports`   | owners, admins, coordinators | Reports, CSV/PDF exports, **My exports** (downloads only for the requester)                                                    |
| `/org/{slug}/notifications`                    | everyone                     | In-app notifications (also the bell in the header)                                                                             |
| `/org/{slug}/my-training` and `/programs/{id}` | learners                     | Own programs, courses in order, materials (open, **Mark as done**, watch video), **Ask for assessment**                        |
| `/org/{slug}/my-assessments/{id}`              | learners                     | Answer the questions, see the result                                                                                           |
| `/org/{slug}/my-progress`                      | learners                     | Own progress, completion history and eligibility                                                                               |
| `/org/{slug}/my-certificates`                  | learners                     | Own certificates and PDF download                                                                                              |
| `/org/{slug}/my-report`                        | learners                     | Own report and evidence packs                                                                                                  |

Refusals from the services and database guards are shown as friendly messages.

### Courses and modules (Stage 7.4)

A program contains ordered **courses**; a course contains ordered **modules** (migration
`0011_courses_modules`). Staff view them on the program page and `/org/{slug}/courses/{id}`;
owners, admins and coordinators (`programs:manage`) create, edit, reorder (↑/↓) and archive or
unarchive them. Learners see the courses of their own programs, in order, on **My training**.

- Never deleted (no DELETE privilege); the organization and parent can never change.
- Two-column foreign keys: a course/module can only belong to a program/course of the same
  organization - the database refuses anything else.
- Archived program: no new or unarchived courses. Archived course: no new or unarchived modules
  (service check + `app.courses_guard` / `app.modules_guard`).
- Positions are unique per parent (deferrable constraint). A reorder locks the parent and all
  its children (lock order program → course → module) and must list every item exactly once.
- Audited: `course.*` / `module.*` created, updated, archived, unarchived, reordered.

### Credential requirements (Stage 7.5)

On the program page, owners, admins and coordinators see and configure what a learner must
achieve to earn the program's credential. **Every active course** of the program and **the
trainer's assessment** are required automatically; **single modules** can be required by hand.
Learners see their requirements and progress on their own pages.

Older requirement types (minimum approved training hours, minimum duration, criteria-based
assessments) were retired in Stage 12.12 / 13. Their rows stay in the database as archived
history and are never evaluated.

- Foreign keys guarantee a required course belongs to that program and a required module to
  that course (and the same organization).
- Only active courses/modules (of an active program) can be required; a course or module in use
  by an active requirement cannot be archived until the requirement is removed.
- Removing a requirement keeps it as history (status `archived`); it can be added again.
- Audited: `requirement.created`, `requirement.updated`, `requirement.removed`.

### Trainer assignments (Stage 7.6)

On the cohort page, owners, admins and coordinators assign **trainers** to a cohort (migration
`0013_cohort_trainers`). Trainer duties reuse the **assessor** role for now; the allowed roles
live in one place (`TRAINER_ROLES` and `app.is_trainer_role`) so a dedicated role can be added
later. Assessors see their assigned cohorts under **My cohorts** on the Programs page.

- Only active assessors of the same organization, only planned or active cohorts (service check
  - `app.cohort_trainers_guard`; foreign keys to the cohort and to the membership).
- Changing a trainer's role or disabling their membership ends their assignments automatically
  (audited `trainer.removed`, reason `role_changed`); removing the member deletes them.
- Removing an assignment keeps it as history; the person can be assigned again.
- Audited: `trainer.assigned`, `trainer.removed`.

### Suspended organizations

Suspending changes only the organization's status. Its members are blocked from all of its pages
and actions (they see "Organization suspended"), its invitations are not offered, and **all data
is kept**. Reactivating restores access. Only a Platform Admin can suspend or reactivate.

This is enforced **twice**: by `requireOrgPermission` in the application, and by PostgreSQL
itself. All membership-based RLS checks require the organization to be active, so members of a
suspended organization can see only the organization row (to show the "suspended" message) and
their own membership - no other members, invitations or audit events - and can change nothing.
Invitations to a suspended organization can be neither seen nor accepted.

### Audit events

Recorded in the same transaction as the change: `organization.created`,
`organization.suspended`, `organization.reactivated`, `invitation.created`,
`invitation.revoked`, `invitation.accepted`, `membership.role_changed` (from/to),
`membership.removed` and `admin.members_viewed`. The application can only add events, never
change or delete them.

Later stages add training events, written by the database functions in the same transaction:
`trainer.assigned`, `trainer.removed`, `assessment.requested`, `assessment.questions_sent`,
`assessment.answers_submitted`, `assessment.marked` (never the questions, answers or feedback),
`certificate.issued`, `certificate.document_created`, `certificate.downloaded`,
`certificate.download_denied`, `certificate.expiring_soon`, `certificate.expired` and
`certificate.revoked`. Certificate events never contain verification codes or revocation
reasons. Events of the retired hours and criteria-assessment features stay in the log as
history.

## Features added in Stages 8–13

Every rule below is enforced in PostgreSQL (forced row-level security plus `SECURITY DEFINER`
functions owned by the restricted `credentialtrack_rls` role with `search_path = pg_catalog`).
Pages and API endpoints check the **same** permission (`src/server/training/ui-permissions.ts`).

| Area                                 | What it does                                                                                                                                                                                                                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live progress (8)                    | Optional live cohort progress through Convex. The server publishes snapshots; browsers never talk to Convex directly. Off when `CONVEX_URL` is unset.                                                                                                     |
| Learning materials (9, 12)           | Upload, check, open, replace and archive files and MP4 videos per course or module. Storage is `local` (development) or `s3` with signed CloudFront links (AWS).                                                                                          |
| Automatic completion (12)            | A course completes when every material is done (file opened and **Mark as done**, video watched to the end). Practical courses are completed by the trainer or staff. Completions can be revoked and are kept as history.                                 |
| Assessments (13)                     | Trainer assessments: when every course is complete the learner asks; the trainer writes questions with marks and the passing marks; the learner answers; the trainer marks. A pass issues the certificate. In-app notifications.                          |
| Requirements (13)                    | Every course of a program is required automatically, plus the trainer's assessment; single modules can be added. Retired requirement types are kept as history only. Programs store a certificate title and validity.                                     |
| Eligibility (11.5)                   | `app.evaluate_eligibility` gives one verdict per enrollment from the database; the page shows the database verdict.                                                                                                                                       |
| Certificates (11.6, 13)              | Issued **automatically** when the learner passes the trainer's assessment. Staff (owners, admins, coordinators) can also issue to an eligible learner who has none. The database re-checks eligibility under locks; one valid certificate per enrollment. |
| PDF and verification (11.7)          | The PDF is created on first download (pdf-lib) and stored privately. Anyone can check a certificate at `/verify` with the code printed on the PDF; the page shows only what is needed (holder, organization, title, state, dates).                        |
| Expiry (11.8)                        | Valid / expiring (30 / 60 / 90 days) / expired is calculated live with the database clock. A Lambda handler flags thresholds and writes audit events; it is **not scheduled yet** (not deployed).                                                         |
| Revocation (11.9)                    | Managers revoke with a private reason (5–500 characters). Revocation is permanent. The public page shows "revoked" and the date, never the reason.                                                                                                        |
| Register and My certificates (11.10) | Staff register with filters, sorting and database paging; certificate detail and history; learners see their own certificates at `/org/{slug}/my-certificates`.                                                                                           |

Who may do what with certificates:

| Action                            | Owner / admin / coordinator | Assessor | Learner          | Public             |
| --------------------------------- | --------------------------- | -------- | ---------------- | ------------------ |
| Issue, revoke, register, detail   | Yes                         | No       | No               | No                 |
| Download PDF                      | Any certificate             | No       | Own, not revoked | No                 |
| My certificates                   | No                          | No       | Own only         | No                 |
| Verify by code (`/verify/{code}`) | Yes                         | Yes      | Yes              | Yes (rate-limited) |

## API

JSON endpoints live under `/api/v1`. Each one is a few lines in `src/app/api/v1/**/route.ts` built
with `apiRoute()` (`src/server/api/handler.ts`); the business logic lives in `src/server` services,
which Server Actions can use too.

**Responses**

```jsonc
// success
{ "data": { ... } }
// error (no stack traces, SQL or internal details - ever)
{ "error": { "code": "NOT_FOUND", "message": "Organization not found.", "requestId": "..." } }
// validation error: also "fieldErrors": { "org": "Invalid organization." }
```

| Code                | Status | Meaning                                                       |
| ------------------- | ------ | ------------------------------------------------------------- |
| `VALIDATION_FAILED` | 400    | Invalid query, parameters or body (unknown fields rejected)   |
| `UNAUTHENTICATED`   | 401    | Not signed in, session expired, or renewal refused            |
| `FORBIDDEN`         | 403    | Role lacks the permission, organization suspended, cross-site |
| `NOT_FOUND`         | 404    | Not found - including organizations you are not a member of   |
| `CONFLICT`          | 409    | Duplicate, or changed by someone else at the same time        |
| `RULE_VIOLATION`    | 422    | A business rule refused the change                            |
| `INTERNAL`          | 500    | Unexpected error (details only in the server log)             |

Every response has an `x-request-id` header (also in error bodies) that matches the server log
lines for that request, and `Cache-Control: no-store`.

**What `apiRoute()` does for every request**

1. Request ID (a safe incoming `x-request-id` is reused, otherwise a new one is created).
2. Same-origin check for `POST`/`PUT`/`PATCH`/`DELETE` (CSRF protection).
3. Session: reads the encrypted session cookie and renews the access token silently when it is
   about to expire (the renewed cookie is sent on success **and** error responses). Problems give
   a JSON 401 and, if renewal was refused, delete the cookie - API requests are never redirected.
4. Zod validation of route parameters, query and JSON body (`application/json`, max 64 KB).
5. Organization context (optional): the same Stage 5 check as the pages - active membership,
   organization not suspended, role has the permission. Platform Admins get no exception.
6. The handler; services use `withDbContext()` so row-level security applies to every query.
7. One log line per request (method, route, status, duration, user/org ids) - never cookies,
   tokens, session contents, request bodies or query values.

### `GET /api/v1/me`

The signed-in user and their organizations. `?org=<slug>` also returns that organization as
`activeOrganization` (404 if you are not an active member, 403 if it is suspended).

```json
{
  "data": {
    "user": { "id": "…", "email": "priya@example.com", "name": "Priya", "isPlatformAdmin": false },
    "organizations": [
      {
        "id": "…",
        "slug": "northwind",
        "name": "Northwind Training",
        "status": "active",
        "role": "coordinator",
        "permissions": ["org:view", "members:view", "programs:manage", "…"]
      }
    ],
    "activeOrganization": null
  }
}
```

User details are read fresh from the database. Suspended organizations are listed with no
permissions. `isPlatformAdmin` is information for the UI only; it grants nothing by itself.

### Programs and cohorts

A **program** is a course an organization offers; a **cohort** is one run of it (for example
"March 2027 intake"). The organization in the URL is verified like every organization page
(active membership, organization not suspended, role has the permission) and only its
database id is used afterwards. Another organization's program or cohort id answers **404**,
exactly like an id that does not exist.

| Method and path                                         | Permission        | Notes                                                |
| ------------------------------------------------------- | ----------------- | ---------------------------------------------------- |
| `GET /api/v1/orgs/{slug}/programs`                      | `programs:view`   | `?status=active` (default), `archived` or `all`      |
| `POST /api/v1/orgs/{slug}/programs`                     | `programs:manage` | `{ name, code?, description? }` -> 201               |
| `GET /api/v1/orgs/{slug}/programs/{programId}`          | `programs:view`   |                                                      |
| `PATCH /api/v1/orgs/{slug}/programs/{programId}`        | `programs:manage` | Any of the fields; `status: "archived"` / `"active"` |
| `GET /api/v1/orgs/{slug}/programs/{programId}/cohorts`  | `cohorts:view`    | Sorted by start date                                 |
| `POST /api/v1/orgs/{slug}/programs/{programId}/cohorts` | `cohorts:manage`  | `{ name, startDate, endDate, status? }` -> 201       |
| `GET /api/v1/orgs/{slug}/cohorts/{cohortId}`            | `cohorts:view`    |                                                      |
| `PATCH /api/v1/orgs/{slug}/cohorts/{cohortId}`          | `cohorts:manage`  | name, dates, status                                  |

Rules (checked by the service for clear messages, and again by PostgreSQL):

- Program names are unique per organization and cohort names unique per program, ignoring
  letter case; program codes (optional) are unique per organization. Duplicates answer 409.
- Dates are `YYYY-MM-DD`; a cohort's end date cannot be before its start date.
- Cohort status: a new cohort starts as `planned` or `active`; `planned` -> `active` or
  `cancelled`; `active` -> `completed` or `cancelled`. **Completed and cancelled cohorts are
  frozen** (no further changes). Other changes answer 422.
- Nothing is deleted: programs are archived (and can be unarchived), cohorts are cancelled. An
  archived program cannot receive new cohorts (422); its existing cohorts stay available.
- A cohort's organization and program can never change. In the database a cohort references its
  program by `(organization_id, program_id)`, so it can never point at another organization's
  program.
- Audited: `program.created`, `program.updated` (changed field names only), `program.archived`,
  `program.unarchived`, `cohort.created`, `cohort.updated`, `cohort.status_changed`.
- Lists are not paginated (MVP); concurrent edits: the last write wins.

### Enrollments

An **enrollment** is a learner's place in a cohort. Rows are never deleted. To find the `userId`
to enrol, staff (`members:view`) use `GET /api/v1/orgs/{slug}/members?role=learner`, which returns
`[{ userId, name, email, role, status }]` (`role` is optional; learners get 403).

| Method and path                                                | Permission         | Notes                                                |
| -------------------------------------------------------------- | ------------------ | ---------------------------------------------------- |
| `GET /api/v1/orgs/{slug}/cohorts/{cohortId}/enrollments`       | `enrollments:view` | `?status=active\|completed\|withdrawn`; oldest first |
| `POST /api/v1/orgs/{slug}/cohorts/{cohortId}/enrollments`      | `learners:enroll`  | `{ userId }` -> 201                                  |
| `GET /api/v1/orgs/{slug}/enrollments/{enrollmentId}`           | `enrollments:view` |                                                      |
| `POST /api/v1/orgs/{slug}/enrollments/{enrollmentId}/withdraw` | `learners:enroll`  | Body `{}` or `{ "note": "..." }` (max 500)           |
| `POST /api/v1/orgs/{slug}/enrollments/{enrollmentId}/complete` | `learners:enroll`  | No body                                              |
| `GET /api/v1/orgs/{slug}/my/enrollments`                       | `records:view-own` | The learner's own history (every status)             |

Rules (checked by the service for clear messages, and again by PostgreSQL):

- Only **active members with the `learner` role** can be enrolled (non-members: 404), only into
  `planned` or `active` cohorts of programs that are not archived (422).
- At most one **active or completed** enrollment per learner per cohort (409); after a
  withdrawal the learner can be enrolled again (a new row; the old one stays as history).
- `active` -> `completed` or `withdrawn`. Completed and withdrawn enrollments are **frozen**.
- The database records who and when, and the withdrawal reason: `staff` (normal withdrawal),
  `membership_removed` or `cohort_cancelled`. The app cannot set the reason itself.
- **Automatic withdrawals** (only _active_ enrollments; _completed_ ones are never changed):
  removing a member from the organization (by any path, including leaving), and cancelling a
  cohort. Completing a cohort, changing a role or disabling a membership withdraws nothing.
- Learners whose membership was removed appear in staff views as `learner: null` with their
  `userId` (no copy of their name is stored).
- In `/my/enrollments`, `cohort` and `program` are filled in only where the learner currently has
  access (see above), otherwise `null`. The withdrawal note is shown to staff only.
- Audited: `enrollment.created`, `enrollment.completed`, `enrollment.withdrawn` (with the reason;
  never the note). Automatic withdrawals are audited by the database, with the person who removed
  the member or cancelled the cohort as the actor.

### Training hours (removed)

The training-hours feature (logging, review, approval and the approved-hours ledger) was removed
in Stage 12.12, together with its pages and API endpoints. The old entries stay in the database
as history; the app no longer reads or changes them.

### Trainer assessments (Stage 13)

There are no API endpoints for trainer assessments yet: the learner asks for an assessment on
**My training**, the trainer works on **Assessments** (`/org/{slug}/assessment-requests`) and
the learner answers on `/org/{slug}/my-assessments/{requestId}`. Every step is a Server Action
that calls a database function (`app.assessment_request_create`,
`app.assessment_request_send_questions`, `app.assessment_request_submit_answers`,
`app.assessment_request_mark`). Notifications are in-app only (`/org/{slug}/notifications`).
Who is notified of a new request (Stage 13.1, migration 0047): the **program's assessor**
(`programs.assessor_user_id`, chosen on New program or in the program page's **Assessor**
panel; only an active assessor), else the cohort's assessor trainers, else owners, admins and
coordinators. The program's assessor may assess every cohort of that program.
Marking: each answer gets 0 up to its question's marks; a total at or above the passing marks
is a pass, which issues the certificate automatically. The Stage 11.2–11.3 assessment
endpoints were removed; their tables stay as history.

### Certificates (Stage 11.10)

| Endpoint (under `/api/v1/orgs/{slug}`)        | Permission                  | Notes                                                                                                                                |
| --------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET  /certificates`                          | `certificates:issue`        | Register. Filters: `status`, `program`, `learner`, `number`, `issuedFrom/To`, `expiresFrom/To`; `sort`; `page`, `pageSize` (max 100) |
| `GET  /certificates/{certificateId}`          | `certificates:issue`        | Detail with history (action, time, who)                                                                                              |
| `POST /certificates/{certificateId}/revoke`   | `certificates:issue`        | `{ "reason": "..." }` (5–500 characters); `409` if already revoked                                                                   |
| `GET  /certificates/{certificateId}/download` | `org:view` + database check | `{ "url", "expiresAt" }` - a short-lived link; staff any certificate, learner own and not revoked                                    |
| `GET  /my/certificates`                       | `records:view-own`          | Learner: own certificates                                                                                                            |

Certificates are issued automatically on a pass, or by staff with a Server Action on the
learner's progress page (no API endpoint). Public
verification is a page, not an API: `/verify/{code}`. Responses never contain verification
codes or storage keys; the revocation reason appears only in the staff detail response.
If the database is unreachable, these endpoints answer `503` with a safe message.

### Lock order (rule for every training table)

Rows are always locked in this order, never backwards, so concurrent requests cannot deadlock:

1. membership row (member removal) -> 2. advisory lock per (organization, learner) (enrolling,
   member removal) -> 3. **cohort** -> 4. **enrollment**.

| Operation                         | Locks                                 |
| --------------------------------- | ------------------------------------- |
| Withdraw / complete an enrollment | enrollment                            |
| Remove a member                   | membership -> advisory -> enrollments |
| Cancel a cohort                   | cohort -> its enrollments             |
| Enrol a learner                   | advisory -> cohort                    |

New tables must fit into this order. Existing rows of a table whose
changes need parent locks must be changed only through definer functions that take the parent
locks first - a plain `UPDATE` locks the row before any trigger runs.

## Database migrations

The schema is defined in [`src/server/db/schema.ts`](src/server/db/schema.ts) (Drizzle).
Migrations in [`drizzle/`](drizzle/) are applied in order by the owner role and recorded in the
`drizzle.__migrations` table, so **each migration runs exactly once per database**.

### Adding or changing a table

1. Change `src/server/db/schema.ts`.
2. `npm run db:generate` creates the next `drizzle/NNNN_*.sql` plus its snapshot and journal
   entry. Review the SQL.
3. Tenant-owned tables need `organization_id NOT NULL`, **row-level security enabled and
   forced**, and policies. Write those by hand: add them to the generated migration, or create
   a custom one with `npx drizzle-kit generate --custom --name=<name>`. Follow
   [`drizzle/0002_rls.sql`](drizzle/0002_rls.sql) and
   [`drizzle/0006_suspension_and_admin_least_privilege.sql`](drizzle/0006_suspension_and_admin_least_privilege.sql).
4. Every foreign key needs an index that **starts with** its columns (PostgreSQL does not create
   one automatically). A partial index does not count.
5. `npm run db:migrate && npm run db:migrate:test`, then `npm test` and
   `npm run db:check:migrations`.
6. Commit the schema change, the migration, its snapshot and the journal together.

### Rules (enforced automatically)

| Rule                                                                                      | Enforced by                                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Migration journal and snapshots are consistent                                            | `db:check:migrations` (`drizzle-kit check`)                        |
| Every schema change has a migration (no drift)                                            | `db:check:migrations` (`drizzle-kit generate` must create nothing) |
| **Existing migrations are never edited, renamed or deleted**; fix mistakes with a new one | `db:check:migrations` (compared with `origin/main` / the PR base)  |
| Every foreign key has a covering index, or an allowlist entry with a reason               | `tests/db/schema-integrity.test.ts`                                |
| Tables with `organization_id`: RLS enabled + forced, at least one policy, NOT NULL        | `tests/db/schema-integrity.test.ts`                                |
| Indexes used by hot-path queries keep their definition                                    | `tests/db/schema-integrity.test.ts`                                |

Why append-only: a database that already ran a migration never runs it again, so editing an old
file would silently make databases differ.

The deliberate exceptions live in `FK_INDEX_ALLOWLIST` in
[`tests/db/schema-guards.ts`](tests/db/schema-guards.ts). Five foreign keys have no full index
because PostgreSQL only needs one when the referenced user or organization is deleted, which the
application never does: `organizations.created_by_user_id`, `invitations.invited_by_user_id`,
`invitations.accepted_by_user_id`, `audit_events.actor_user_id` and `invitations.organization_id`
(open invitations are covered by a partial index). Revisit them if deletion is ever added. An
allowlist entry that becomes unnecessary is reported, so the list cannot go stale.

## Database connections and health checks

### Health endpoints (public, no sign-in)

| Endpoint                | Meaning                            | Response                                                                                            |
| ----------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /api/health`       | **Liveness**: the process runs     | `200 {"status":"ok",...}`. Never touches the database (a database outage must not restart the app). |
| `GET /api/health/ready` | **Readiness**: may receive traffic | `200 {"status":"ready",...}` or `503 {"status":"unavailable",...}`                                  |

The readiness check runs `SELECT 1` on **its own short-lived connection** (never the app pool)
with a real **2-second limit**: the connection attempt, the query (cancelled by PostgreSQL via
`statement_timeout`) and the connection itself (force-closed) are all bounded, so slow checks can
never use up pool connections. Requests arriving while a check runs share it. The response never
contains hosts, users, error messages or timings; the reason (e.g. `timeout`, `ECONNREFUSED`,
`28P01`) is logged with the request ID.

### Connection pool ([`src/server/db/client.ts`](src/server/db/client.ts))

| Setting                               | Value                          | Why                                                                         |
| ------------------------------------- | ------------------------------ | --------------------------------------------------------------------------- |
| `max`                                 | 10 (`DATABASE_POOL_MAX`, 1-50) | Per server process; keep processes x max below the database limit           |
| `connectionTimeoutMillis`             | 5 s                            | Fail fast when the database is unreachable                                  |
| `idleTimeoutMillis`                   | 30 s                           | Close unused connections                                                    |
| `statement_timeout`                   | 10 s                           | A runaway query fails (500 "took too long") instead of holding a connection |
| `idle_in_transaction_session_timeout` | 15 s                           | A transaction left open is ended by PostgreSQL and its locks released       |

The timeouts apply to the app role's connections only (not to migrations). A query that truly
needs longer can raise its own limit inside its transaction (`SET LOCAL statement_timeout`).

When PostgreSQL drops a connection (restart, network problem, idle-in-transaction timeout), pg
raises an `'error'` event; every pooled connection and the pool have a listener, so this is
logged ("Database connection lost") and the connection replaced, instead of crashing the process.

### Shutdown

`next start` already shuts down gracefully: on `SIGTERM`/`SIGINT` it stops accepting
connections, waits for requests in progress, then exits, and PostgreSQL closes the connections.
There is deliberately **no custom signal handler** (closing the pool earlier would break requests
that are still finishing). `closeDb()` exists for tests and scripts. Deployment-dependent:

- **Serverless** (e.g. Vercel, AWS Lambda): no shutdown signal and one pool per instance - use a
  small `DATABASE_POOL_MAX` and a connection pooler (e.g. RDS Proxy).
- **Own Node server / `NEXT_MANUAL_SIG_HANDLE`**: drain requests first, then call `closeDb()`.
- **Docker**: the dev image runs `npm` as the main process, so `docker stop` may wait up to 10 s;
  a production image should run `node` directly (or use `init: true`).
- **Managed PostgreSQL in production**: also configure TLS (`sslmode`), TCP keepalive and
  connection recycling (failover, password rotation) - not needed for local development.

## Getting started

### Prerequisites

- Node.js 24 and npm
- AWS CLI v2 with a profile named `credentialtrack` (only needed for Cognito)
- Docker Desktop (runs the local PostgreSQL database)

### 1. Install

```bash
npm install
cp .env.example .env.local
```

### 2. Deploy the Cognito stack (first time only)

```bash
cd infra
npm install
npx cdk bootstrap --profile credentialtrack   # once per account/region
npx cdk deploy --profile credentialtrack      # creates CredentialTrack-Auth-dev
node scripts/sync-env.mjs --profile credentialtrack
cd ..
```

`sync-env.mjs` copies the stack outputs and the Secrets Manager values into `.env.local`
without printing any secret. See [`infra/README.md`](infra/README.md) for all CDK commands.

### 3. Set up the local database (first time only)

```bash
npm run db:init-env    # random passwords -> .env.db; app-role DATABASE_URL -> .env.local
npm run db:start       # PostgreSQL 17 in Docker on localhost:5433
npm run db:bootstrap   # roles credentialtrack_owner + credentialtrack_app, dev + test databases
npm run db:migrate     # apply migrations to the dev database (as the owner role)
npm run db:migrate:test # apply migrations to the test database
npm run db:check       # prove the app role is restricted (no superuser, no BYPASSRLS, RLS forced)
```

See [Database roles](#database-roles) for what each role may do. The database uses host port
**5433** so it does not clash with a locally installed PostgreSQL. Data lives in the Docker
volume `credentialtrack_pgdata` and survives restarts.

**Signing in requires the database** (each sign-in creates or updates the user's row), so run
`npm run db:start` whenever Docker Desktop has been restarted.

### 4. Run

```bash
npm run dev            # http://localhost:3000 (port 3000 must match the Cognito callback URL)
# or app + database in Docker:
npm run docker:dev
```

## Environment variables

Defined in [`.env.example`](.env.example). Real values go in `.env.local`, which is git-ignored.

| Variable                | Secret  | Description                                                            |
| ----------------------- | ------- | ---------------------------------------------------------------------- |
| `NEXT_PUBLIC_APP_NAME`  | No      | Display name (visible in the browser)                                  |
| `NEXT_PUBLIC_APP_URL`   | No      | Base URL, no trailing slash; used for the Cognito callback             |
| `COGNITO_ISSUER_URL`    | No      | Stack output `IssuerUrl`                                               |
| `COGNITO_DOMAIN_URL`    | No      | Stack output `CognitoDomainUrl`                                        |
| `COGNITO_CLIENT_ID`     | No      | Stack output `UserPoolClientId`                                        |
| `COGNITO_CLIENT_SECRET` | **Yes** | `clientSecret` in Secrets Manager `credentialtrack/<stage>/auth`       |
| `SESSION_SECRET`        | **Yes** | Cookie encryption key (≥ 32 chars), `sessionSecret` in the same secret |
| `DATABASE_URL`          | **Yes** | PostgreSQL URL for the `credentialtrack_app` role only                 |
| `DATABASE_POOL_MAX`     | No      | Optional: connections per server process (1–50, default 10)            |

Optional features (leave unset to turn them off; see the comments in `.env.example`):

| Variable                                       | Secret  | Description                                                                  |
| ---------------------------------------------- | ------- | ---------------------------------------------------------------------------- |
| `CONVEX_URL`                                   | No      | Live progress: Convex deployment URL (used by the server only)               |
| `CONVEX_SYNC_SECRET`                           | **Yes** | Live progress: shared secret, ≥ 32 characters, same value on Convex          |
| `FILE_STORAGE_DRIVER`                          | No      | `local` (development only; refused in production) or `s3`. Unset = files off |
| `FILE_STORAGE_SIGNING_SECRET`                  | **Yes** | Signs local file links (≥ 32 characters)                                     |
| `FILE_STORAGE_LOCAL_DIR`                       | No      | Local folder (default `.data/file-storage`, git-ignored)                     |
| `FILE_STORAGE_S3_BUCKET` / `_S3_REGION`        | No      | S3 mode (used on AWS)                                                        |
| `FILE_STORAGE_CLOUDFRONT_URL` / `_KEY_PAIR_ID` | No      | S3 mode: CloudFront signed-URL settings                                      |
| `FILE_STORAGE_CLOUDFRONT_PRIVATE_KEY`          | **Yes** | S3 mode: CloudFront signing key                                              |

Without file storage, learning materials and certificate PDF downloads are unavailable (a clear
"not available right now" message, status 503); everything else works. Public verification does not need file storage.

Database administration credentials (superuser, owner, test URLs) live only in `.env.db`
(template: [`.env.db.example`](.env.db.example)), which the app never reads.

All variables are validated at startup; a missing or invalid one produces a clear error
naming the variable (never its value).

## Scripts

| Command                                | What it does                                             |
| -------------------------------------- | -------------------------------------------------------- |
| `npm run dev`                          | Start the dev server                                     |
| `npm run build`                        | Production build                                         |
| `npm run lint`                         | ESLint                                                   |
| `npm run format`                       | Format all files with Prettier                           |
| `npm run format:check`                 | Check formatting (used in CI)                            |
| `npm run typecheck`                    | TypeScript type check                                    |
| `npm test`                             | Run all tests once                                       |
| `npm run test:watch`                   | Re-run tests on file changes                             |
| `npm run test:coverage`                | Tests with a coverage report                             |
| `npm run db:init-env`                  | Create `.env.db` and the app-role `DATABASE_URL` (once)  |
| `npm run db:start` / `db:stop`         | Start / stop the local PostgreSQL container              |
| `npm run db:bootstrap`                 | Create the database roles and databases (safe to repeat) |
| `npm run db:generate`                  | Create a migration from schema changes                   |
| `npm run db:migrate`                   | Apply migrations to the dev database (owner role)        |
| `npm run db:migrate:test`              | Apply migrations to the test database                    |
| `npm run db:check`                     | Verify the runtime role is restricted                    |
| `npm run db:check:migrations`          | Migration history, schema drift and append-only checks   |
| `npm run admin:grant` / `admin:revoke` | Grant / revoke Platform Admin (`-- --email ...`)         |
| `npm run docker:dev`                   | App + database in Docker                                 |

## Tests

Tests live in [`tests/`](tests/) and use **Vitest** with **synthetic users and mocked Cognito
responses**. They need no AWS access or network. They cover:

- sign-in start (PKCE, state, nonce, redirect URL), callback (code exchange, login CSRF,
  tampered or missing flow cookie, cancellation), and sign-out (revocation, CSRF);
- the proxy (redirects, tampered/expired sessions, silent token renewal);
- session encryption, cookie chunking and expiry;
- open-redirect attempts, profile validation, environment validation and security headers;
- the full permission matrix (every role × permission).

**Database integration tests** ([`tests/db/`](tests/db/)) run against the real local test
database (`credentialtrack_test`) **as the restricted `credentialtrack_app` role**. They cover
cross-organization isolation, missing context failing closed, roles and owner protection
(including concurrent owner changes), invitations and verified emails, user sync, Platform
Admin, suspended organizations and audit events. Test setup applies migrations and loads
synthetic fixtures automatically. Schema-integrity guards read PostgreSQL's catalog and fail if
a foreign key has no index, a tenant table is not protected by forced RLS, or a hot-path index
changes (see [Database migrations](#database-migrations)).

Later stages add database and service tests for materials, automatic completion, live progress,
trainer assessments, notifications, eligibility, certificate issuance, PDF and verification, expiry (including the Lambda
handler), revocation, the register and the certificate API - each checking roles, tenant
isolation and that codes, keys and reasons never leak.

```bash
npm run db:start   # the database must be running
npm test           # all tests; database tests are skipped only if .env.db is missing
```

On Windows, run Vitest from PowerShell. On a busy machine, `npx vitest run --maxWorkers=1`
avoids timeouts caused by load.

## Docker images and CDK synth (local checks only)

```bash
docker build --target dev -t credentialtrack-local:dev .
docker build --target runner --build-arg NEXT_PUBLIC_APP_URL=https://example.invalid -t credentialtrack-local:app .
docker build --target migrator -t credentialtrack-local:migrate .
cd infra && npx cdk synth --quiet   # renders CloudFormation; needs no AWS credentials, deploys nothing
```

The `runner` and `migrator` images run as a non-root user. Images are never pushed by these
commands; pushing to ECR and deploying are described in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push to `main` and on
every pull request:

1. **App**: install, format check, lint, type check, migration checks
   (`db:check:migrations`), then a **PostgreSQL 17 service container**: random per-run passwords for the owner and app roles (masked in logs),
   `db:bootstrap` (same script as local), migrations (owner role), `db:check`, all tests as
   `credentialtrack_app`, then build and the `/api/health` + `/api/health/ready` smoke test.
2. **Infrastructure**: install, type check, infrastructure tests, offline `cdk synth` (no AWS
   credentials; never deploys)
3. **Docker**: build the development image

Database tests **cannot silently skip** in CI: `REQUIRE_DATABASE_TESTS=1` makes the test setup
fail if the database is missing or unreachable, and
[`scripts/ci/assert-tests-ran.mjs`](scripts/ci/assert-tests-ran.mjs) fails the job if any test
was skipped or any `tests/db/*.test.ts` file ran no tests. CI does not use any local `.env` files.

## Known limitations and production considerations

**Not production-ready.** Nothing below is hidden behind the status table at the top.

Unfinished work:

- **Not deployed:** Stage 13 integrations (API Gateway, DynamoDB, KMS), the reminder and
  certificate-expiry schedules, the AI assistant, and n8n automation. The AWS database is at
  migration 0047, and migrations 0048–0061 are not applied there.
- **No real AI answers yet.** Bedrock model access has not been requested, and a person has
  not reviewed real answers, so the assistant stays off.
- **No real e-mail.** n8n uses a fake sender. SES production access and n8n hosting on AWS are
  not started, and all 10 workflows are inactive.
- **Stage 16 is not started:** content security policy, CloudWatch alarms and a cost alarm,
  Datadog/Sentry, a CloudTrail trail, multi-factor sign-in for administrators, incident and
  restore runbooks, and a full security review.
- **Database protection and ECR rollback rules** are pushed as code but not yet deployed. Dev
  backups are kept for 1 day; the change to 7 days is a separate step.

Known weaknesses:

- **Dependencies.** `convex` pulls in a `ws` version with a high advisory. Release images
  still contain base-image findings with no available fix, and these are recorded in the scan
  reports.
- **Request limits are in memory, per process** (public verification, downloads, uploads).
  With several app instances each has its own limit, and limits reset on restart.
- **Certificates:** PDFs print Western European characters only (others become "?"), and
  issuing has no API endpoint.
- **Platform Admins** can see every organization's name, URL and status, and the members of an
  organization they open. Each member-list view is audited. Granting or revoking Platform Admin
  is not in the audit log, because the log is per organization.
- **No rate limiting** on organization creation or invitations. Organization URLs are unique,
  so trying a taken slug reveals that it exists.
- **Deleting an organization would delete its audit events** (cascade). There is no delete
  feature; add soft deletion before building one.
- **Manual browser checks** are recorded per stage in [docs/](docs/), but a full end-to-end
  manual pass on AWS has not been done.

Rules for new tenant tables: use the same membership helpers in their RLS policies, so
suspension is enforced. Lock them down in the **same** migration that creates them, because
the owner role's default privileges give the app role access to every new table.

Older deferred-work details are in
[docs/application-completion-report.md](docs/application-completion-report.md), and the daily
status is in [docs/progress-report.md](docs/progress-report.md).

## Deployment (AWS)

Step-by-step guide: **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.

CloudFront (HTTPS) → Application Load Balancer → ECS Fargate (production image, `Dockerfile`
target `runner`) → RDS PostgreSQL 17 in private subnets with verified TLS.

- **Migrations:** a one-off ECS task (target `migrator`, `scripts/db/deploy-migrate.mts`)
  creates the database roles and applies the migrations in stages.
- **Secrets** come from Secrets Manager.
- **Files** live in a private S3 bucket, and the browser reaches them only through signed,
  short-lived CloudFront links.

The stacks are separate CDK apps:

| Stack                                  | Contents                                                                       | State               |
| -------------------------------------- | ------------------------------------------------------------------------------ | ------------------- |
| `CredentialTrack-Auth-<stage>`         | Cognito user pool, Managed Login, app client secret                            | Deployed (dev)      |
| `CredentialTrack-App-<stage>`          | VPC, RDS, ECR, ECS Fargate, ALB, CloudFront, S3 files, export and file Lambdas | Deployed (dev)      |
| `CredentialTrack-Integrations-<stage>` | API Gateway, authorizer, DynamoDB, KMS, webhook and processor Lambdas          | Code and tests only |
| `CredentialTrack-Reminders-<stage>`    | Reminder Lambda and schedule                                                   | Code and tests only |

## Cost and cleanup (dev)

- **Auth stack:** about **US$0.40/month** (one Secrets Manager secret). Cognito is free up to
  10,000 monthly active users.
- **App stack:** about **US$75–80/month** while it exists. The Integrations stack
  is estimated at about US$12/month more while idle.

Use `cdk destroy` with care. Once the database protection in `c40f04a` is deployed, the dev
and prod databases have deletion protection, and deleting the stack leaves a final snapshot.
Several keys, secrets and log groups are kept on purpose.
[docs/integration-runbook.md](docs/integration-runbook.md) explains how to recover or fully
remove them.
