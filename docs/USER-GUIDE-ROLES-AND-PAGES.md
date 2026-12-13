# CredentialTrack — Who Does What (Roles, Workflows, Pages and Code)

A plain-English map of the application: the types of users, what each one can do, the order they
usually do things in, and for every page its **address (URL)** and the **file that builds it**.

- `<slug>` in a URL = the organization's short name, e.g. `/org/acme-training/...`.
- `[slug]`, `[cohortId]` etc. in a folder name = that part of the URL is a variable.
- Every page checks permissions **on the server**; hiding a link is never the protection. The
  database (PostgreSQL row-level security) checks again.
- The single source of truth for "who may do what" is
  `src/server/authz/permissions.ts` (the permission matrix). The menu is
  `src/components/org-nav.tsx`.

---

## 1. What the application is

CredentialTrack is for **training providers** (organizations that train clinicians). An
organization builds **programs** (made of **courses** → **modules**), runs **cohorts** (a group
of learners on a program with dates), **enrolls learners**, lets learners work through the
**course materials** (a course completes automatically when all its materials are done), runs
**trainer assessments** (the learner asks, the trainer writes questions and marks the answers),
decides when a learner is **eligible**, **issues a certificate** (PDF with a
verification code), and produces **reports and exports**. Anyone can **verify** a certificate
publicly.

> **Training hours are removed (Stage 12.12, migrations 0042 and 0043).** Nobody can log, review
> or report hours; all hours pages, API routes, reports and exports are gone. Old hour entries stay
> in the database (nothing deleted) but the app cannot read them. A **normal course** completes
> automatically when the learner has finished its materials (files: opened and **Mark as done**;
> videos: watched to the end). A **practical course** is marked complete by the learner's
> assigned trainer or a coordinator / admin / owner — never by the learner.

> **Trainer assessments (Stage 13, migrations 0045 and 0046).** When every required course is
> complete, the learner clicks **Ask for assessment**. The program's assessor (or else the cohort's trainer) is notified (in-app
> bell), writes the questions with marks and the passing marks, and sends them. The learner
> answers in the app; the trainer marks each answer (partial marks allowed). A pass (total ≥
> passing marks) meets the requirement _"Pass the trainer's assessment"_ and issues the
> certificate automatically. The old assessments with criteria, attempts and voiding, and the
> minimum-duration requirement, were removed from the app; their tables stay as history.

```
Program ─┬─ Courses ── Modules              (what must be learned)
         ├─ Materials (files, videos) → finishing all of a course's materials completes it
         ├─ Credential requirements (courses, modules, the trainer's assessment)
         └─ Cohorts ── Enrollments (learner + cohort) ── Completions, Assessment requests
                                                     └─ Eligibility ── Certificate ── Verify
```

## 2. The types of users

| User type          | Where the role lives                             | In one sentence                                                                               |
| ------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **Visitor**        | not signed in                                    | Can see the home page and verify a certificate.                                               |
| **Signed-in user** | any account (Cognito sign-in)                    | Can create an organization, accept invitations, edit their profile.                           |
| **Platform admin** | `users.is_platform_admin` flag (set only by CLI) | Runs the whole platform: creates organizations for providers, suspends / reactivates them.    |
| **Owner**          | membership role in one organization              | Everything in the organization, including deleting it and managing other owners.              |
| **Admin**          | membership role                                  | Like owner, except cannot delete the organization or manage owners.                           |
| **Coordinator**    | membership role                                  | Runs the training: programs, materials, cohorts, enrollments, certificates, reports.          |
| **Assessor**       | membership role                                  | Assesses learners once they are ready (in cohorts they are assigned to); can view, not build. |
| **Learner**        | membership role                                  | Studies materials (courses complete automatically), sees own progress, certificates, report.  |

One person can have **different roles in different organizations**.

### Permission matrix (from `src/server/authz/permissions.ts`)

