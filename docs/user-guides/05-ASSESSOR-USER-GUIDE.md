# 05 — Assessor (Trainer) User Guide

Back to [[README]] · Previous: [[04-COORDINATOR-USER-GUIDE]] · Next: [[06-LEARNER-USER-GUIDE]]

## Table of contents

- [A. Role introduction](#a-role-introduction)
- [B. Login and first-time setup](#b-login-and-first-time-setup)
- [C. Navigation guide](#c-navigation-guide)
- [D. Complete workflow in the correct order](#d-complete-workflow-in-the-correct-order)
- [E. Feature-by-feature testing checklist](#e-feature-by-feature-testing-checklist)
- [F. Restrictions and security](#f-restrictions-and-security)
- [G. Troubleshooting](#g-troubleshooting)
- [H. Final completion checklist](#h-final-completion-checklist)

Test account: **AS — Sam Assessor (TEST)**. Test data: [[README#4. Test accounts and test data (use these everywhere)|README §4]].

> **Training hours are removed.** Learners cannot log hours and there is nothing to review. A
> normal course is completed **automatically** when the learner finishes all its materials. A
> **practical session** (a course the coordinator ticked as practical) is marked complete **by
> you**, the learner's trainer, after the learner has done it. Your other job is the learner's
> **assessment**: when the learner has finished every course they **ask for an assessment**, you
> get a notification, **write the questions** (with marks and the passing marks), the learner
> answers, and you **mark the answers**. If the learner passes, their certificate is issued
> automatically.

---

## A. Role introduction

**Who:** a trainer or assessor who works with learners.

**Responsibility:** assessing learners who have finished their courses (you write the questions
and mark the answers), and marking **practical sessions** complete after the learner has done
them — **only for cohorts where they are assigned as trainer**.

**Can do:**

- see programs, courses, cohorts, enrollments and learner progress (read only);
- in **assigned** cohorts: **write and send assessment questions**, **mark the answers**,
  **mark practical sessions complete** and revoke those completions;
- see the **Assessments** page (requests to work on) and your **notifications** (the bell);
- see the learner's details on the request (name, email, program, cohort, courses completed);
- see staff and member lists.

**Cannot do:**

- create or change programs, courses, modules, materials, requirements or cohorts;
- enroll or withdraw learners; assign trainers;
- send questions or mark answers for a cohort where you are **not** a trainer;
- assess **yourself**;
- change questions after sending them, or marks after saving them;
- **issue**, **download** or **revoke** certificates by hand (a pass issues it automatically);
- mark a **normal** (not practical) course complete by hand — it completes from its materials;
- make a course practical (the coordinator does that);
- see the certificate register, reports, exports or evidence packs;
- invite or change people; change settings.

**Works with:** the coordinator (who assigns them as trainer) and learners.

**Finished workflow looks like:** Lee finished the materials of Infection Control Basics (the
course completed by itself) and asked for an assessment; you sent two questions; Lee answered;
you marked the answers (pass) and Lee's certificate was issued automatically.

---

## B. Login and first-time setup

1. Create the AS account; at **Profile** set the name `Sam Assessor (TEST)`.
2. http://localhost:3000 → **Sign in** → **Dashboard** → **Pending invitations** → **Accept**
   (_Invited as Assessor_) → `/org/harbourview-test/dashboard`, **Your role: assessor**.
3. Later: **Dashboard → Open Harbourview Clinical Training (TEST)**.
4. Before Step 2 the coordinator must have **assigned you as trainer** of March Intake (TEST)
   ([[04-COORDINATOR-USER-GUIDE#Step 16 — Assign the assessor as trainer]]).

---

## C. Navigation guide

Assessor menu: **Overview · Programs · Cohorts · Assessments · Staff · All members**. The **bell**
at the top right shows how many notifications you have not read yet.

| Page             | URL (`/org/harbourview-test/…`)       | What you do there                                                 | Code (`src/app/org/[slug]/…`)                  |
| ---------------- | ------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------- |
| Programs         | `programs`                            | **My cohorts (trainer)** with **View progress** links             | `programs/page.tsx`                            |
| Cohorts          | `cohorts`                             | All cohorts (read only)                                           | `cohorts/page.tsx`                             |
| One cohort       | `cohorts/<cohortId>`                  | Trainers, enrollments, link to progress                           | `cohorts/[cohortId]/page.tsx`                  |
| Cohort progress  | `cohorts/<cohortId>/progress`         | Progress of all learners                                          | `cohorts/[cohortId]/progress/page.tsx`         |
| Assessments      | `assessment-requests`                 | Requests: **To do**, **Waiting for answers**, **Marked**, **All** | `assessment-requests/page.tsx`                 |
| One assessment   | `assessment-requests/<requestId>`     | Learner details, write questions, mark answers, result            | `assessment-requests/[requestId]/page.tsx`     |
| Notifications    | `notifications`                       | Your notifications; **Mark as read**, **Mark all as read**        | `notifications/page.tsx`                       |
| Learner progress | `enrollments/<enrollmentId>/progress` | Progress, **Practical sessions**, the learner's assessments       | `enrollments/[enrollmentId]/progress/page.tsx` |

Permissions: `assessor` = view permissions + `assessments:conduct`
(`src/server/authz/permissions.ts`). "Assigned trainer only", "every course complete before
asking", "nobody assesses themselves" and "only practical courses can be marked by hand" are
checked again by the database (`drizzle/0046_assessment_request_workflow.sql`,
`drizzle/0043_practical_courses_remove_hours.sql`).

### When can a learner ask for an assessment?

When the learner has completed **every course and module the program requires**. A course counts
as completed when the learner finished all its materials (automatic) or when a trainer marked a
practical course complete by hand. The learner sees an **Ask for assessment** button only then.

### Who gets the notification?

1. The **program's assessor**, if the coordinator chose one (program page → panel
   **Assessor**). You then get every request of that program, also from cohorts you do not
   train, and you can send the questions and mark the answers for them.
2. Otherwise, the cohort's assigned trainers who are assessors.
3. If there are none, the organization's owners, admins and coordinators are notified.

When a coordinator makes you a program's assessor, you are notified at once of that program's
requests that still wait for questions.

---

## D. Complete workflow in the correct order

Wait until the coordinator has assigned you as trainer ([[04-COORDINATOR-USER-GUIDE]] Step 16)
and the learner has finished the course materials ([[06-LEARNER-USER-GUIDE]] Steps 1–9).

### Step 1 — Sign in and accept the invitation

See section B. **Expected result:** **Your role: assessor**; menu without Certificates and Reports.

**Next step:** Step 2.

### Step 2 — Find your cohorts

**Where to go:** menu **Programs** → section **My cohorts (trainer)**.

**Expected result:** _March Intake (TEST)_ with a **View progress** button.

**If something goes wrong:** the section is missing → you are not assigned as trainer yet; ask
the coordinator.

**Next step:** Step 3.

### Step 3 — Open the cohort progress

**Where to go:** click **View progress** (`/org/harbourview-test/cohorts/<cohortId>/progress`).

**Expected result:** a list of learners with their status and a progress bar. Lee shows the
progress from the finished materials. There are **no hours columns**.

**Next step:** Step 4.

### Step 4 — Open Lee's progress

**Where to go:** cohort page or cohort progress → **Lee Learner (TEST)**.

**Expected result:** Progress, Eligibility, Certificate (no download, no issue button), Mark as
completed, Assessments, Completion history. **No Evidence pack** section.

**How to verify:** **Completion history** lists _course: Infection Control Basics_ and its
modules with the note _"Completed automatically: all materials completed"_. You did not have to
do anything for this.

**If something goes wrong:** the course is not in the history → Lee has not finished every
material yet (a video must be watched to the end; a file must be marked done). Ask Lee to check
**My training**.

**Next step:** Step 5.

### Step 5 — Get the notification and open the request

Wait until Lee has clicked **Ask for assessment** ([[06-LEARNER-USER-GUIDE]] Step 10).

**Where to go:** the **bell** at the top right (it shows **1**) → **Notifications**, or the menu
**Assessments**.

**Expected result:** a notification _"Lee Learner (TEST) finished the courses of
<program> and asked for an assessment"_. On **Assessments** → **To do**, Lee's request
shows the badge **New request**. Click it (`assessment-requests/<requestId>`).

**How to verify:** the **Learner** panel shows Lee's **Name**, **Email**, **Program**, **Cohort**,
**Enrolled** date and **Courses completed** (for example _2 of 2_). The **Timeline** shows
**Asked for an assessment** with the date.

**Next step:** Step 6.

### Step 6 — Write the questions and send them

**Where to go:** the same page → **Write the questions**.

**What to do:**

1. Question 1: `Describe the five moments of hand hygiene. (TEST)` — marks `10`.
2. Click **+ Add another question**. Question 2: `When must you wear gloves? (TEST)` — marks `10`.
3. **Total marks** shows **20**. Set **Passing marks** to `12`.
4. Click **Send questions to the learner** → confirm **Send questions** in the dialog _"Send these
   questions?"_.

**Expected result:** _"Questions sent. The learner has been notified."_ The badge changes to
**Waiting for answers** and the page shows the questions you sent (read only).

**If something goes wrong:** _"Passing marks cannot be more than the total marks."_ → lower the
passing marks. An empty question is refused. _"Only assigned trainers of this cohort…"_ → you are
not a trainer of Lee's cohort.

**Next step:** wait for Lee to answer ([[06-LEARNER-USER-GUIDE]] Step 11), then Step 7.

### Step 7 — Mark the answers

**Where to go:** bell → notification _"Lee Learner (TEST) sent the answers for the <program> assessment. Ready to mark"_,
or **Assessments** → **To do** → Lee's request (badge **Ready to mark**).

**What to do:** under **Mark the answers** read each answer and give marks: question 1 `8`,
question 2 `7` (partial marks are allowed; never more than the question is worth). Optional
**Feedback for the learner** `Good work (TEST)`. The total shows **15 of 20**. Click **Save marks** → the dialog
_"Save these marks?"_ says _"15 of 20 marks: the learner passes."_ → **Save marks**.

**Expected result:** the badge **Passed**; **Result** shows _15 of 20 marks (passing marks: 12)_
and _"The learner's certificate has been issued. They can download it from My certificates."_
Lee gets a notification.

**If something goes wrong:** marks above a question's worth are refused. If the total is below the
passing marks the learner does **not** pass; they can ask for a new assessment and you get a new
request.

**Next step:** Step 8.

### Step 8 — (Optional) Mark a practical session complete

Only for **practical** courses (the course page says _"Practical - marked complete by the
trainer"_). Normal courses complete by themselves from their materials. The test courses are
normal courses, so in the test there is usually nothing to do here.

**What to do:** after the learner has done the practical, open their progress page → section
**Practical sessions** → click **Mark complete: …**.

**Expected result:** the button disappears; **Completion history** lists it with **your name and
the date** and a **Revoke** button (_"Revoke this completion? It stays in the history."_). The
learner sees it as done on **My progress**, but cannot change it.

**If something goes wrong:** _"Only assigned trainers of this cohort can record or revoke
completions."_ → you are not a trainer of this cohort. No **Practical sessions** section → there
is no practical course still to mark, or the enrollment is not active. _"Only practical courses
can be marked complete by hand…"_ → it is a normal course; ask the coordinator if it should be
practical.

**Next step:** Step 9.

### Step 9 — Check eligibility and the certificate (read only)

**Where to go:** Lee's progress page.

**Expected result:** **Eligible** — _"All requirements are met."_ The requirement _"Pass the
trainer's assessment"_ is met, and **Certificate** shows the certificate that was issued
automatically. Under **Assessments** Lee's request shows **Passed** with the marks.

**Next step:** Step 10.

### Step 10 — Restrictions check

Do section F.

---

## E. Feature-by-feature testing checklist

- [ ] My cohorts (trainer) shows the assigned cohort with **View progress**.
- [ ] Cohort progress shows learners and progress, no hours columns.
- [ ] A learner who finished the materials: course in Completion history (automatic).
- [ ] Bell shows the new request; **Notifications** lists it; **Mark as read** works.
- [ ] **Assessments → To do** lists the request; the learner panel shows name, email, program,
      cohort and courses completed.
- [ ] Questions sent (with marks and passing marks); they cannot be changed afterwards.
- [ ] Answers marked with partial marks; pass → certificate issued automatically.
- [ ] Normal courses have no **Mark complete** button; a practical course does (optional): mark
      it, revoke it, mark it again.
- [ ] Courses and materials readable but no edit forms.

---

## F. Restrictions and security

| Attempt                                                 | Expected                                                                    |
| ------------------------------------------------------- | --------------------------------------------------------------------------- |
| Open `/org/harbourview-test/certificates` or `/reports` | Access denied                                                               |
| Open `/reports/exports`, `/audit`, `/settings`          | Access denied                                                               |
| Open `/my-training`                                     | Access denied                                                               |
| Send questions for a cohort where you are not trainer   | Refused; the database checks it too                                         |
| Mark complete in a cohort where you are not trainer     | _"Only assigned trainers of this cohort can record or revoke completions."_ |
| Change questions after sending, or marks after saving   | No form; the database refuses it too                                        |
| Give a question more marks than it is worth             | Refused with a clear message                                                |
| Look for New program / New cohort / Enroll forms        | Not shown                                                                   |
| Certificate download link                               | Not shown on the learner progress page                                      |
| Open `/org/other-org-test/...`                          | 404                                                                         |

**Safe negative test for "not a trainer":** ask the coordinator to create a second cohort
`Spare Cohort (TEST)` without assigning you, enroll L2 there, then open L2's progress.

---

## G. Troubleshooting

| Problem                                         | What to do                                                                                    |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| No "My cohorts (trainer)"                       | Ask the coordinator to assign you as trainer.                                                 |
| No notification for a request                   | Ask the coordinator to choose you as the program's assessor (program page → Assessor).        |
| Learner cannot ask for an assessment            | Every required course must be complete first (materials done, or practical marked by you).    |
| Course not completed although learner says done | Every material must be done: videos watched to the end, files marked done. Check My training. |
| No "Mark complete" buttons                      | Only practical courses not completed yet appear; enrollment must be active.                   |
| No "Write the questions" form                   | The questions were already sent, or you are not a trainer of this cohort.                     |

---

## H. Final completion checklist

- [ ] Invitation accepted; assigned cohort visible.
- [ ] Lee's course completed automatically from the materials.
- [ ] Lee's request received (bell + Assessments page); learner details visible.
- [ ] Questions sent; answers marked; Lee passed and the certificate was issued automatically.
- [ ] All restrictions in section F confirmed.
