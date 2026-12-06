# CredentialTrack

Multi-tenant B2B SaaS platform for training providers: programs, cohorts, learner enrolment,
training hours, assessments, eligibility, certificates and evidence packs.

> Portfolio project. **Synthetic data only.**

**Who it is for:** organizations that train clinicians (for example a hospital education team or
a training provider). Each organization is a separate tenant with its own owners, admins,
coordinators, assessors and learners.

**Core workflow:** an owner creates the organization and invites staff and learners → a
coordinator creates a program with requirements (courses, modules, hours, assessments, minimum
duration) and a cohort, and enrolls learners → learners log training hours, which staff approve
→ assessors record assessment attempts → the database decides eligibility → a coordinator issues
a certificate → the learner downloads the PDF and anyone can verify it online → the certificate
expires or is revoked, and staff track everything in the certificate register.

**Current status (Stage 11.11):** the application features are built and covered by automated
tests: sign-in, organizations and roles, programs, cohorts, enrollments, courses and modules,
requirements, training hours (categories, review, revocation, audit history), learning materials,
live progress, assessments and attempts, eligibility, and certificates (issue, PDF, public
verification, expiry, revocation, register and "My certificates").

**Not production-ready yet.** The AWS wiring for file storage (S3/CloudFront), the scheduled
certificate-expiry job, monitoring and several production settings are deferred (Stage 9.8), and
the manual browser checks have not been performed. See
[docs/application-completion-report.md](docs/application-completion-report.md) for the full
status, results and the deferred-work list, and
[docs/stage-11-manual-testing-guide.md](docs/stage-11-manual-testing-guide.md) for the manual
checks.

## Tech stack

| Area           | Technology                                                          |
| -------------- | ------------------------------------------------------------------- |
| App            | Next.js 16 (App Router), React 19, TypeScript 5, Tailwind CSS 4     |
| Authentication | Amazon Cognito (Managed Login), OAuth 2.0 / OpenID Connect          |
| Infrastructure | AWS CDK (TypeScript) in [`infra/`](infra/), region `ap-southeast-2` |
| Database       | PostgreSQL 17 (Docker locally), Drizzle ORM + node-postgres         |
| Secrets        | AWS Secrets Manager                                                 |
| Quality        | ESLint, Prettier, Vitest, GitHub Actions CI                         |
| Local dev      | Node.js 24, Docker Desktop                                          |

## Project structure