| Permission                                          | Owner | Admin | Coordinator |          Assessor          | Learner |
| --------------------------------------------------- | :---: | :---: | :---------: | :------------------------: | :-----: |
| `org:view` see the organization                     |  ✅   |  ✅   |     ✅      |             ✅             |   ✅    |
| `org:update` settings                               |  ✅   |  ✅   |             |                            |         |
| `org:delete`                                        |  ✅   |       |             |                            |         |
| `members:view`                                      |  ✅   |  ✅   |     ✅      |             ✅             |         |
| `members:manage` invite / change / remove           |  ✅   |  ✅   |             |                            |         |
| `members:manage-owners`                             |  ✅   |       |             |                            |         |
| `programs:view`, `cohorts:view`, `enrollments:view` |  ✅   |  ✅   |     ✅      |             ✅             |         |
| `programs:manage` programs, courses, assessments    |  ✅   |  ✅   |     ✅      |                            |         |
| `cohorts:manage` cohorts, trainers                  |  ✅   |  ✅   |     ✅      |                            |         |
| `learners:enroll` enroll / withdraw / complete      |  ✅   |  ✅   |     ✅      |                            |         |
| `certificates:issue` issue / revoke / register      |  ✅   |  ✅   |     ✅      |                            |         |
| `reports:view` reports and exports                  |  ✅   |  ✅   |     ✅      |                            |         |
| `assessments:conduct` practicals / assessments      |  ✅   |  ✅   |     ✅      | ✅ (assigned cohorts only) |         |
| `records:view-own`                                  |       |       |             |                            |   ✅    |

---

## 3. Pages that everyone uses

| Page                                              | URL                                                  | Who                        | Code                                                                  |
| ------------------------------------------------- | ---------------------------------------------------- | -------------------------- | --------------------------------------------------------------------- |
| Home                                              | `/`                                                  | everyone                   | `src/app/page.tsx`                                                    |
| Sign in / out (no page; redirects to Cognito)     | `/auth/login`, `/auth/logout`, `/auth/callback`      | everyone                   | `src/app/auth/login/route.ts`, `logout/route.ts`, `callback/route.ts` |
| Sign-in error                                     | `/auth/error`                                        | everyone                   | `src/app/auth/error/page.tsx`                                         |
| Verify a certificate (form)                       | `/verify`                                            | everyone, no sign-in       | `src/app/verify/page.tsx`                                             |
| Verification result                               | `/verify/<code>`                                     | everyone, no sign-in       | `src/app/verify/[code]/page.tsx`                                      |
| Dashboard (welcome, my orgs, pending invitations) | `/dashboard`                                         | signed in                  | `src/app/dashboard/page.tsx`                                          |
| Your organizations (+ invitations)                | `/orgs`                                              | signed in                  | `src/app/orgs/page.tsx`                                               |
| Create an organization                            | `/orgs/new`                                          | signed in                  | `src/app/orgs/new/page.tsx` (+ `create-org-form.tsx`)                 |
| Your profile                                      | `/profile`                                           | signed in                  | `src/app/profile/page.tsx`                                            |
| No permission                                     | `/access/forbidden`                                  | anyone refused             | `src/app/access/forbidden/page.tsx`                                   |
| Organization suspended                            | `/access/suspended`                                  | members of a suspended org | `src/app/access/suspended/page.tsx`                                   |
| Organization start                                | `/org/<slug>` → redirects to `/org/<slug>/dashboard` | members                    | `src/app/org/[slug]/page.tsx`                                         |
| Organization overview                             | `/org/<slug>/dashboard`                              | all members                | `src/app/org/[slug]/dashboard/page.tsx`                               |

---

## 4. Workflow per user type

### 4.1 Visitor (not signed in)

1. Opens `/` → **Sign in** (goes to Cognito, comes back to `/auth/callback`, then `/dashboard`).
2. Or verifies a certificate: types the code at `/verify` (or scans/clicks the link printed on the
   PDF, `/verify/<code>`) → sees **valid / expired / revoked** and minimal details.

