# 06 — Learner User Guide

Back to [[README]] · Previous: [[05-ASSESSOR-USER-GUIDE]]

## Table of contents

- [A. Role introduction](#a-role-introduction)
- [B. Login and first-time setup](#b-login-and-first-time-setup)
- [C. Navigation guide](#c-navigation-guide)
- [D. Complete workflow in the correct order](#d-complete-workflow-in-the-correct-order)
  - [Part 1 — Study the materials (Steps 1–9)](#part-1--study-the-materials-steps-19)
  - [Part 2 — Assessment, certificate and report (Steps 10–17)](#part-2--assessment-certificate-and-report-steps-1017)
  - [Part 3 — Public verification (Step 18)](#part-3--public-verification-step-18)
- [E. Feature-by-feature testing checklist](#e-feature-by-feature-testing-checklist)
- [F. Restrictions and security](#f-restrictions-and-security)
- [G. Troubleshooting](#g-troubleshooting)
- [H. Final completion checklist](#h-final-completion-checklist)

Test accounts: **LE — Lee Learner (TEST)** (main), **L2 — Lena Learner Two (TEST)** (negative
tests). Test data: [[README#4.4 Course materials (finished by LE)|README §4.4]].

> **No training hours.** Learners do **not** log hours any more — hours typed in by hand could be
> wrong or faked. Instead:
>
> 1. you **read each file** and press **Mark as done**, and you **watch each video to the end**;
> 2. when every material of a course is done, the course is completed **automatically**;
> 3. a **practical session** (hands-on training) is different: your **trainer** marks it complete
>    after watching you do it. You can see if it is done, but you cannot mark it yourself;
> 4. when your courses are done, you **ask for your assessment**; your trainer sends you questions,
>    you answer them in the app and your trainer marks them. If you pass, your certificate is
>    issued automatically.

---

## A. Role introduction

**Who:** a person doing the training (student, trainee, staff member being trained).

**Responsibility:** working through the course materials in order and following their progress
until they earn a certificate.

**Can do:**

- see their programs and open the **course materials** (files and videos);
- see their own progress: which materials are done, which courses are completed, and whether
  their trainer has marked a practical session complete;
- **ask for an assessment** once every course is complete;
- **answer the trainer's questions** and send the answers;
- see their marks and the trainer's feedback, and get **notifications** (the bell);
- see and **download their own certificate PDF** (unless revoked);
- see **My report** and create their own **evidence pack** (ZIP) and download it.

**Cannot do:**

- log, edit or delete training hours (removed for everyone);
- ask for an assessment before every course is complete;
- change answers after sending them, or mark their own answers;
- mark a course or a practical session complete or issue certificates;
- see other learners; see staff pages (Programs, Cohorts, Certificates register, Reports, Staff,
  Members, Settings);
- use **My exports** (`/reports/exports`) — learners' evidence packs are on **My report**.

**Works with:** the coordinator (enrolls them) and the assessor/trainer (writes the questions
and marks the answers).

**How a course gets completed:**

| Material type | Counts as done when…                                        |
| ------------- | ----------------------------------------------------------- |
| File (PDF…)   | you **open** it and press **Mark as done**                  |
| Video         | you **watch it to the end** (skipping ahead does not count) |

When **every** material of a course is done, the course (and each finished module) is completed
**automatically**. A course without materials is completed by your trainer instead.

**Finished workflow looks like:** Lee finished all materials, both courses completed by
themselves, Lee asked for the assessment, answered the trainer's questions and passed, has a
downloaded certificate PDF and an evidence pack ZIP,
and the certificate verifies publicly.

---

## B. Login and first-time setup

1. Go to http://localhost:3000 → **Create account** → enter your email (for example
   `you+ct-learner@yourmail.com`) and a password → enter the code from the email.
2. Header **Profile** → name `Lee Learner (TEST)` → save → _"Your name has been updated."_
3. **Dashboard** → **Pending invitations** → _Invited as Learner · expires …_ → **Accept** →
   `/org/harbourview-test/dashboard`, **Your role: learner**.
4. Later visits: **Sign in** → **Dashboard** → **Open Harbourview Clinical Training (TEST)**.
5. Forgot password: sign out → **Sign in** → "Forgot password" on the sign-in screen.

**If something goes wrong:** no invitation → the email must match exactly the one the owner
invited; _"This invitation is no longer available."_ → it was revoked or expired (14 days); ask
for a new one.

---

## C. Navigation guide

Learner menu: **Overview · My training · My progress · My certificates · My report**.

| Page              | URL (`/org/harbourview-test/…`)    | What you do there                                       | Code (`src/app/org/[slug]/…`)               |
| ----------------- | ---------------------------------- | ------------------------------------------------------- | ------------------------------------------- |
| Overview          | `dashboard`                        | Organization home; your role                            | `dashboard/page.tsx`                        |
| My training       | `my-training`                      | Your programs with a progress bar                       | `my-training/page.tsx`                      |
| Program materials | `my-training/programs/<programId>` | Courses in order; open files, watch videos              | `my-training/programs/[programId]/page.tsx` |
| Open a material   | `materials/<materialId>/open`      | Opens the file in a new tab (does **not** mark it done) | `materials/[materialId]/open/route.ts`      |
| My progress       | `my-progress`                      | Progress, requirements, **Trainer assessment**          | `my-progress/page.tsx`                      |
| My assessment     | `my-assessments/<requestId>`       | Answer the questions; see your result                   | `my-assessments/[requestId]/page.tsx`       |
| Notifications     | `notifications` (the bell)         | Your notifications; **Mark as read**                    | `notifications/page.tsx`                    |
| My certificates   | `my-certificates`                  | Your certificates; **Download PDF**                     | `my-certificates/page.tsx`                  |
| My report         | `my-report`                        | Summary; **Evidence packs** (create + download)         | `my-report/page.tsx`                        |
| Public check      | `/verify` (no sign-in)             | Check a certificate code                                | `src/app/verify/page.tsx`                   |

There is no hours page any more: the old address `my-hours` shows "page not found".

Permissions: `learner` = `org:view`, `records:view-own` (`src/server/authz/permissions.ts`).
The database only ever shows a learner their **own** rows. The app cannot read or add hour
entries at all any more (`drizzle/0043_practical_courses_remove_hours.sql`).

---

## D. Complete workflow in the correct order

Before you start, the coordinator must have built the program, uploaded the materials, created
the **active** cohort and **enrolled** you ([[04-COORDINATOR-USER-GUIDE]] Steps 1–17).

### Part 1 — Study the materials (Steps 1–9)

### Step 1 — Sign in

**Where to go:** http://localhost:3000 → **Sign in**.

**Expected result:** **Dashboard** with _"Welcome, Lee Learner (TEST)"_.

**Next step:** Step 2.

### Step 2 — Accept the invitation

See section B, point 3. **Expected result:** **Your role: learner**.

**Next step:** Step 3.

### Step 3 — Open the organization and check the menu

**Expected result:** menu shows only Overview and the four **My** pages (My training, My
progress, My certificates, My report).

**How to verify:** no Programs, Cohorts, Reports or Staff links, and **no hours page**.

**Next step:** Step 4.

### Step 4 — Open My training

**Where to go:** menu **My training** (`/org/harbourview-test/my-training`).

**Expected result:** a card for **Infection Prevention Certificate (TEST)** with your cohort
(_March Intake (TEST)_), a progress percentage and a **Start learning** button. A short "how it
works" strip explains: study the materials → courses complete → take the assessment → get your
certificate.

**If something goes wrong:** _"No programs yet"_ → ask the coordinator to enroll you.

**Next step:** Step 5.

### Step 5 — Open the program

**What to do:** click **Start learning**.

**Expected result:** the program page lists the courses **in order**. Each course shows its
percentage and its materials. Each material shows **Not started**, **Started - not finished**
or **Completed**.

**If something goes wrong:** _"No materials yet"_ → the coordinator has not uploaded any, or a
file is still being checked or was archived.

**Next step:** Step 6.

### Step 6 — Read a file and mark it done (M1)

**What to do:** at **Hand Hygiene Guide (TEST)** click **Open**. Read it. Come back to the
program page and click **Mark as done**.

**Expected result:** the PDF opens in a new tab. Back on the program page the material shows
**Opened - not marked done** (opening alone does **not** complete it). After **Mark as done** it
shows **Completed** and the button changes to **Open again**.

**Note:** **Mark as done** stays greyed out until you have opened the file.

**Next step:** Step 7.

### Step 7 — Watch a video (M2)

**What to do:** at **Standard Precautions Video (TEST)** click **Watch video** and let it play
**to the end**.

**Expected result:** while playing you may see _"Saving your progress…"_; at the end the video
shows **Completed** and the button changes to **Watch again**. **Download** saves the video file
instead (downloading does **not** count as watching).

**Note:** jumping to the end does not count — the video must be watched. Watching works for
2 hours at a time; if it stops after that, reload the page and click **Watch video** again. If
your test data uses a second PDF instead of a video, **Open** it and press **Mark as done**.

**Next step:** Step 8.

### Step 8 — See Course 1 complete itself

**Expected result:** **Infection Control Basics** shows **100%** and **Completed**. You did not
press any "complete" button — it happened because all its materials are done.

**Next step:** Step 9.

### Step 9 — Finish Course 2 (M3)

**What to do:** open **PPE Donning and Doffing Guide (TEST)**, read it, press **Mark as done**.
Then go back to **My training**.

**Expected result:** both courses completed. In the program card, under **Assessment**, the
badge says **Ready to ask** with _"All your courses are complete. Ask for your assessment - your
trainer will send you the questions."_ and an **Ask for assessment** button.

**Before finishing the courses** the badge says **Finish your courses first** with _"When every
course is complete you can ask your trainer for your assessment."_ and there is no button (L2
still sees this).

**Next step:** Part 2.

### Part 2 — Assessment, certificate and report (Steps 10–17)

### Step 10 — Ask for your assessment

**What to do:** on **My training**, in the program card, click **Ask for assessment** → confirm
**Ask for assessment** in the dialog _"Ask for your assessment?"_.

**Expected result:** _"Your request was sent. Your trainer will send you the questions."_ The
badge changes to **Waiting for questions**. Your trainer gets a notification.

**If something goes wrong:** _"Finish all your courses before asking for an assessment"_ → a
course is not complete yet. _"You have already asked for an assessment"_ → one is already open.

**Next step:** wait for the trainer to send the questions ([[05-ASSESSOR-USER-GUIDE]] Step 6), then
Step 11.

### Step 11 — Answer the questions

**Where to go:** the **bell** at the top right → notification _"Your assessment for <program> is
ready. Answer the questions and send them to your trainer"_, or **My training** → **Answer the
questions** (`my-assessments/<requestId>`).

**What to do:** under **Answer the questions** type an answer for every question (each shows how
many marks it is worth), for example `Before touching a patient, before a clean task, … (TEST)`
and `When touching blood or body fluids (TEST)`. Click **Send my answers** → confirm **Send
answers** in the dialog _"Send your answers?"_.

**Expected result:** _"Your answers were sent to your trainer."_ The page shows **Your answers**
(read only) and _"Waiting for your trainer to mark them."_

**If something goes wrong:** every question must be answered; you cannot change answers after
sending them.

**Next step:** wait for the trainer to mark them ([[05-ASSESSOR-USER-GUIDE]] Step 7), then Step 12.

### Step 12 — See your result

**Where to go:** bell → notification _"You passed the <program> assessment (15 of 20 marks)…"_,
or **My training** → **See your result**.

**Expected result:** **Your result**: _"You passed. You are qualified!"_ with _15 of 20 marks
(passing marks: 12)_, the marks for each answer and the trainer's feedback. The program card on
**My training** says **Passed** and links to **My certificates**. On **My progress** the
**Trainer assessment** card shows **Passed** with _"Latest result: 15 of 20 marks (passing marks:
12)"_, and the requirement _"Pass the trainer's assessment"_ is met.

**If you did not pass:** the result says _"Not passed this time."_ and the card shows **Not passed

- ask again**: you can ask for a new assessment.

**Next step:** Step 13.

### Step 13 — Check the completion history

**Expected result:** **Completion history** lists the courses and modules with the note
_"Completed automatically: all materials completed"_ (or the trainer's name if a trainer marked
one by hand).

**Next step:** Step 14.

### Step 14 — Check eligibility

**Expected result:** **Eligible** — _"All requirements are met."_ The **Certificate** was issued
automatically when you passed the assessment.

**Next step:** Step 15.

### Step 15 — Open My certificates and download the PDF

**Where to go:** menu **My certificates** (`my-certificates`).

**Expected result:** _"Certificates (1)"_ with the title, number, dates, status and **Download
PDF**. Click it → the PDF opens/downloads.

**How to verify:** the PDF shows your name, the certificate title, number, dates and a
**verification code and link**. Write the code down for Step 18.

**If something goes wrong:** _"You have no certificates yet…"_ → not issued yet;
_"Certificate downloads are not available right now."_ → file storage off
([[README#3.2 Turn on local file storage|README §3.2]]).

**Next step:** Step 16.

### Step 16 — Open My report

**Where to go:** menu **My report** (`my-report`).

**Expected result:** heading **My report**, a summary of your training, and an **Evidence packs**
section explaining the ZIP contents (kept for 7 days; only you can download).

**Next step:** Step 17.

### Step 17 — Create and download an evidence pack

**What to do:** **Create evidence pack: Infection Prevention Certificate (TEST) - March Intake
(TEST)**.

**Expected result:** the export list under it shows the new pack (waiting / being created).
Refresh **My report** after a few seconds (opening the page also processes waiting exports) →
**Download ZIP**.

**How to verify:** the ZIP contains a summary PDF, CSV files (marked trainer assessments and course
completions), your certificate PDF and a manifest. There is no hours file.

**If something goes wrong:** _"Exports are not available right now."_ → file storage off; _"You
already have 2 exports in progress…"_ → wait.

**Next step:** Step 18.

### Part 3 — Public verification (Step 18)

### Step 18 — Verify your certificate publicly

**Where to go:** in a private window (not signed in) open http://localhost:3000/verify, or follow
the link printed on the PDF.

**What to do:** type the code from the PDF (format `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`) → **Verify**.

**Expected result:** _"This certificate is valid."_ with Certificate, Awarded to, Issued by,
Certificate number, Issued and Expires.

**After the coordinator revokes it** ([[04-COORDINATOR-USER-GUIDE]] Step 41): _"This certificate
has been revoked."_ with a **Revoked** date; on My certificates the download is replaced by
_"PDF download is not available."_

**If something goes wrong:** _"That is not a valid verification code…"_ → typing error; _"No
certificate matches this code."_; _"Too many checks."_ → wait a few minutes.

**Expiry:** when the expiry date passes the result becomes _"This certificate has expired."_ —
**Needs verification** (cannot be produced quickly; minimum validity is 1 month).

---

## E. Feature-by-feature testing checklist

- [ ] Account, profile name, invitation accepted.
- [ ] Menu shows only learner pages; no hours page.
- [ ] My training: program card with progress and Start / Continue learning.
- [ ] A file opened → **Opened - not marked done**; after **Mark as done** → **Completed**.
- [ ] **Mark as done** is greyed out before the file is opened.
- [ ] A video watched to the end → **Completed**; download alone does not count.
- [ ] Course completed automatically when all its materials are done.
- [ ] A practical session shows **Not met** until the trainer marks it; there is no button for you.
- [ ] My training: **Finish your courses first** before, **Ready to ask** after.
- [ ] Ask for assessment; bell notification when the questions are ready.
- [ ] Answer every question and send; answers cannot be changed afterwards.
- [ ] Result with marks and feedback; pass → certificate issued automatically.
- [ ] My certificates: Download PDF.
- [ ] My report: evidence pack created and downloaded.
- [ ] /verify: valid, then revoked.

---

## F. Restrictions and security

Run these as **LE** (or **L2**).

| Attempt                                                                                                           | Expected                                                      |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Open `/org/harbourview-test/programs`, `/cohorts`, `/certificates`, `/reports`, `/staff`, `/members`, `/settings` | Access denied                                                 |
| Open `/org/harbourview-test/reports/exports`                                                                      | Access denied (evidence packs are on My report)               |
| Open `/org/harbourview-test/my-hours`                                                                             | Page not found — there is no hours page                       |
| Open another learner's progress URL `enrollments/<id>/progress`                                                   | Access denied                                                 |
| Open `/org/other-org-test/...` (as LE)                                                                            | 404                                                           |
| As **L2** after being withdrawn: open My training                                                                 | Program shown as **Withdrawn**; My progress says not eligible |
| Download a revoked certificate                                                                                    | _"PDF download is not available."_                            |
| Download an evidence pack link copied from another user                                                           | Refused (_"This download is not available…"_)                 |
| Open another learner's `my-assessments/<requestId>` URL                                                           | Not found                                                     |
| Ask for an assessment twice while one is open                                                                     | _"You have already asked for an assessment"_                  |

What a learner can see: only their own enrollments, materials progress, results and
certificates. Certificate revocation reasons are staff-only.
A learner cannot add hours or mark a course or practical complete — not in the pages, not in the
API and not in the database.

---

## G. Troubleshooting

| Problem                                | What to do                                                                               |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| No invitation on the Dashboard         | Sign in with exactly the invited email; ask the owner to check Open invitations.         |
| "No programs yet"                      | Ask the coordinator to enroll you.                                                       |
| "No materials yet"                     | The coordinator has not uploaded materials yet.                                          |
| A video stays "Started - not finished" | Watch it to the end without skipping. Reload the page if it stopped.                     |
| A course stays below 100%              | One material is not done yet — look for **Not started** or **Opened - not marked done**. |
| "Finish your courses first"            | Finish the course materials; or ask your trainer if it is a practical session.           |
| No questions yet after asking          | Your trainer has not sent them yet; you get a notification (the bell) when they do.      |
| Not eligible                           | Read the checklist on My progress; it says what is missing.                              |
| Evidence pack stays "waiting"          | Refresh My report; check file storage is on.                                             |
| Lost the verification code             | Download the PDF again from My certificates — the code is only on the PDF.               |

---

## H. Final completion checklist

- [ ] Signed in, invitation accepted, profile name set.
- [ ] All materials finished (file opened, video watched).
- [ ] Both courses completed automatically.
- [ ] Asked for the assessment, answered the questions and passed.
- [ ] My progress: eligible; the trainer assessment shows **Passed**.
- [ ] Certificate PDF downloaded; code noted.
- [ ] Evidence pack created and downloaded.
- [ ] Public verification: valid, later revoked.
- [ ] All restrictions in section F confirmed.