```
src/
  app/                 Pages and route handlers (frontend + backend endpoints)
    auth/              /auth/login, /auth/callback, /auth/logout, /auth/error
    dashboard/         Protected: signed-in home (your organizations + pending invitations)
    profile/           Protected: view profile, edit full name (Server Action)
    orgs/              /orgs (organization picker), /orgs/new (create an organization)
    org/[slug]/        Tenant pages: dashboard, members, staff, settings, programs, cohorts,
                       courses, assessments, hours review and audit, certificates (staff);
                       my-training, my-progress, my-hours, my-certificates (learners)
    verify/            Public certificate verification: /verify and /verify/<code> (no sign-in)
    admin/             /admin (Platform Admin only)
    access/            "Access denied" and "Organization suspended" pages
    api/health/        GET /api/health (liveness), GET /api/health/ready (database readiness)
    api/files/         Local-development file storage links (signed, short-lived)
    api/v1/            Versioned JSON API (see "API" below)
  lambda/              AWS Lambda handlers (not deployed yet): file processing, certificate expiry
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
    training/          Programs, cohorts, enrollments, hours, materials, progress, assessments,
                       attempts, eligibility, certificates (issue, PDF, verify, expiry, revoke,
                       register)
    storage/           File storage: "local" (development) or "s3" (needs approved AWS SDK packages)
    realtime/          Live cohort progress (optional, Convex)
    rate-limit.ts      In-memory, per-process request limits (verification, downloads)
  proxy.ts             "Door guard" for protected routes
convex/                Convex functions for live progress (optional)
drizzle/               SQL migrations 0000-0034 (tables generated; RLS, guards and trusted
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
Stage 5 uses the organization and member permissions; the others are reserved for later stages.

| Permission                                            | owner | admin | coordinator | assessor | learner |
| ----------------------------------------------------- | :---: | :---: | :---------: | :------: | :-----: |
| View organization                                     |  ✅   |  ✅   |     ✅      |    ✅    |   ✅    |
| Update organization                                   |  ✅   |  ✅   |             |          |         |
| View members                                          |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Manage members (invite, change role, remove)          |  ✅   |  ✅   |             |          |         |
| Manage owners (grant, change, remove the owner role)  |  ✅   |       |             |          |         |
| View programs and cohorts                             |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Create and edit programs and cohorts                  |  ✅   |  ✅   |     ✅      |          |         |
| View all enrollments                                  |  ✅   |  ✅   |     ✅      |    ✅    |         |
| Enrol, withdraw and complete learners                 |  ✅   |  ✅   |     ✅      |          |         |
| View own enrollments (and their cohorts and programs) |       |       |             |          |   ✅    |
| Log, edit and withdraw own training hours             |       |       |             |          |   ✅    |
| Approve or reject training hours (never your own)     |  ✅   |  ✅   |     ✅      |    ✅    |         |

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

Server-rendered pages with Server Actions, built only on the Stage 6 services (every rule stays
there and in the database). Each action re-checks the same permission the API uses
(`src/server/training/ui-permissions.ts`).

| Page                             | Who                   | What                                                                                                                                           |
| -------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `/org/{slug}/programs`           | staff                 | List programs; owners, admins and coordinators create them                                                                                     |
| `/org/{slug}/programs/{id}`      | staff                 | Cohorts; edit, archive or unarchive the program; create cohorts                                                                                |
| `/org/{slug}/cohorts/{id}`       | staff                 | Enrollments; enrol learners (picker), complete or withdraw; edit the cohort and change its status (planned → active → completed, or cancelled) |
| `/org/{slug}/cohorts/{id}/hours` | staff (hours:approve) | Review queue: approve, or reject with a required reason; reviewed entries and totals per learner                                               |
| `/org/{slug}/my-training`        | learners              | Own enrollments; log hours, edit or withdraw submitted entries; approved/pending totals and rejection notes                                    |

Nobody reviews their own hours. Refusals from the services and database guards are shown as
friendly messages.

### Courses and modules (Stage 7.4)

A program contains ordered **courses**; a course contains ordered **modules** (migration
`0011_courses_modules`). Staff view them on the program page and `/org/{slug}/courses/{id}`;
owners, admins and coordinators (`programs:manage`) create, edit, reorder (↑/↓) and archive or
unarchive them. Learners see none of them yet.

- Never deleted (no DELETE privilege); the organization and parent can never change.
- Two-column foreign keys: a course/module can only belong to a program/course of the same
  organization - the database refuses anything else.
- Archived program: no new or unarchived courses. Archived course: no new or unarchived modules
  (service check + `app.courses_guard` / `app.modules_guard`).
- Positions are unique per parent (deferrable constraint). A reorder locks the parent and all
  its children (lock order program → course → module) and must list every item exactly once.
- Audited: `course.*` / `module.*` created, updated, archived, unarchived, reordered.

### Credential requirements (Stage 7.5)

On the program page, owners, admins and coordinators configure what a learner must achieve to
earn the program's credential (migration `0012_credential_requirements`): a **minimum of
approved training hours** (one per program, quarter hours), **required courses** and **required
modules**. Staff can view them; learners cannot (yet). Evaluation against a learner's record
comes with eligibility in a later stage.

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
`hours.submitted`, `hours.updated`, `hours.withdrawn`, `hours.reviewer_assigned`,
`hours.approved`, `hours.rejected`, `hours.approval_revoked`, `trainer.removed`,
`assessment.created`, `assessment.updated`, `assessment.criteria_changed`,
`assessment.archived`, `assessment.reactivated`, `assessment.attempt_recorded`,
`assessment.attempt_voided`, `certificate.issued`, `certificate.document_created`,
`certificate.downloaded`, `certificate.download_denied`, `certificate.expiring_soon`,
`certificate.expired` and `certificate.revoked`. Certificate events never contain verification
codes or revocation reasons.

## Features added in Stages 8–11

Every rule below is enforced in PostgreSQL (forced row-level security plus `SECURITY DEFINER`
functions owned by the restricted `credentialtrack_rls` role with `search_path = pg_catalog`).
Pages and API endpoints check the **same** permission (`src/server/training/ui-permissions.ts`).

| Area                                 | What it does                                                                                                                                                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live progress (8)                    | Optional live cohort progress through Convex. The server publishes snapshots; browsers never talk to Convex directly. Off when `CONVEX_URL` is unset.                                                                              |
| Learning materials (9.1–9.7)         | Upload, verify, open, replace and archive files per program. Storage is `local` (development only) or `s3`; S3 mode needs AWS SDK packages that are not installed yet.                                                             |
| Hours (10)                           | Hour categories, reviewer assignment, approve / reject / revoke approval, an approved-hours ledger, review queue with filters and paging, and hours audit history.                                                                 |
| Assessments (11.2–11.3)              | Assessments with criteria and pass marks; recorded attempts with scores; voiding; maximum attempts; criteria freeze after the first attempt. Nobody assesses themselves.                                                           |
| Requirements (11.4)                  | Requirement kinds: course, module, hours, category hours, pass an assessment, minimum program duration. Programs store a certificate title and validity.                                                                           |
| Eligibility (11.5)                   | `app.evaluate_eligibility` gives one verdict per enrollment from the database; the page shows the database verdict.                                                                                                                |
| Certificates (11.6)                  | Coordinators, admins and owners issue a certificate to an eligible learner. The database re-checks eligibility under locks; one valid certificate per enrollment.                                                                  |
| PDF and verification (11.7)          | The PDF is created on first download (pdf-lib) and stored privately. Anyone can check a certificate at `/verify` with the code printed on the PDF; the page shows only what is needed (holder, organization, title, state, dates). |
| Expiry (11.8)                        | Valid / expiring (30 / 60 / 90 days) / expired is calculated live with the database clock. A Lambda handler flags thresholds and writes audit events; it is **not scheduled yet** (Stage 9.8).                                     |
| Revocation (11.9)                    | Managers revoke with a private reason (5–500 characters). Revocation is permanent. The public page shows "revoked" and the date, never the reason.                                                                                 |
| Register and My certificates (11.10) | Staff register with filters, sorting and database paging; certificate detail and history; learners see their own certificates at `/org/{slug}/my-certificates`.                                                                    |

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

### Training hours

A learner logs training time (an **hour entry**) against their own enrollment; staff approve or
reject it. Nothing is deleted.

| Method and path (under `/api/v1/orgs/{slug}`)    | Permission         | Notes                                               |
| ------------------------------------------------ | ------------------ | --------------------------------------------------- |
| `GET  /my/enrollments/{enrollmentId}/hours`      | `hours:submit-own` | Own entries + `{ approvedMinutes, pendingMinutes }` |
| `POST /my/enrollments/{enrollmentId}/hours`      | `hours:submit-own` | `{ activityDate, minutes, description }` -> 201     |
| `PATCH /my/hours/{entryId}`                      | `hours:submit-own` | `{ activityDate?, minutes?, description? }`         |
| `POST /my/hours/{entryId}/withdraw`              | `hours:submit-own` | No body                                             |
| `GET  /enrollments/{enrollmentId}/hours?status=` | `enrollments:view` | All entries + totals                                |
| `GET  /cohorts/{cohortId}/hours?status=`         | `hours:approve`    | Review queue (default `submitted`), oldest first    |
| `GET  /hours/{entryId}`                          | `enrollments:view` |                                                     |
| `POST /hours/{entryId}/approve`                  | `hours:approve`    | `{}` or `{ "note": "..." }`                         |
| `POST /hours/{entryId}/reject`                   | `hours:approve`    | `{ "note": "..." }` (required)                      |

- **Logging:** only on the learner's **own active** enrollment of an **active** cohort, made
  during their current membership. `minutes`: whole number 1-720. `activityDate`: within the
  cohort's dates and at most one day after today's UTC date (organizations have no time zone yet).
- **Statuses:** `submitted` -> `approved` | `rejected` (note required; final - the learner submits
  a new entry) | `withdrawn` (by the learner). Final entries never change.
- **Totals** are calculated, never stored: `approvedMinutes` = approved entries,
  `pendingMinutes` = **submitted** entries only.
- **Nobody reviews their own hours** - also a learner later promoted to assessor. Refused by the
  service, the database functions, the guard trigger and a CHECK constraint.
- Withdrawing the enrollment or removing the member changes no entries: staff can still review
  pending ones; the learner keeps read-only access while still a member, but never to entries
  from an earlier membership.
- Review notes are visible to the learner on their own entry. Audited: `hours.submitted`,
  `hours.updated` (changed field names), `hours.withdrawn`, `hours.approved`, `hours.rejected` -
  never the description or the note.
- **The app database role cannot UPDATE hour entries at all.** Edits, withdrawals and reviews
  run through security-definer functions (`app.hours_edit`, `app.hours_withdraw`,
  `app.hours_review`) that check the caller themselves and lock rows in the order below.

### Assessments (Stage 11.2–11.3)

| Endpoint (under `/api/v1/orgs/{slug}`)                                 | Permission            | Notes                                             |
| ---------------------------------------------------------------------- | --------------------- | ------------------------------------------------- |
| `GET  /programs/{programId}/assessments`                               | `programs:view`       | Assessments of a program                          |
| `POST /programs/{programId}/assessments`                               | `programs:manage`     | Create (title, pass mark, max attempts, …)        |
| `GET  /assessments/{assessmentId}`                                     | `programs:view`       | With criteria                                     |
| `PATCH /assessments/{assessmentId}`                                    | `programs:manage`     | Edit; pass mark frozen after the first attempt    |
| `PUT  /assessments/{assessmentId}/criteria`                            | `programs:manage`     | Replace criteria (blocked once attempts exist)    |
| `POST /assessments/{assessmentId}/status`                              | `programs:manage`     | `{ "status": "archived" \| "active" }`            |
| `GET  /enrollments/{enrollmentId}/assessments`                         | `enrollments:view`    | Assessments and attempts for one learner          |
| `POST /enrollments/{enrollmentId}/assessments/{assessmentId}/attempts` | `assessments:conduct` | Record an attempt with criterion scores           |
| `POST /assessment-attempts/{attemptId}/void`                           | `cohorts:manage`      | Void with a reason (attempt numbers never repeat) |
| `GET  /my/enrollments/{enrollmentId}/assessments`                      | `records:view-own`    | Learner: own assessments                          |
| `GET  /my/enrollments/{enrollmentId}/assessment-attempts`              | `records:view-own`    | Learner: own results                              |

### Certificates (Stage 11.10)

| Endpoint (under `/api/v1/orgs/{slug}`)        | Permission                  | Notes                                                                                                                                |
| --------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET  /certificates`                          | `certificates:issue`        | Register. Filters: `status`, `program`, `learner`, `number`, `issuedFrom/To`, `expiresFrom/To`; `sort`; `page`, `pageSize` (max 100) |
| `GET  /certificates/{certificateId}`          | `certificates:issue`        | Detail with history (action, time, who)                                                                                              |
| `POST /certificates/{certificateId}/revoke`   | `certificates:issue`        | `{ "reason": "..." }` (5–500 characters); `409` if already revoked                                                                   |
| `GET  /certificates/{certificateId}/download` | `org:view` + database check | `{ "url", "expiresAt" }` - a short-lived link; staff any certificate, learner own and not revoked                                    |
| `GET  /my/certificates`                       | `records:view-own`          | Learner: own certificates                                                                                                            |

