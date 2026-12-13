# CredentialTrack — UI User Manuals (Manual Testing Guides)

These six manuals show you how to use CredentialTrack **in the browser**, one role at a time, in
the order real people would do things. Each one ends with checklists you can tick in Obsidian.

Everything here was checked against the source code (pages in `src/app/`, permissions in
`src/server/authz/permissions.ts`, database rules in `drizzle/`). Where something could not be
confirmed it is marked **Needs verification**.

## Table of contents

1. [The six roles](#1-the-six-roles)
2. [The manuals](#2-the-manuals)
3. [Before you start (one-time setup)](#3-before-you-start-one-time-setup)
4. [Test accounts and test data (use these everywhere)](#4-test-accounts-and-test-data-use-these-everywhere)
5. [End-to-end test order (all roles together)](#5-end-to-end-test-order-all-roles-together)
6. [Things that cannot be tested in the browser](#6-things-that-cannot-be-tested-in-the-browser)
7. [Words you will see](#7-words-you-will-see)

---

## 1. The six roles

| Role               | Who it is                                             | What they mainly do                                                                                                                  |
| ------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Platform admin** | The person who runs the whole CredentialTrack service | Creates organizations for training providers; suspends / reactivates them; sees member lists (read only).                            |
| **Owner**          | Head of a training provider (organization)            | Everything in the organization, including managing other owners.                                                                     |
| **Admin**          | Office manager of the organization                    | Same as owner, except: cannot add, change or remove **owners**.                                                                      |
| **Coordinator**    | Runs the training                                     | Programs, courses, modules, materials, assessments, cohorts, enrollments, certificates, reports. Cannot manage people or settings.   |
| **Assessor**       | Trainer / assessor                                    | Marks practical sessions complete and records assessments once learners finish their courses — only in cohorts they are assigned to. |
| **Learner**        | The clinician being trained                           | Studies materials (courses complete automatically), follows progress, downloads certificate, creates an evidence pack.               |

> **Training hours are removed (Stage 12.12).** Nobody can log, review or report training hours
> any more. How courses are completed:
>
> - a **normal course** completes **automatically** when the learner has finished all its
>   materials: each file opened, read and marked with **Mark as done**, each video watched to
>   the end. Opening a file alone does not complete it;
> - a **practical course** (the coordinator ticks **Practical session** on the course page) is
>   marked complete by the learner's **trainer** (assigned assessor) or a coordinator, admin or
>   owner. Learners can see it but never mark it;
> - the assessor can record an assessment only after the learner has completed the courses it
>   needs.
>
> Old hour entries stay in the database for the record (nothing was deleted), but the app can no
> longer read or change them. Old "minimum hours" requirements were archived.

Platform admin is **not** an organization role. It is a flag on a user account, set only from the
command line. The other five are **organization roles**: one role per person per organization.

## 2. The manuals

| #   | Manual                           | Start here if you want to…                      |
| --- | -------------------------------- | ----------------------------------------------- |
| 1   | [[01-PLATFORM-ADMIN-USER-GUIDE]] | create and suspend organizations                |
| 2   | [[02-OWNER-USER-GUIDE]]          | set up an organization and its people           |
| 3   | [[03-ADMIN-USER-GUIDE]]          | administer people and settings (not owners)     |
| 4   | [[04-COORDINATOR-USER-GUIDE]]    | build and run the training (the biggest manual) |
| 5   | [[05-ASSESSOR-USER-GUIDE]]       | assess learners                                 |
| 6   | [[06-LEARNER-USER-GUIDE]]        | follow a learner's journey to a certificate     |

Related: `docs/USER-GUIDE-ROLES-AND-PAGES.md` (a one-page map of all pages and code files).

---

## 3. Before you start (one-time setup)

You run these yourself in a terminal in the project folder (`d:\credentialTrack`).

### 3.1 Start the database and bring it up to date

```powershell
npm run db:start
npm run db:migrate
```

> **Important:** run `npm run db:migrate` after every update of the app. New features (for
> example automatic course completion) need the newest database rules. It only adds new tables
> and rules; it does not delete your data.

### 3.2 Turn on local file storage

Uploads (course materials), certificate PDFs and exports need file storage. Your `.env.local`
does not have it turned on yet. Add these two lines to `.env.local` (pick your own random text of
**at least 32 characters** for the secret; never share or commit it):

```
FILE_STORAGE_DRIVER=local
FILE_STORAGE_SIGNING_SECRET=<at least 32 random characters>
```

Files are saved in `.data/file-storage` (ignored by Git). Without this, uploads fail and
certificate downloads show _"Certificate downloads are not available right now."_

### 3.3 Start the app

```powershell
npm run dev
```

Open **http://localhost:3000**. (Port 3000 must stay; sign-in is set up for it.)

### 3.4 Optional: background export worker

Exports and evidence packs are also processed automatically each time you open (or refresh)
**My exports** or **My report**. If you prefer, run this in a second terminal while testing:

```powershell
npm run exports:worker
```

### 3.5 Create the test accounts

Sign-in is through **Amazon Cognito** (the sign-in screen the app redirects to).

1. You need **one email inbox per account** — Cognito sends a verification code. Many email
   services support "plus addresses" (e.g. `yourname+ct-owner@yourmail.com` arrives in
   `yourname@yourmail.com`). If yours does not, use separate mailboxes.
2. For each account: open http://localhost:3000 → **Create account** → fill in the form →
   enter the code from the email. Then sign out (top right **Sign out**).
3. The email must be **verified**: invitations only appear for verified emails.
4. Use a different browser profile or a private window per account to switch quickly.
5. Make the platform-admin account an admin (it must have signed in once first):

   ```powershell
   npm run admin:grant -- --email <the platform-admin email>
   ```

---

## 4. Test accounts and test data (use these everywhere)

All data is **fictional** and marked "(TEST)". Never use real patient or personal data.

### 4.1 Accounts

Replace `you+…@yourmail.com` with addresses that reach your inbox. After the first sign-in, set
the display name at **Profile** (`/profile`) to the name below.

| Key | Display name             | Email (example)                | Role in Harbourview                                              |
| --- | ------------------------ | ------------------------------ | ---------------------------------------------------------------- |
| PA  | Pat Platform (TEST)      | `you+ct-platform@yourmail.com` | Platform admin (no organization role)                            |
| OW  | Olivia Owner (TEST)      | `you+ct-owner@yourmail.com`    | Owner                                                            |
| O2  | Owen Second Owner (TEST) | `you+ct-owner2@yourmail.com`   | Owner (for owner-management tests)                               |
| AD  | Adam Admin (TEST)        | `you+ct-admin@yourmail.com`    | Admin                                                            |
| CO  | Chloe Coordinator (TEST) | `you+ct-coord@yourmail.com`    | Coordinator                                                      |
| AS  | Sam Assessor (TEST)      | `you+ct-assessor@yourmail.com` | Assessor                                                         |
| LE  | Lee Learner (TEST)       | `you+ct-learner@yourmail.com`  | Learner (gets the certificate)                                   |
| L2  | Lena Learner Two (TEST)  | `you+ct-learner2@yourmail.com` | Learner (for withdraw and negative tests); also owns "Other Org" |
| X   | —                        | `you+ct-unused@yourmail.com`   | Invitation that is revoked (no account needed)                   |

### 4.2 Organization

| Field                                     | Value                                                    |
| ----------------------------------------- | -------------------------------------------------------- |
| Organization name                         | `Harbourview Clinical Training (TEST)`                   |
| URL (slug)                                | `harbourview-test` → `/org/harbourview-test`             |
| Contact email                             | `training-office@example.com`                            |
| Contact phone                             | `+61 2 5550 1234`                                        |
| Second org (for cross-organization tests) | `Other Org (TEST)`, slug `other-org-test`, created by L2 |

### 4.3 Training data

| Item                 | Value                                                                                                                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Program              | Name `Infection Prevention Certificate (TEST)`, code `IPC-101`, description `Fictional program for UI testing.`                                                                                             |
| Course 1             | `Infection Control Basics`, code `IPC-C1`                                                                                                                                                                   |
| Course 2             | `Personal Protective Equipment`, code `IPC-C2`                                                                                                                                                              |
| Modules of course 1  | `Hand Hygiene`, `Standard Precautions`                                                                                                                                                                      |
| Modules of course 2  | `Donning and Doffing PPE`                                                                                                                                                                                   |
| Materials            | Three materials — see [§4.4](#44-course-materials-finished-by-le). Each must belong to a course (and module) so it counts toward completing that course.                                                    |
| Assessment           | None to create: every program requires **the trainer's assessment** automatically. AS writes the questions for LE (see [§4.5](#45-trainer-assessment-written-by-as-for-le)).                                |
| Requirements         | Added automatically: both courses and the trainer's assessment. Add by hand: require module `Personal Protective Equipment — Donning and Doffing PPE`. (No hours or minimum-duration requirement any more.) |
| Certificate settings | Title `Certificate in Infection Prevention (TEST)`, valid for `12` months                                                                                                                                   |
| Cohort               | Name `March Intake (TEST)`; **start date about 30 days before today**, end date about 60 days after today; starting status **Active**                                                                       |

> **Why the cohort must be Active:** learners see their program and its materials, and courses
> complete automatically, only while the enrollment and the cohort are **active**.

### 4.4 Course materials (finished by LE)

| #   | Title                                  | Type                                               | Course / module                                         | Done when…         |
| --- | -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------- | ------------------ |
| M1  | `Hand Hygiene Guide (TEST)`            | small PDF (e.g. print a page saying "TEST")        | Infection Control Basics / Hand Hygiene                 | opened             |
| M2  | `Standard Precautions Video (TEST)`    | short MP4 video (or a second PDF if you have none) | Infection Control Basics / Standard Precautions         | watched to the end |
| M3  | `PPE Donning and Doffing Guide (TEST)` | small PDF                                          | Personal Protective Equipment / Donning and Doffing PPE | opened             |

M1 + M2 done → course **Infection Control Basics** completes automatically. M3 done → module
**Donning and Doffing PPE** and course **Personal Protective Equipment** complete automatically;
now every course is complete, so LE can click **Ask for assessment**. L2 opens nothing, so L2
cannot ask yet.

### 4.5 Trainer assessment (written by AS for LE)

| Question                                            | Marks | LE's answer (example)                                      | AS gives |
| --------------------------------------------------- | ----- | ---------------------------------------------------------- | -------- |
| `Describe the five moments of hand hygiene. (TEST)` | 10    | `Before touching a patient, before a clean task, … (TEST)` | 8        |
| `When must you wear gloves? (TEST)`                 | 10    | `When touching blood or body fluids (TEST)`                | 7        |

Total marks **20**, passing marks **12** → LE gets **15 of 20**: passed, and the certificate is
issued automatically.

------- | ------------ | ------------- | -------------- | --------- | ------ | ------------------------- |
| 1 | 5 | 5 | 5 | 15 / 50% | Fail | voided by CO (reason) |
| 2 | 9 | 8 | 7 | 24 / 80% | Pass | counts toward eligibility |

---

## 5. End-to-end test order (all roles together)

The manuals are per role, but a real run switches between roles. Follow this order; each line
says which manual step to do. ✅ = what must exist before moving on.

| Phase | Who    | Do this                                                                                                                                                                          | Manual reference                                             |
| ----- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 0     | you    | Section 3 setup; create all accounts; grant PA                                                                                                                                   | this page                                                    |
| 1     | PA     | Create Harbourview for OW                                                                                                                                                        | [[01-PLATFORM-ADMIN-USER-GUIDE]] Steps 1–6                   |
| 2     | OW     | Accept owner invitation; settings; invite O2, AD, CO, AS, LE, L2, X; revoke X                                                                                                    | [[02-OWNER-USER-GUIDE]] Steps 1–8                            |
| 3     | each   | O2, AD, CO, AS, LE, L2 sign in and **Accept**                                                                                                                                    | each manual, "Accept the invitation"                         |
| 4     | OW     | Role change and removal tests; owner management with O2                                                                                                                          | [[02-OWNER-USER-GUIDE]] Steps 9–11                           |
| 5     | AD     | Settings, staff, role tests                                                                                                                                                      | [[03-ADMIN-USER-GUIDE]]                                      |
| 6     | CO     | Build program → courses → modules → material → requirements (check) → certificate settings → cohort → trainer → enroll LE and L2                                                 | [[04-COORDINATOR-USER-GUIDE]] Steps 1–17                     |
| 7     | LE     | Open My training; finish M1, M2, M3; see both courses complete and **Ready to ask**; click **Ask for assessment**                                                                | [[06-LEARNER-USER-GUIDE]] Steps 1–10                         |
| 8     | AS     | See Lee's automatic completions; bell → request; write and send the questions                                                                                                    | [[05-ASSESSOR-USER-GUIDE]] Steps 1–6                         |
| 8b    | LE     | Bell → answer the questions and send them                                                                                                                                        | [[06-LEARNER-USER-GUIDE]] Step 11                            |
| 8c    | AS     | Bell → mark the answers (pass) → certificate issued automatically; checks                                                                                                        | [[05-ASSESSOR-USER-GUIDE]] Steps 7–10                        |
| 9     | CO     | Progress; Assessments page; eligibility; check the automatic certificate and download it; withdraw L2; complete LE; register; reports; CSV/PDF exports; evidence pack; downloads | [[04-COORDINATOR-USER-GUIDE]] Steps 18–40                    |
| 10    | LE     | Result, progress, certificate PDF, My report, evidence pack                                                                                                                      | [[06-LEARNER-USER-GUIDE]] Steps 12–17                        |
| 11    | anyone | Public verification with the code on the PDF                                                                                                                                     | [[06-LEARNER-USER-GUIDE]] Step 18                            |
| 12    | OW/AD  | Organization export list                                                                                                                                                         | [[02-OWNER-USER-GUIDE]] Steps 12–13, [[03-ADMIN-USER-GUIDE]] |
| 13    | PA     | Suspend Harbourview → members blocked → reactivate                                                                                                                               | [[01-PLATFORM-ADMIN-USER-GUIDE]] Steps 7–10                  |
| 14    | CO     | (last) Revoke LE's certificate → learner and public verification show "revoked"                                                                                                  | [[04-COORDINATOR-USER-GUIDE]] Step 41                        |

The full chain this covers:

Organization creation → Member invitations → Program → Courses → Modules → Materials →
Requirements → Cohort → Enrollment → Materials finished → Courses completed automatically →
Learner asks for an assessment → Trainer writes questions → Learner answers → Trainer marks →
Certificate issued automatically → Progress → Eligibility → Public verification → Reports → CSV/PDF → Evidence pack → Secure
downloads → Suspension → Revocation.

---

## 6. Things that cannot be tested in the browser

| Feature                           | Why                                                                                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Making someone a platform admin   | Command line only (`npm run admin:grant`).                                                                                                 |
| Deleting an organization          | Owners have the permission, but **no page offers it**. Platform admins can suspend.                                                        |
| Emails for invitations            | None are sent. The invited person sees the invitation after signing in.                                                                    |
| "Disabled" membership status      | Shown in lists, but no page sets it.                                                                                                       |
| Expired certificates              | Need the expiry date to pass (minimum validity is 1 month). Can be seen only with old data. **Needs verification** with real time passing. |
| "Minimum days enrolled" being met | Needs days to pass after enrollment.                                                                                                       |
| AWS (S3, CloudFront, Lambdas)     | Not deployed; locally everything uses local storage.                                                                                       |
| JSON API (`/api/v1/...`)          | Used by the pages and tests; not a browser feature.                                                                                        |

---

## 7. Words you will see

| Word            | Meaning                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Organization    | A training provider. Its address is `/org/<slug>`.                                                                                                     |
| Slug            | The short name in the address, e.g. `harbourview-test`.                                                                                                |
| Program         | What a learner is certified in. Contains courses and requirements.                                                                                     |
| Course / Module | Parts of a program. Modules belong to a course.                                                                                                        |
| Cohort          | A group of learners doing one program between two dates.                                                                                               |
| Enrollment      | One learner in one cohort.                                                                                                                             |
| Trainer         | An assessor assigned to a cohort (needed before they can assess or mark courses complete there).                                                       |
| Requirement     | A rule a learner must meet to be **eligible** (courses, modules, the trainer's assessment).                                                            |
| Eligible        | All requirements met — a certificate can be issued.                                                                                                    |
| Assessment      | The learner asks once every course is complete; the trainer writes questions with marks and the passing marks; the learner answers; the trainer marks. |
| Revoke          | Take back a completion or a certificate; it stays visible but no longer counts.                                                                        |
| Evidence pack   | A ZIP with one learner's summary PDF, marked assessments, completions and certificate.                                                                 |
| Notification    | A message in the app (the bell at the top right), e.g. "questions are ready" or "answers to mark".                                                     |
| Export          | A CSV or PDF file of a report, created in the background; downloadable for 7 days by the requester only.                                               |
