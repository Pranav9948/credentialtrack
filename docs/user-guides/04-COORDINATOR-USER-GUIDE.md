# 04 — Coordinator User Guide

Back to [[README]] · Previous: [[03-ADMIN-USER-GUIDE]] · Next: [[05-ASSESSOR-USER-GUIDE]]

## Table of contents

- [A. Role introduction](#a-role-introduction)
- [B. Login and first-time setup](#b-login-and-first-time-setup)
- [C. Navigation guide](#c-navigation-guide)
- [D. Complete workflow in the correct order](#d-complete-workflow-in-the-correct-order)
  - [Part 1 — Build the program (Steps 1–14)](#part-1--build-the-program-steps-114)
  - [Part 2 — Run the cohort (Steps 15–17)](#part-2--run-the-cohort-steps-1517)
  - [Part 3 — Follow learning and readiness (Steps 18–21)](#part-3--follow-learning-and-readiness-steps-1821)
  - [Part 4 — Progress, assessments, eligibility, certificate (Steps 22–31)](#part-4--progress-assessments-eligibility-certificate-steps-2231)
  - [Part 5 — Certificate register (Steps 32–34)](#part-5--certificate-register-steps-3234)
  - [Part 6 — Reports, exports and evidence packs (Steps 35–40)](#part-6--reports-exports-and-evidence-packs-steps-3540)
  - [Part 7 — Revoking a certificate and closing the cohort (Steps 41–42)](#part-7--revoking-a-certificate-and-closing-the-cohort-steps-4142)
- [E. Feature-by-feature testing checklist](#e-feature-by-feature-testing-checklist)
- [F. Restrictions and security](#f-restrictions-and-security)
- [G. Troubleshooting](#g-troubleshooting)
- [H. Final completion checklist](#h-final-completion-checklist)

Test account: **CO — Chloe Coordinator (TEST)**. Test data: [[README#4.3 Training data|README §4.3]].

> Owners and admins see the same buttons and can do every step in this guide.

> **Training hours are removed.** Learners cannot log hours, and there are no hours pages,
> reports or requirements any more. How a course is completed:
>
> - a **normal course** completes **automatically** when the learner has finished all its
>   materials (read each file and pressed **Mark as done**; watched each video to the end);
> - a **practical course** (tick **Practical session** on the course page) is marked complete
>   **by the trainer** after the learner has done it (Steps 20–21). It never completes by itself;
> - when every course is complete, the learner **asks for an assessment**; the trainer writes the
>   questions, the learner answers in the app and the trainer marks them. A pass issues the
>   certificate **automatically**.
>
> Older hour entries stay in the database for the record, but nobody can see or change them in
> the app.

---

## A. Role introduction

**Who:** the person who runs the training at a provider.

**Responsibility:** turning a training plan into a program in the system, running cohorts,
making sure learners finish their courses and are assessed, and issuing certificates.

**Can do:**

- create and edit **programs**, **courses**, **modules**, **learning materials** (uploads),
  **credential requirements** and **certificate settings**;
- create and manage **cohorts**; assign **trainers** (assessors); **enroll**, **withdraw** and
  **complete** learners;
- follow each learner's progress through the materials (courses complete automatically);
- mark a course as a **practical session**; mark practical sessions complete and revoke
  completions;
- see every **assessment request** (menu **Assessments**) and, when needed, write the questions
  and mark the answers yourself (you are notified when neither the program nor the cohort has
  an assessor);
- choose each program's **assessor**: the person who gets every assessment request of that
  program;
- see **eligibility**; **download** and **revoke** certificates (they are issued automatically
  when the learner passes; you can still issue one by hand); use the
  **certificate register**;
- use **reports**, **export CSV/PDF**, create **evidence packs**, download **own** exports.

**Cannot do:**

- invite, change or remove people; change settings (owner/admin only);
- see other people's exports or download them (coordinators see **only their own** on My
  exports — no organization-wide table);
- use learner pages (My training etc.).

**Works with:** owner/admin (who invite people), assessors (trainers who assess),
learners.

**Finished workflow looks like:** the IPC program is built; March Intake (TEST) runs with Sam as
trainer and Lee and Lena enrolled; Lee finished the materials, asked for the assessment,
passed it and got a certificate automatically; reports and exports downloaded; an evidence pack created; and finally the
certificate is revoked as a test.

---

## B. Login and first-time setup

1. Create the CO account; set the name `Chloe Coordinator (TEST)` at **Profile**.
2. http://localhost:3000 → **Sign in** → **Dashboard** → **Pending invitations** → **Accept**
   (_Invited as Coordinator_) → `/org/harbourview-test/dashboard`, **Your role: coordinator**.
3. Later: **Dashboard → Open Harbourview Clinical Training (TEST)**.
4. **Before you start:** the database must be migrated and file storage turned on
   ([[README#3. Before you start (one-time setup)|README §3]]) — otherwise uploads and
   certificate downloads fail.
5. Access denied / suspended / 404: see [[02-OWNER-USER-GUIDE#B. Login and first-time setup]].

---

## C. Navigation guide

Coordinator menu: **Overview · Programs · Cohorts · Assessments · Certificates · Reports · Staff ·
All members**. (No Settings.) The **bell** at the top right shows unread notifications.

| Page                    | URL (`/org/harbourview-test/…`)       | Purpose                                                                                               | Changes data?   | Code (`src/app/org/[slug]/…`)                  |
| ----------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------- |
| Programs                | `programs`                            | List programs; **New program**; "My cohorts (trainer)" for assessors                                  | yes             | `programs/page.tsx`                            |
| One program             | `programs/<programId>`                | Courses, Credential requirements, Certificate settings, Cohorts, New cohort, Edit program             | yes             | `programs/[programId]/page.tsx`                |
| One course              | `courses/<courseId>`                  | Modules, Materials, Edit course                                                                       | yes             | `courses/[courseId]/page.tsx`                  |
| Assessments             | `assessment-requests`                 | Requests from learners: To do, Waiting for answers, Marked, All                                       | yes             | `assessment-requests/page.tsx`                 |
| Open a material         | `materials/<materialId>/open`         | Opens the file (new tab)                                                                              | no              | `materials/[materialId]/open/route.ts`         |
| Cohorts                 | `cohorts`                             | All cohorts; filter by Status / Program                                                               | no              | `cohorts/page.tsx`                             |
| One cohort              | `cohorts/<cohortId>`                  | Trainers, Enrollments, Enroll a learner, Manage cohort                                                | yes             | `cohorts/[cohortId]/page.tsx`                  |
| Cohort progress         | `cohorts/<cohortId>/progress`         | Live summary, requirements, learners                                                                  | no              | `cohorts/[cohortId]/progress/page.tsx`         |
| Learner progress        | `enrollments/<enrollmentId>/progress` | Progress, Eligibility, Certificate, Mark as completed, Assessments, Evidence pack, Completion history | yes             | `enrollments/[enrollmentId]/progress/page.tsx` |
| Certificates (register) | `certificates`                        | Filters by status, program, learner, number, dates                                                    | no              | `certificates/page.tsx`                        |
| One certificate         | `certificates/<certificateId>`        | Details, Download PDF, Revocation, History                                                            | yes (revoke)    | `certificates/[certificateId]/page.tsx`        |
| Reports                 | `reports?report=…`                    | Completion, Cohorts, Learner progress, Certificates; Export CSV / PDF                                 | creates exports | `reports/page.tsx`                             |
| My exports              | `reports/exports`                     | Your exports; Download                                                                                | no              | `reports/exports/page.tsx`                     |
| Staff / All members     | `staff`, `members`                    | View people (no invite or change for coordinators)                                                    | no              | `staff/page.tsx`, `members/page.tsx`           |

Shared building blocks: `src/app/org/[slug]/_training/` (`actions.ts` = all training form
actions). Rules: `src/server/training/`, database rules in `drizzle/`.

There are no hours pages any more (they were removed together with the hours API routes).

---

## D. Complete workflow in the correct order

### Part 1 — Build the program (Steps 1–14)

### Step 1 — Sign in and select the organization

**Where to go:** http://localhost:3000 → **Sign in** → **Dashboard** → accept the invitation
(first time) or **Open Harbourview Clinical Training (TEST)**.

**Expected result:** `/org/harbourview-test/dashboard`, **Your role: coordinator**.

**How to verify:** the menu has Programs, Cohorts, Certificates, Reports, Staff, All members.

**Next step:** Step 2.

### Step 2 — Open Programs

**Where to go:** menu **Programs** (`/org/harbourview-test/programs`).

**Expected result:** section **Programs** (_"No programs yet."_ at first) and **New program**.

**Next step:** Step 3.

### Step 3 — Create a program

**Where to go:** Programs → **New program**.

**What to do:** fill in → **Create program**.

**What information is required:**

| Field       | Rule               | Test value                                     |
| ----------- | ------------------ | ---------------------------------------------- |
| Name        | required, max 200  | `Infection Prevention Certificate (TEST)`      |
| Code        | optional, max 50   | `IPC-101`                                      |
| Description | optional, max 2000 | `Fictional program for UI testing.`            |
| Assessor    | optional           | Sam (any active member with the assessor role) |

**Why choose an assessor?** When a learner asks for an assessment, the program's assessor gets
the notification, for every cohort of the program, even cohorts they do not train. If you leave
it empty, the cohort's trainers are notified, and if the cohort has no trainer, the owners,
admins and coordinators are.

**Expected result:** the program appears in the list with status **active** (programs start
active; there is no separate "activate" step).

**How to verify:** click its name → program page `/org/harbourview-test/programs/<programId>`
shows the name, code, **active** badge and description. The side panel **Assessor** shows who
gets the assessment requests. To change it later: panel **Assessor** → **Choose the assessor**
→ pick a person (or _"No assessor"_) → **Save assessor**. The new assessor is notified at once of
any request still waiting for questions.

**Next step:** Step 4.

**If something goes wrong:** an error message appears under the form (e.g. a required field).

### Step 4 — Configure program details

**Where to go:** program page → bottom section **Edit program**.

**What to do:** change the description to `Fictional program for UI testing (edited).` →
**Save program**.

**Expected result:** the new description shows at the top.

**Also on this section:** **Archive program** (asks _"Archive this program? It will accept no
new cohorts or enrollments until unarchived."_). **Do not archive** the test program now — try it
on a throw-away program in section E.

**Next step:** Step 5.

### Step 5 — Create courses

**Where to go:** program page → **Courses**.

**What to do:** add two courses with the form under the list → **Add course** each time.

| Field       | Rule              | Course 1                   | Course 2                        |
| ----------- | ----------------- | -------------------------- | ------------------------------- |
| Course name | required, max 200 | `Infection Control Basics` | `Personal Protective Equipment` |
| Code        | optional, max 50  | `IPC-C1`                   | `IPC-C2`                        |

**Expected result:** numbered list `1. Infection Control Basics`, `2. Personal Protective
Equipment`, each **active**, with ↑/↓ buttons to reorder.

**How to verify:** click ↓ on course 1 then ↑ to put it back — the order changes.

**Practical session (on each course page):** open a course → **Edit course**. The box
**Practical session** decides how the course is completed. Leave it **unticked** for both test
courses — they complete automatically from their materials. The course page shows this under
**Completion**: _"Automatic - when all materials are done"_ or _"Practical - marked complete by
the trainer"_. Step 20 shows how to use it.

**Next step:** Step 6.

### Step 6 — Create modules

**Where to go:** click **Infection Control Basics** → course page `/org/harbourview-test/courses/<courseId>` → **Modules**.

**What to do:** add modules with **Module name** (required, max 200) and **Description**
(optional, max 2000) → **Add module**:

- `Hand Hygiene` — description `When and how to clean hands (TEST).`
- `Standard Precautions`

Then go back (**← Infection Prevention Certificate (TEST)**), open **Personal Protective
Equipment** and add `Donning and Doffing PPE`.

**Expected result:** modules listed with **active** badges and ↑/↓.

**How to verify:** open **Edit module** on one: you can change Name / Description (**Save
module**) or **Archive** it.

**Next step:** Step 7.

**If something goes wrong:** _"Unarchive this course to add modules."_ when the course is archived.

### Step 7 — Upload course materials

**Where to go:** course **Infection Control Basics** → section **Materials** → **Add a
material**.

**What to do:** choose the file and fill in → upload button.

**What information is required:**

| Field       | Rule                                                                                                                                 | Test value                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| File        | required; PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx) up to **25 MB**; PNG/JPEG up to **10 MB**; MP4 video up to **200 MB** | your small test PDF            |
| Title       | required                                                                                                                             | `Hand Hygiene Guide (TEST)`    |
| Description | optional                                                                                                                             | `Fictional guide for testing.` |
| Module      | optional (default **Whole course**)                                                                                                  | `Hand Hygiene`                 |

**Expected result:** a progress bar, then the material shows with status **waiting for
upload** → **being checked** → **available**.

**How to verify:** the row shows file name, type ("PDF") and size; **Open** opens it in a new
tab. **Manage** lets you edit Title/Description (**Save**), **Archive** it (_"Archive this
material? Learners will no longer be able to open it."_) or **Replace with a new version**.

**Add the other two test materials the same way** ([[README#4.4 Course materials (finished by LE)|README §4.4]]):
`Standard Precautions Video (TEST)` (a short MP4, module `Standard Precautions`) in this course,
and `PPE Donning and Doffing Guide (TEST)` (a PDF, module `Donning and Doffing PPE`) in the
course **Personal Protective Equipment**.

**Why this matters:** a course completes **automatically** only when the learner has finished
**all** of its available materials. A course **without** materials never completes by itself —
tick **Practical session** on that course so its trainer can mark it complete.

**Next step:** Step 8.

**If something goes wrong (status "rejected" with a reason):** _"The file's content does not
match its type."_, _"The file is too large."_, _"This file type is not allowed."_, _"Office files
with macros are not allowed."_, _"Encrypted files are not allowed."_, _"The file is empty."_,
_"The upload took too long. Please add the file again."_ Also: _"Choose a file."_. If uploads fail
completely, file storage is off ([[README#3.2 Turn on local file storage|README §3.2]]). Limit: 30
upload actions per 10 minutes per user. Each organization can store up to **20 GB** of
materials in total (_"Your organization's storage limit (20 GB) has been reached."_).

**Videos (optional test):** upload a short **.mp4** file the same way. Only MP4 is accepted
(not .mov, .avi or .webm). A video shows **▶ Watch video** (plays inside the page) and
**Download** instead of **Open**. A video that is damaged, or is really another format renamed to
.mp4, is rejected with _"The file is damaged or incomplete."_ or _"The file's content does not
match its type."_. Large videos take a little longer in **being checked**.

### Step 8 — Check the trainer's assessment requirement

**Where to go:** program page → **Credential requirements** (_"To get the certificate, a learner
completes every course and passes the trainer's assessment. Courses are added here
automatically."_).

**Expected result:** the list already shows _"Pass the trainer's assessment (questions written
and marked by the trainer)"_. Every new program gets it automatically; you do not create
assessments, criteria or pass marks any more — the trainer writes the questions for each learner.

**If something goes wrong:** the line is missing → it was removed; click **Require the trainer's
assessment** (_"Learners must pass the assessment their trainer writes for them."_).

**Next step:** Step 9.

### Step 9 — Check the course requirements

**Expected result:** every course you created in Step 5 is listed as _"Complete course …"_. They
were added automatically when you created the courses.

**Note:** if you archive a course, its requirements are removed automatically; when you make it
active again, it is required again.

**Next step:** Step 10.

### Step 10 — (Optional) Require a module

**What to do:** **Require module** → Module (shown as "Course — Module")
`Personal Protective Equipment — Donning and Doffing PPE`.

**Expected result:** the list shows _"Complete module Donning and Doffing PPE (Personal Protective
Equipment)"_ with **Remove** (asks _"Remove this requirement?"_).

There is no hours, minimum-duration or "pass assessment X" requirement any more. Old ones were
archived: they are no longer listed and no longer count.

**Important:** the **Mark complete** buttons on a learner's page appear **only** for
**practical** courses (and their modules) that are listed here as requirements.

**Next step:** Step 11.

### Step 11 — (Nothing to do) No minimum duration any more

The old **minimum duration** rule was removed. A learner can become eligible on the day they
finish their courses and pass the assessment.

**Next step:** Step 12.

### Step 12 — Configure certificate settings

**Where to go:** program page → **Certificate settings**.

**What to do:** **Certificate title** (required, max 200) `Certificate in Infection Prevention
(TEST)`; **Valid for (months, 1-120; leave empty for never expires)** `12` → **Save certificate
settings**.

**Expected result:** shows _Certificate title …_ and _Valid for 12 months after issue_.

**Next step:** Step 13.

### Step 13 — Check the program is active

**What to do:** the badge next to the program name must say **active**. If it says archived,
use **Unarchive program** (Edit program section).

**Next step:** Step 14.

### Step 14 — Check courses are active

**What to do:** all courses and modules show **active** (archived ones cannot be required or
completed).

**Next step:** Part 2.

### Part 2 — Run the cohort (Steps 15–17)

### Step 15 — Create a cohort and set its dates

**Where to go:** program page → **New cohort**.

**What to do:** fill in → **Create cohort**.

| Field           | Rule                        | Test value                     |
| --------------- | --------------------------- | ------------------------------ |
| Name            | required, max 200           | `March Intake (TEST)`          |
| Start date      | required                    | **about 30 days before today** |
| End date        | required, after the start   | **about 60 days after today**  |
| Starting status | Planned (default) or Active | **Active**                     |

**Expected result:** the cohort appears under **Cohorts** with dates and **active** badge.

**How to verify:** click it → cohort page with a **Training progress** panel linking to
**Cohort progress** and the program.

**Why Active:** learners see their program and materials, and courses complete automatically,
only while the cohort is **active**. If you chose Planned, use **Start cohort (active)** under
**Manage cohort**.

**Also on Manage cohort:** edit Name / Start date / End date → **Save cohort**; **Mark completed**
(_"…It can no longer be changed."_) and **Cancel cohort** (_"Active enrollments will be withdrawn.
This cannot be undone."_). Do **not** use those now.

**Next step:** Step 16.

### Step 16 — Assign the assessor as trainer

**Where to go:** cohort page → **Trainers**.

**What to do:** **Assessor** = `Sam Assessor (TEST) <you+ct-assessor@…>` → **Assign trainer**.

**Expected result:** Sam appears under Trainers with a **Remove** button.

**How to verify:** as AS, **Programs** now shows **My cohorts (trainer)** with this cohort.

**If something goes wrong:** _"No assessors available to assign. Trainers must be active members
with the assessor role."_ — ask the owner to invite an assessor.

**Next step:** Step 17.

### Step 17 — Enroll learners

**Where to go:** cohort page → **Enroll a learner**.

**What to do:** **Learner** = Lee Learner (TEST) → **Enroll**; then Lena Learner Two (TEST) →
**Enroll**.

**Expected result:** both under **Enrollments** with **active** badges, _"Enrolled <date>"_, and
buttons **Complete** and **Withdraw** (with an optional note).

**How to verify:** the learner name links to the learner progress page.

**If something goes wrong:** _"No learners available. Invite people as learners on the Members
page first."_; _"This cohort is not open for new enrollments (it must be planned or active, in an
active program)."_

**Next step:** now the **learner** studies the materials ([[06-LEARNER-USER-GUIDE]] Steps 1–9). Then Step 18.

### Part 3 — Follow learning and readiness (Steps 18–21)

### Step 18 — Watch the cohort's progress

**Where to go:** cohort page → **Training progress** → **Cohort progress**
(`/org/harbourview-test/cohorts/<cohortId>/progress`).

**Expected result:** a live summary and the learner list. Lee's progress bar grows as Lee
finishes materials; L2 stays at the start. There are **no hours columns**.

**Next step:** Step 19.

### Step 19 — Check the automatic completions

**Where to go:** click **Lee Learner (TEST)** → **Completion history**.

**Expected result:** _course: Infection Control Basics_, its modules, _module: Donning and
Doffing PPE_ and _course: Personal Protective Equipment_, each with the note _"Completed
automatically: all materials completed"_. Nobody pressed a button for these.

**If something goes wrong:** a course is missing → one of its materials is not done yet (a video
must be watched to the end), or the material is not linked to that course.

**Next step:** Step 20.

### Step 20 — (Only for hands-on training) Make a course practical

A **practical session** is training the learner does in person (for example putting on PPE while
the trainer watches). The system cannot know when that is done, so the **trainer** marks it.
In the test this is optional — use a throw-away course, not the two test courses.

**Where to go:** program page → **Courses** → open the course → the **Edit course** panel.

**What to do:** tick **Practical session** → **Save course**.

**Expected result:** _"Course saved."_; under **Completion** the course page shows
_"Practical - marked complete by the trainer"_. From now on finishing its materials does **not**
complete it. Untick the box to make it a normal course again.

**Who can do this:** owner, admin and coordinator. Assessors and learners cannot.

**Next step:** Step 21.

### Step 21 — (Only for practical courses) Mark a practical session complete

**Where to go:** learner progress → **Practical sessions**.

**What to do:** after the learner has done the practical, click **Mark complete: …** for the
practical course or module.

**Expected result:** the button disappears; **Completion history** lists it with **your name and
the date** and a **Revoke** button (confirm _"Revoke this completion? It stays in the history."_).

**Who can do this:** owner, admin, coordinator, and an assessor who is an **assigned trainer** of
the learner's cohort. Learners can see whether it is done, but they can never mark it.

**If something goes wrong:**

- no **Practical sessions** section → the course is not ticked as practical, it is not a
  requirement, or it is already completed;
- _"Only practical courses can be marked complete by hand. Other courses complete automatically
  when the learner finishes their materials."_ → the course is a normal course (Step 20);
- _"This course is already marked as completed for this learner."_; only active enrollments can
  get completions.

**Next step:** Part 4.

### Part 4 — Progress, assessments, eligibility, certificate (Steps 22–31)

### Step 22 — Track cohort progress

**Where to go:** cohort page → **Progress →** (`cohorts/<cohortId>/progress`).

**Expected result:** **Summary** (updates live while the page is open), **Requirements**, and
the learner list with links. Expand a learner to see each requirement's status.

**Next step:** Step 23.

### Step 23 — Open a learner's progress

**Where to go:** click **Lee Learner (TEST)** (from the cohort page or cohort progress).

**Expected result:** sections **Progress** (bar), **Eligibility**,
**Certificate**, **Mark as completed**, **Assessments**, **Evidence pack**, **Completion history**.
Note at the top: _"Progress only - not a credential decision."_

**Next step:** Step 24.

### Step 24 — See the learner's assessment

**Where to go:** learner progress → **Assessments**.

**Expected result:** before Lee asks: nothing yet. After Lee asks ([[06-LEARNER-USER-GUIDE]]
Step 10): Lee's request with its status (**New request**, **Waiting for answers**, **Ready to
mark**, **Passed** or **Not passed**) and a link to open it. L2 (courses not finished) cannot ask
yet — the database refuses it too.

**Next step:** Step 25.

### Step 25 — Follow all requests on the Assessments page

**Where to go:** menu **Assessments** (`assessment-requests`).

**Expected result:** tabs **To do** (new requests and answers to mark), **Waiting for answers**,
**Marked** and **All**. Click a request to see the learner's details (name, email, program,
cohort, courses completed), the **Timeline**, the questions and answers, and the result.

**Note:** who gets the notification, in this order:

1. the **program's assessor** (Step 3), if one is chosen and is still an active assessor;
2. otherwise the cohort's trainers who are assessors;
3. otherwise the owners, admins and coordinators. You can then write the questions and mark
   the answers yourself on the same page.

Sam does the assessment ([[05-ASSESSOR-USER-GUIDE]] Steps 5–7).

**Next step:** Step 26.

### Step 26 — (Nothing to do) No voiding any more

Questions cannot be changed after they are sent, and marks cannot be changed after they are
saved. If a learner does not pass, they ask for a new assessment.

**Next step:** Step 27.

### Step 27 — Review eligibility

**Where to go:** learner progress → **Eligibility**.

**Expected result:** **Eligible** — _"All requirements are met."_ with a checklist: Course,
Module, Trainer's assessment — all met.

**If not eligible:** the checklist says what is missing, e.g. _"Not passed yet — the trainer's
assessment must be passed."_, _"Pending — completed automatically when all its materials are
done, or recorded by staff."_, or _"No requirements are configured for this program yet."_

**Next step:** Step 28.

### Step 28 — Check the certificate was issued automatically

**Where to go:** learner progress → **Certificate**.

**Expected result:** when Lee passed the assessment, the certificate was issued automatically. It
shows its number (format like `CT-2026-…`), issue date, _"Expires <date>"_ (12 months later) and
a **Download PDF** link.

**If there is no certificate:** a requirement was not met when the learner passed (for example a
module requirement added later). When everything is met, use **Issue certificate** → confirm
_"Issue the certificate now? Eligibility is checked again by the database."_

**Next step:** Step 29.

### Step 29 — Download the certificate PDF

**What to do:** click **Download PDF**.

**Expected result:** the PDF opens/downloads (the first download creates and stores it). It
shows the certificate title, Lee's name, the number, dates and a **verification code/link**.
The verification code is **never shown on screen** — only on the PDF.

**If something goes wrong:** _"Certificate downloads are not available right now."_ → file
storage is off ([[README#3.2 Turn on local file storage|README §3.2]]).

**Next step:** Step 30.

### Step 30 — Withdraw an enrollment

**Where to go:** cohort page → Enrollments → **Lena Learner Two (TEST)** → optional note
`Left the course (TEST)` → **Withdraw** → confirm _"Withdraw this learner from the cohort? This
cannot be undone."_

**Expected result:** Lena shows **withdrawn** with _"withdrawn <date> (staff)"_ and the note.

**How to verify:** Lena's progress page says _"Enrollment withdrawn — not eligible."_

**Next step:** Step 31.

### Step 31 — Complete an enrollment

**What to do:** for Lee (after the certificate) click **Complete** → confirm _"Mark this
enrollment as completed? This cannot be undone."_

**Expected result:** **completed** with _"completed <date>"_. Completed enrollments accept no new
completions or assessment requests; the certificate remains valid.

**Next step:** Part 5.

### Part 5 — Certificate register (Steps 32–34)

### Step 32 — View the certificate register

**Where to go:** menu **Certificates** (`/org/harbourview-test/certificates`).

**Expected result:** heading **Certificate register**, a summary (_"N issued · N valid · N
expiring within 90 days"_), status tabs with counts (All, Valid, Expiring soon (90 days), Within
60 days, Within 30 days, Expired, Revoked, No expiry date), **Filters** and **Certificates**.

**What to do:** try **Filters**: Status, Program, Learner (name or email) `Lee`, Certificate
number, Issued from/to, Expires from/to, Sort by (Newest first, Oldest first, Expiry date
(soonest first), Certificate number, Holder name), Per page → **Apply filters**; **Reset filters**.

**Next step:** Step 33.

### Step 33 — Open one certificate

**What to do:** click the certificate → `certificates/<certificateId>`.

**Expected result:** **Details**, **Download PDF**, **Revocation** (form while not revoked),
**History**.

**Next step:** Step 34.

### Step 34 — Expiring and expired certificates

**What to do:** click **Expiring soon (90 days)**, **Within 30 days**, **Expired**.

**Expected result:** with test data: Lee's certificate is valid for 12 months, so these lists
show e.g. _"No certificates expire in the next 30 days."_ / _"No certificates have expired."_

**Note:** an expired certificate cannot be produced quickly (minimum validity 1 month) — mark as
**Needs verification** when time passes.

**Next step:** Part 6.

### Part 6 — Reports, exports and evidence packs (Steps 35–40)

### Step 35 — Open reports

**Where to go:** menu **Reports** (`/org/harbourview-test/reports`).

**Expected result:** tabs **Completion**, **Cohorts**, **Learner progress**, **Certificates** (each has its own address `?report=…`), buttons **Export CSV**, **Export PDF**
and a **My exports** link. Figures are calculated when the page loads.

**Next step:** Step 36.

### Step 36 — Apply filters

**What to do:** on **Learner progress**: Program = IPC, Cohort = March Intake (TEST), **Learner
(name or email)** `Lee` → **Apply filters**.

**Expected result:** "Active filters: …" shows your choices; the table shrinks; paging and **Per
page** (25, 50, 100) work.

**If something goes wrong:** invalid address parameters show a message and are ignored.

**Next step:** Step 37.

### Step 37 — Generate a CSV export

**What to do:** on any report tab click **Export CSV** (it exports **this report with the filters
on screen**).

**Expected result:** you are taken to **My exports** (`reports/exports?export=<id>`) with a notice
for the new export. Small CSVs (≤ 2,000 rows) are ready immediately → **Download CSV**.

**Next step:** Step 38.

### Step 38 — Generate a PDF export

**What to do:** back on Reports → **Export PDF**.

**Expected result:** My exports shows it **Waiting to start.** / **Being created.** Refresh the
page (or run `npm run exports:worker`) → **Download PDF**.

**If something goes wrong:** _"You already have 2 exports in progress. Please wait until one of
them finishes."_; _"Your organization already has 5 exports in progress…"_; _"Too many export
requests. Please wait a few minutes and try again."_; _"This report is too long for a PDF (200
pages at most)…"_; _"Exports are not available right now."_ (file storage off).

**Next step:** Step 39.

### Step 39 — Generate an evidence pack

**Where to go:** Lee's learner progress page → **Evidence pack** → **Create evidence pack**.

**Expected result:** you are taken to My exports with the new export (type evidence pack, ZIP).
The page explains: a ZIP with the learner's summary (PDF), marked trainer assessments, course
completions (CSV), the certificate PDF (if not revoked) and a manifest; kept for **7 days**;
only you can download it.

**Next step:** Step 40.

### Step 40 — Open My exports, download and verify the files

**Where to go:** **My exports** (`/org/harbourview-test/reports/exports`).

**What to do:** download the CSV, PDF and ZIP.

**Expected result:** table columns Report, Status, Requested, Started, Completed, Expires, Rows,
Size, and a **Download CSV/PDF/ZIP** link when ready. Coordinators see **only their own** exports
(no organization table).

**How to verify the files:**

- CSV opens in Excel; rows match the report on screen.
- PDF shows the same report with the filters.
- ZIP contains the summary PDF, CSV files, the certificate PDF and a manifest.

**If something goes wrong:** _"This download is not available. It may have expired - you can
request a new export."_; _"Too many downloads. Please wait a few minutes and try again."_;
_"Downloads are temporarily unavailable…"_; status **Expired - request a new export.** after 7
days.

**Next step:** Part 7 (at the end of the whole test run).

### Part 7 — Revoking a certificate and closing the cohort (Steps 41–42)

### Step 41 — Revoke a certificate (do this last)

**Where to go:** **Certificates** → Lee's certificate → **Revocation** (or learner progress →
Certificate).

**What to do:** **Reason (5-500 characters, required)** `Issued in error during testing (TEST)` →
**Revoke certificate** → confirm _"Permanently revoke certificate <number>? This cannot be undone."_

**Expected result:** the certificate shows **Revoked**, with _Revoked on_, _Revoked by_, _Reason
(staff only)_. The learner can no longer download it; public verification says it is revoked.

**If something goes wrong:** _"A revocation reason must be 5 to 500 characters"_; _"This
certificate has already been revoked"_.

**Next step:** Step 42.

### Step 42 — (Optional) Mark the cohort completed

**Where to go:** cohort page → **Manage cohort** → **Mark completed** → confirm.

**Expected result:** _"This cohort is completed and can no longer be changed."_

---

## E. Feature-by-feature testing checklist

### E1. Programs

- [ ] Create program → active.
- [ ] Edit name/code/description → saved.
- [ ] Create a throw-away program `Archive Test (TEST)` → **Archive program** → badge archived; **New cohort** replaced by _"Unarchive this program to add cohorts."_ → **Unarchive program**.

### E2. Courses and modules

- [ ] Add 2 courses; reorder with ↑/↓.
- [ ] Edit course (name, code, description) → **Save course**.
- [ ] Add 3 modules; reorder; edit; archive one throw-away module and unarchive it.
- [ ] Archive a throw-away course → _"Unarchive this course to add modules."_

### E3. Materials

- [ ] Upload PDF → available; Open works.
- [ ] Upload a short MP4 → available; Watch video works.
- [ ] Edit title; Replace with new version; Archive.
- [ ] Negative: upload a renamed `.txt` as `.pdf` → rejected _"The file's content does not match its type."_
- [ ] Negative: file over the limit → refused.

### E4. Trainer assessments

- [ ] A new program lists _"Pass the trainer's assessment"_ automatically.
- [ ] **Assessments** page: tabs To do, Waiting for answers, Marked, All; a request shows the
      learner's details and the timeline.
- [ ] A program with an assessor: only that assessor gets the notification, also for a cohort
      they do not train.
- [ ] A program without an assessor and a cohort without an assessor trainer: you get the
      notification and can send questions and mark answers yourself (optional).

### E5. Requirements and certificate settings

- [ ] Courses are required automatically; module requirement added; Remove works
      (confirmation); no hours, minimum-duration or "pass assessment X" option.
- [ ] Archiving a course removes its requirements; making it active requires it again.
- [ ] Certificate title and validity saved; empty validity = "Never expires".

### E6. Cohorts

- [ ] Create Active cohort.
- [ ] Edit dates; Start cohort (from Planned) on a throw-away cohort.
- [ ] Assign / remove trainer.
- [ ] Enroll 2 learners; Withdraw one with note; Complete one.
- [ ] Cohorts page filters (Status, Program) → **Filter**.

### E7. Learning progress

- [ ] Cohort progress shows learners without hours columns.
- [ ] Lee's courses completed automatically after the materials (Completion history).
- [ ] L2 (courses not finished) cannot ask for an assessment.
- [ ] Opening a file alone does not complete it (the learner presses **Mark as done**).
- [ ] (Optional) A throw-away course ticked **Practical session**: not completed from its
      materials; **Mark complete** works on the learner page.

### E8. Progress, completions, assessments

- [ ] Cohort progress page (live summary).
- [ ] A normal course has no **Mark complete** button; a practical one has (optional).
- [ ] Revoke a completion (optional).
- [ ] Lee's request and result appear under **Assessments** on the learner progress page.

### E9. Eligibility and certificates

- [ ] Eligibility shows Eligible.
- [ ] Certificate issued automatically after the pass; Download PDF.
- [ ] Register filters, tabs, sort, paging; certificate detail.
- [ ] Revoke (last).

### E10. Reports and exports

- [ ] All four tabs; filters; per page.
- [ ] Export CSV (immediate) and PDF (background) → download.
- [ ] Evidence pack → download ZIP and check contents.
- [ ] Negative: request 3 PDF exports quickly → "You already have 2 exports in progress…".

---

## F. Restrictions and security

| Attempt                                 | Expected                                                                      |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| Open **Settings** by URL                | Access denied                                                                 |
| Invite / change / remove members        | No controls on Staff / All members                                            |
| See another person's exports            | Not shown (coordinators see only their own)                                   |
| Download another person's export by URL | Refused (not found / not available)                                           |
| Open `/org/other-org-test/...`          | 404                                                                           |
| Enroll a staff member                   | Only learners appear in the list (_"Only learners can be enrolled"_)          |
| Assign a learner as trainer             | Only assessors appear (_"Only active assessors can be assigned as trainers"_) |
| Change a completed/cancelled cohort     | _"This cohort is completed and can no longer be changed."_                    |
| Issue a second valid certificate        | _"This enrollment already has a valid certificate."_                          |
| Learner pages (`/my-training` …)        | Access denied                                                                 |

Information visible: all training data of the organization; verification codes are never shown
on screen.

---

## G. Troubleshooting

| Problem                                              | What to do                                                                                                                     |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Upload stuck on "waiting for upload"                 | File storage off, or the upload was interrupted; after 30 minutes it becomes "rejected (abandoned)". Add it again.             |
| Material "rejected"                                  | Read the reason (Step 7); use a real PDF/DOCX etc.                                                                             |
| No "Mark complete" button                            | The course is not practical (Step 20), not a requirement, already completed, or the enrollment is not active.                  |
| Learner cannot ask for an assessment                 | Not every required course is complete yet, one is already open, or the enrollment is not active.                               |
| Nobody answered a request                            | The cohort has no assessor as trainer: assign one (Step 16), or write the questions yourself on **Assessments**.               |
| No certificate after a pass                          | A requirement is still not met; when it is, use **Issue certificate**.                                                         |
| Course does not complete for a learner               | Every material of the course must be done (videos watched to the end); a course without materials must be practical (Step 20). |
| Export "Waiting to start." for long                  | Refresh My exports or run `npm run exports:worker`.                                                                            |
| Download refused                                     | Only the requester can download; links expire after 7 days.                                                                    |
| "Certificate downloads are not available right now." | Turn on file storage (README §3.2).                                                                                            |
| Reports show "…unavailable"                          | Database problem; check `npm run db:start` and the dev terminal.                                                               |

---

## H. Final completion checklist

- [ ] Program, 2 courses, 3 modules, 3 materials created.
- [ ] Requirements checked (courses + trainer's assessment, automatic; 1 module) and
      certificate settings configured.
- [ ] Cohort created (active), trainer assigned, 2 learners enrolled.
- [ ] Lee's courses completed automatically; L2 cannot ask for an assessment yet.
- [ ] Lee's assessment followed on **Assessments** (asked, questions, answers, passed).
- [ ] Learner eligible; certificate issued automatically and PDF downloaded.
- [ ] One enrollment withdrawn, one completed.
- [ ] Certificate register explored with filters.
- [ ] Reports filtered; CSV, PDF and evidence pack downloaded and checked.
- [ ] Certificate revoked at the end.
- [ ] Restrictions in section F confirmed.