Issuing is a Server Action on the learner's progress page (no API endpoint yet). Public
verification is a page, not an API: `/verify/{code}`. Responses never contain verification
codes or storage keys; the revocation reason appears only in the staff detail response.
If the database is unreachable, these endpoints answer `503` with a safe message.

### Lock order (rule for every training table)

Rows are always locked in this order, never backwards, so concurrent requests cannot deadlock:

1. membership row (member removal) -> 2. advisory lock per (organization, learner) (enrolling,
   member removal) -> 3. **cohort** -> 4. **enrollment** -> 5. **hour entry**.

| Operation                         | Locks                                                                |
| --------------------------------- | -------------------------------------------------------------------- |
| Log hours (INSERT + guard)        | cohort -> enrollment                                                 |
| Edit / withdraw an entry          | cohort -> enrollment -> entry (`app.lock_for_hours`, then the entry) |
| Approve / reject                  | entry only                                                           |
| Withdraw / complete an enrollment | enrollment                                                           |
| Remove a member                   | membership -> advisory -> enrollments                                |
| Cancel a cohort                   | cohort -> its enrollments                                            |
| Enrol a learner                   | advisory -> cohort                                                   |

New tables (assessments, certificates) must fit into this order. Existing rows of a table whose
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
| `FILE_STORAGE_S3_BUCKET` / `_S3_REGION`        | No      | S3 mode (not usable until the AWS SDK packages are approved)                 |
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