Features: verify certificates (rate-limited, the code is never logged).

### 4.2 Signed-in user (no organization yet)

1. Signs in → `/dashboard`: welcome, list of organizations, **pending invitations**.
2. **Accept an invitation** (button on `/dashboard` or `/orgs`; only for invitations sent to the
   user's verified email) → becomes a member with the invited role → goes to that organization.
3. Or **creates an organization** at `/orgs/new` (name + slug) → becomes its **owner**.
4. Edits name at `/profile`.

Code: invitations — `src/components/pending-invitations.tsx`,
`src/components/accept-invitation-button.tsx`, `src/app/orgs/invitation-actions.ts`,
`src/server/orgs/members.ts` (`acceptInvitation`).

### 4.3 Platform admin

Made an admin **only** from the command line: `npm run admin:grant` / `admin:revoke`
(`scripts/db/grant-admin.mts`).

1. Opens `/admin` → sees all organizations.
2. **Creates an organization for a provider** (form on `/admin`).
3. Opens one organization at `/admin/orgs/<id>` → details; **suspends** or **reactivates** it
   (members of a suspended organization see `/access/suspended`; data is kept).

| Page                     | URL                | Code                                                      |
| ------------------------ | ------------------ | --------------------------------------------------------- |
| Platform admin home      | `/admin`           | `src/app/admin/page.tsx`, `admin-forms.tsx`, `actions.ts` |
| One organization (admin) | `/admin/orgs/<id>` | `src/app/admin/orgs/[id]/page.tsx`                        |

Logic: `src/server/authz/platform-admin.ts`.

### 4.4 Owner and Admin

They can do **everything the Coordinator can (4.5) plus**:

1. **Settings** — `/org/<slug>/settings`: organization name, contact email, contact phone.
   (Owners hold the `org:delete` permission, but there is **no page to delete an organization
   yet**; a platform admin can suspend it instead.)
2. **Invite people** — `/org/<slug>/members` (any role, default learner) or
   `/org/<slug>/staff` (staff roles). Change roles, remove members, revoke open invitations. Only
   owners can add/change/remove **owners**; nobody can change their own role.
3. **Exports page** — owners/admins additionally see the organization's export list (metadata
   only; they can download **only their own** exports).

| Page        | URL                    | Code                                                                    |
| ----------- | ---------------------- | ----------------------------------------------------------------------- |
| Settings    | `/org/<slug>/settings` | `src/app/org/[slug]/settings/page.tsx`                                  |
| All members | `/org/<slug>/members`  | `src/app/org/[slug]/members/page.tsx`, `member-forms.tsx`, `actions.ts` |
| Staff       | `/org/<slug>/staff`    | `src/app/org/[slug]/staff/page.tsx`                                     |

Logic: `src/server/orgs/` (`members.ts`, `staff.ts`, `settings.ts`, `organizations.ts`).

### 4.5 Coordinator (the person who runs the training)

**Typical order of work:**