Later stages add database and service tests for hours, materials, live progress, assessments,
attempts, eligibility, certificate issuance, PDF and verification, expiry (including the Lambda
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
2. **Infrastructure**: install, type check, `cdk synth` (no AWS credentials; never deploys)
3. **Docker**: build the development image

Database tests **cannot silently skip** in CI: `REQUIRE_DATABASE_TESTS=1` makes the test setup
fail if the database is missing or unreachable, and
[`scripts/ci/assert-tests-ran.mjs`](scripts/ci/assert-tests-ran.mjs) fails the job if any test
was skipped or any `tests/db/*.test.ts` file ran no tests. CI does not use any local `.env` files.

## Known limitations and production considerations

- **Tenant tables** (programs, cohorts, enrollments, hour entries, materials, assessments,
  attempts, certificates) must use the same membership helpers in their RLS policies (so suspension is enforced)
  and must **not** include a Platform Admin exception - admins have no access to training or
  compliance data. New tables must be locked down in the **same** migration that creates them:
  the owner role's default privileges give the app role access to every new table.
- **Platform Admins can still see every organization's name, URL and status, and the members of
  an organization they open** (that is the admin feature). Each member-list view is audited.
- **No rate limiting** on organization creation or invitations.
- **Deleting an organization would delete its audit events** (cascade). There is no delete
  feature in the app; use soft deletion before adding one.
- **Granting/revoking Platform Admin is not in the audit log** (the log is per organization);
  the CLI prints what it changed.
- **Production database:** use a managed PostgreSQL with the same three roles, keep the owner
  and administrator credentials out of the application (e.g. AWS Secrets Manager), and protect
  `.env.db`-equivalents: the owner role can switch to the RLS helper role.
- Organization URLs are unique, so trying a taken slug reveals that it exists.
- **Request limits are in memory, per process** (public verification, certificate downloads,
  uploads): with several app instances each has its own limit, and limits reset on restart.
- **Certificates:** PDFs print Western European characters only (others become "?"); the
  expiry job is not scheduled (screens still calculate the state live); no email
  notifications; issuing has no API endpoint; register paging uses offsets (fine up to 100,000
  rows deep).
- **File storage in AWS is not wired yet** (S3 bucket, CloudFront signing, Lambda triggers -
  Stage 9.8), so the CDK app stack runs without materials or certificate PDFs.
- **Manual browser checks** for Stages 11.6–11.10 have not been performed.

The full list, with what blocks production, is in
[docs/application-completion-report.md](docs/application-completion-report.md).

## Deployment (AWS)

Step-by-step guide for deploying by hand: **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)**.
CloudFront (HTTPS) → Application Load Balancer → ECS Fargate (production image, `Dockerfile`
target `runner`) → RDS PostgreSQL 17 in private subnets with verified TLS. A one-off ECS task
(target `migrator`, `scripts/db/deploy-migrate.mts`) creates the database roles and applies the
migrations. Secrets come from Secrets Manager.

The CDK app stack does **not** yet include file storage (S3 + CloudFront signing), the Lambda
functions, the EventBridge expiry schedule, Convex settings or monitoring; these are deferred
(Stage 9.8). This README does not claim that any environment is currently deployed.

## Cost and cleanup (dev)

- Auth stack only: about **US$0.40/month** (one Secrets Manager secret); Cognito is free up to
  10,000 monthly active users.
- App hosting stack (`CredentialTrack-App-dev`): about **US$75–80/month** while it exists.

Remove the app hosting (deletes the AWS database) and then everything else:

```bash
cd infra && npx cdk destroy CredentialTrack-App-dev --profile credentialtrack
cd infra && npx cdk destroy --all --profile credentialtrack
```