1. **Build a program** — `/org/<slug>/programs` → "New program" (name, code, description,
   and optionally the **assessor** who gets every assessment request of the program; it can be
   changed later in the program page's **Assessor** panel).
2. **Fill the program** — `/org/<slug>/programs/<programId>`:
   - add **courses**; each course → `/org/<slug>/courses/<courseId>` to add/edit/archive/reorder
     **modules**, upload **course materials** (files learners can open) and tick **Practical
     session** for hands-on training that the trainer marks complete;
   - **credential requirements**: every course and the trainer's assessment are required
     automatically; modules can be added (no hours or minimum-days requirement any more);
   - **certificate settings**: certificate title, valid for N months (or never expires);
   - activate/archive the program.
3. **Create a cohort** (on the program page, "New cohort": name, start/end dates).
4. **Manage the cohort** — `/org/<slug>/cohorts/<cohortId>`: assign **trainers** (assessors),
   **enroll learners** (must already be members with the learner role), withdraw or complete
   enrollments, change cohort status.
5. **Follow progress** — `/org/<slug>/cohorts/<cohortId>/progress` (live summary) and per learner
   `/org/<slug>/enrollments/<enrollmentId>/progress`: progress, automatic completions, **mark
   practical sessions complete** (practical courses only) or revoke,
   the learner's assessment requests, see **eligibility**. All requests are on
   `/org/<slug>/assessment-requests`; the program's assessor is notified first; else the cohort's
   assessor trainers; else coordinators / admins / owners are notified and can write the questions and mark the answers themselves.
6. **Certificate** — issued automatically when the learner passes the trainer's assessment and
   every requirement is met; if not, **Issue certificate** on the learner progress page (only when
   the database says the learner is eligible). Revoke it later with a
   reason if needed. Also create an **evidence pack** (ZIP) for that learner.
7. **Certificate register** — `/org/<slug>/certificates` (filter: active, expiring, expired,
   revoked …) → one certificate `/org/<slug>/certificates/<certificateId>` (details, history,
   PDF download, revoke).
8. **Reports** — `/org/<slug>/reports` with four tabs (`?report=` completion, cohorts, learners,
   certificates), filters and paging; request **CSV / PDF exports**.
9. **My exports** — `/org/<slug>/reports/exports`: status of your exports and download (only the
   person who requested an export can download it; links are short-lived).

| Page                            | URL                                                 | Code                                                                            |
| ------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------- |
| Programs list / new program     | `/org/<slug>/programs`                              | `src/app/org/[slug]/programs/page.tsx`                                          |
| One program                     | `/org/<slug>/programs/<programId>`                  | `src/app/org/[slug]/programs/[programId]/page.tsx`                              |
| One course (modules, materials) | `/org/<slug>/courses/<courseId>`                    | `src/app/org/[slug]/courses/[courseId]/page.tsx`                                |
| Open a material (file)          | `/org/<slug>/materials/<materialId>/open`           | `src/app/org/[slug]/materials/[materialId]/open/route.ts`                       |
| Assessment requests             | `/org/<slug>/assessment-requests`                   | `src/app/org/[slug]/assessment-requests/page.tsx`                               |
| One assessment request          | `/org/<slug>/assessment-requests/<requestId>`       | `src/app/org/[slug]/assessment-requests/[requestId]/page.tsx`                   |
| Notifications                   | `/org/<slug>/notifications`                         | `src/app/org/[slug]/notifications/page.tsx`                                     |
| Cohorts list                    | `/org/<slug>/cohorts`                               | `src/app/org/[slug]/cohorts/page.tsx`                                           |
| One cohort                      | `/org/<slug>/cohorts/<cohortId>`                    | `src/app/org/[slug]/cohorts/[cohortId]/page.tsx`                                |
| Cohort progress (live)          | `/org/<slug>/cohorts/<cohortId>/progress`           | `src/app/org/[slug]/cohorts/[cohortId]/progress/page.tsx` (+ `stream/route.ts`) |
| One learner's progress          | `/org/<slug>/enrollments/<enrollmentId>/progress`   | `src/app/org/[slug]/enrollments/[enrollmentId]/progress/page.tsx`               |
| Certificate register            | `/org/<slug>/certificates`                          | `src/app/org/[slug]/certificates/page.tsx`                                      |
| One certificate                 | `/org/<slug>/certificates/<certificateId>`          | `src/app/org/[slug]/certificates/[certificateId]/page.tsx`                      |
| Certificate PDF download        | `/org/<slug>/certificates/<certificateId>/download` | `src/app/org/[slug]/certificates/[certificateId]/download/route.ts`             |
| Reports dashboard               | `/org/<slug>/reports?report=…`                      | `src/app/org/[slug]/reports/page.tsx`                                           |
| My exports                      | `/org/<slug>/reports/exports`                       | `src/app/org/[slug]/reports/exports/page.tsx`                                   |
| Export download                 | `/org/<slug>/exports/<exportId>/download`           | `src/app/org/[slug]/exports/[exportId]/download/route.ts`                       |
| Staff / members (view only)     | `/org/<slug>/staff`, `/org/<slug>/members`          | see 4.4                                                                         |

Shared building blocks for these pages: `src/app/org/[slug]/_training/` (forms in
`action-form.tsx`, server actions in `actions.ts`, reports in `report-views.tsx`, exports in
`export-views.tsx`, certificates in `certificate-ui.tsx`, assessments in `assessment-request-ui.tsx` and
`assessment-request-forms.tsx`,
eligibility in `eligibility-ui.tsx`, materials in `materials-section.tsx`).
Business logic: `src/server/training/` (one file per topic: `programs.ts`, `courses.ts`,
`modules.ts`, `cohorts.ts`, `enrollments.ts`, `completions.ts`,
`assessment-requests.ts`, `notifications.ts`, `eligibility.ts`, `certificates.ts`, `reports.ts`, …) and
`src/server/exports/`.

### 4.6 Assessor (trainer)

1. Gets invited as **assessor** → accepts on `/dashboard`.
2. `/org/<slug>/programs` shows **"My cohorts (trainer)"** — cohorts they are assigned to.
3. **Assesses learners** on `/org/<slug>/assessment-requests` (menu **Assessments**; the bell
   shows new requests): sees the learner's details, writes the questions with marks and the
   passing marks, and marks the answers. Marks **practical sessions** complete on the learner's
   progress page — **only in cohorts where they are an assigned trainer** (both checked by the
   database). Cannot change sent questions or saved marks, or mark a normal course by hand.
4. Can **view** programs, cohorts, progress, staff and members lists.

Cannot: build programs, create cohorts, enroll learners, issue certificates, see reports, invite
people, change settings.

### 4.7 Learner

1. Gets invited as **learner** → accepts on `/dashboard` → coordinator enrolls them in a cohort.
2. **My training** — `/org/<slug>/my-training`: their programs → one program
   (`my-training/programs/<programId>`) with the courses in order. A file is done after the learner
   opens it and presses **Mark as done** (opening alone does not count); a video is done when
   watched to the end. When all materials of a normal course are done, the course completes
   automatically. Practical courses are marked by the trainer; the learner only sees the result.
3. **Assessment** — on **My training**, **Ask for assessment** once every course is complete;
   answer the trainer's questions at `/org/<slug>/my-assessments/<requestId>`; see the marks and
   feedback there. Notifications (the bell) say when questions are ready and when it is marked.
   **My progress** — `/org/<slug>/my-progress`: requirements done / remaining, the trainer
   assessment's status, completion history.
4. **My certificates** — `/org/<slug>/my-certificates`: their certificates, state, days remaining,
   PDF download (not when revoked).
5. **My report** — `/org/<slug>/my-report`: one summary per enrollment (progress,
   assessments, eligibility, certificate) and **create an evidence pack** (ZIP) and download it.

The addresses never contain a learner id, so a learner can never open someone else's data.

| Page            | URL                                            | Code                                                           |
| --------------- | ---------------------------------------------- | -------------------------------------------------------------- |
| My training     | `/org/<slug>/my-training`                      | `src/app/org/[slug]/my-training/page.tsx`                      |
| One program     | `/org/<slug>/my-training/programs/<programId>` | `src/app/org/[slug]/my-training/programs/[programId]/page.tsx` |
| My progress     | `/org/<slug>/my-progress`                      | `src/app/org/[slug]/my-progress/page.tsx`                      |
| My assessment   | `/org/<slug>/my-assessments/<requestId>`       | `src/app/org/[slug]/my-assessments/[requestId]/page.tsx`       |
| My certificates | `/org/<slug>/my-certificates`                  | `src/app/org/[slug]/my-certificates/page.tsx`                  |
| My report       | `/org/<slug>/my-report`                        | `src/app/org/[slug]/my-report/page.tsx`                        |

---

## 5. One full story, start to finish

1. **Platform admin** creates "Acme Training" at `/admin` (or a provider creates it at `/orgs/new`
   and becomes owner).
2. **Owner** invites a coordinator, an assessor and learners at `/org/acme/members`.
3. Each person signs in and **accepts** on `/dashboard`.
4. **Coordinator** builds the program, courses, modules, materials, requirements and
   certificate settings; creates a cohort; assigns the assessor as trainer; enrolls the learners.
5. **Learner** works through the materials at `/org/acme/my-training`; each course completes
   automatically when all its materials are done; then the learner clicks **Ask for assessment**.
6. **Assessor** gets a notification, writes the questions; the learner answers; the assessor marks
   the answers (and marks practical sessions complete by hand if needed).
7. If the learner passes and every requirement is met, the certificate is **issued
   automatically** and the learner page shows **Eligible**.
8. **Learner** downloads the PDF at `/org/acme/my-certificates`; an employer checks it at
   `/verify/<code>`.
9. **Coordinator** follows everything in `/org/acme/reports`, exports CSV/PDF, and watches
   expiring certificates in `/org/acme/certificates`.

---

## 6. Where things are in the codebase (folder map)

```
src/
├─ app/                      ← every page (page.tsx) and endpoint (route.ts); folder = URL
│  ├─ page.tsx               /                     home
│  ├─ auth/                  /auth/...             sign in, callback, logout, error
│  ├─ dashboard/             /dashboard
│  ├─ orgs/                  /orgs, /orgs/new      (+ invitation-actions.ts)
│  ├─ profile/               /profile
│  ├─ admin/                 /admin, /admin/orgs/[id]   platform admin
│  ├─ access/                /access/forbidden, /access/suspended
│  ├─ verify/                /verify, /verify/[code]    public certificate check
│  ├─ org/[slug]/            /org/<slug>/...       the organization portal (section 4)
│  │  └─ _training/          shared UI pieces for the portal (not a URL: "_" folders are private)
│  └─ api/                   JSON API used by the pages and tests
│     ├─ health/             /api/health, /api/health/ready
│     ├─ files/              local file upload/download (development storage)
│     └─ v1/                 /api/v1/me, /api/v1/orgs/[slug]/... (programs, cohorts,
│                            assessments, certificates, reports, report-exports, my/...)
├─ components/               shared UI (org-nav.tsx = the portal menu, invitations, forms)
├─ server/                   server-only logic (never sent to the browser)
│  ├─ auth/                  sign-in, sessions, cookies (Cognito)
│  ├─ authz/                 permissions.ts (role matrix), org-access.ts, platform-admin.ts
│  ├─ orgs/                  organizations, members, staff, settings
│  ├─ training/              programs … certificates, reports (one file per topic)
│  ├─ exports/               report exports (CSV, PDF, evidence pack) and downloads
│  ├─ storage/               file storage (local disk in development, S3 + CloudFront on AWS)
│  ├─ db/                    database connection, schema.ts (all tables), context (RLS)
│  ├─ api/                   shared API handler (errors, auth)
│  └─ log/                   logging with secrets removed
├─ lambda/                   AWS Lambda entry points (export worker, file check)
└─ lib/                      small shared helpers (dates, export formats)
drizzle/                     database migrations 0000–0039 (tables, RLS rules, functions)
infra/                       AWS infrastructure (CDK)  — see docs/DEPLOYMENT.md
tests/                       automated tests (unit + real database)
scripts/                     command-line tools (database setup, admin grant, export worker)
docs/                        designs, stage reports, deployment guide
```
