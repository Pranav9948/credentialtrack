# Stage 10 — Manual testing guide (training hours, complete)

This guide lets a tester check every part of Stage 10 by hand, in a running copy of the app,
without knowing how it is built. Each test says **who** to sign in as, **what to do**, and **what
should happen**. Tick **Pass** or **Fail** as you go.

> **Safety:** use a local or test environment with **made-up data only**. Never use real people,
> production data or production accounts. Never write passwords, cookies or tokens into this file
> or your notes.

Related: [Stage 10 inventory](stage-10-inventory.md) (how it works) and the shorter
[earlier checklist](stage-10-manual-testing.md).

---

## A. Test preparation

### A1. Accounts and roles

Create these test accounts through the normal sign-up page, then invite them into **Org A** from
**All members** with the role shown. Use separate browsers or private windows to stay signed in
as several people at once.

| Name in this guide | Role in Org A      | Purpose                                            |
| ------------------ | ------------------ | -------------------------------------------------- |
| **Owner A**        | owner              | Full access; audit page                            |
| **Admin A**        | admin              | Same as owner for hours; audit page                |
| **Coordinator A**  | coordinator        | Reviews, assigns reviewers, revokes                |
| **Trainer T**      | assessor           | Assigned as trainer of Cohort 1 (may review there) |
| **Trainer U**      | assessor           | Second trainer of Cohort 1 (for reassignment)      |
| **Assessor X**     | assessor           | **Not** a trainer anywhere (may view, not decide)  |
| **Learner 1**      | learner            | Enrolled in Cohort 1                               |
| **Learner 2**      | learner            | Enrolled in Cohort 1                               |
| **Owner B**        | owner of **Org B** | A separate organization, for isolation tests       |

Tests marked **(several accounts)** need more than one of these.

### A2. Organization, program and cohorts

As **Owner A** (or Coordinator A):

1. **Programs** → create "Clinical Basics". Optional: set a minimum of 10 approved hours.
2. Create **Cohort 1** (today inside its dates) and set it to **active**.
3. Create **Cohort 2** (active) — used for the cohort filters.
4. On Cohort 1: assign **Trainer T** and **Trainer U** as trainers; enroll **Learner 1** and
   **Learner 2**.

Page addresses below use `{slug}` (the organization's short name in the address bar),
`{cohortId}`, `{enrollmentId}` and `{entryId}` — copy them from the address bar when you open
those pages.

### A3. Hours entries to prepare

As **Learner 1**, open **My training** and log these entries (dates within the cohort, not in the
future):

| Label | Minutes | Category               | Reviewer (optional) |
| ----- | ------: | ---------------------- | ------------------- |
| L1-a  |      60 | Classroom              | Trainer T           |
| L1-b  |      30 | Online / self-study    | —                   |
| L1-c  |      45 | Practical / on-the-job | Trainer T           |
| L1-d  |      20 | Supervised placement   | —                   |
| L1-e  |      15 | Other                  | —                   |

As **Learner 2**, log two entries of 30 minutes (any category). For the paging tests later,
either log more entries or use the small page sizes described there.

---

## B. Hours submission

### B1. Submit hours with a category

- **Objective:** a learner can log time with a category.
- **Role:** Learner 1
- **Steps:** on **My training**, enter a date, `90` minutes, a description, category
  **Classroom**, and click **Log hours**.
- **Expected:** green message "Submitted 1h 30m for review. You can edit or withdraw it until it
  is reviewed." The entry shows status **submitted** and category **Classroom**; "Pending" goes up.
- **Result:** ☐ Pass ☐ Fail

### B2. Every category can be chosen

- **Objective:** all five categories are offered.
- **Role:** Learner 1
- **Steps:** open the **Category** list on the log form.
- **Expected:** exactly Classroom, Practical / on-the-job, Online / self-study, Supervised
  placement, Other. Leaving it alone gives **Other**.
- **Result:** ☐ Pass ☐ Fail

### B3. Invalid submissions are refused

- **Objective:** bad input gets a clear message and nothing is saved.
- **Role:** Learner 1
- **Steps:** try (one at a time): 0 minutes; 721 minutes; an empty description; a date in the
  future; a date before the cohort start.
- **Expected:** each attempt shows a clear error next to the field; no new entry appears.
- **Result:** ☐ Pass ☐ Fail

### B4. Edit and withdraw

- **Objective:** a learner can change or withdraw an entry only while it waits for review.
- **Role:** Learner 1
- **Steps:** on a submitted entry change minutes and click **Save changes**; on another click
  **Withdraw** and confirm.
- **Expected:** "Changes saved. The entry is still waiting for review." and "Entry withdrawn. It
  will not be reviewed and does not count." Reviewed or withdrawn entries show no edit form.
- **Result:** ☐ Pass ☐ Fail

### B5. Learners see only their own hours

- **Objective:** learner visibility.
- **Role:** Learner 2 **(several accounts)**
- **Steps:** open **My training** and **My approved hours**.
- **Expected:** only Learner 2's own entries appear — none of Learner 1's.
- **Result:** ☐ Pass ☐ Fail

---

## C. Approval permissions

Use the cohort's review page: `/org/{slug}/cohorts/{cohortId}/hours`.

### C1. Owner, admin and coordinator can approve

- **Objective:** managers review any entry of their organization.
- **Role:** Owner A, Admin A, Coordinator A **(several accounts)**
- **Steps:** each approves one submitted entry with **Approve …**.
- **Expected:** "Approved {time} for {learner}. These hours now count toward progress." The entry
  leaves the "waiting for review" list.
- **Result:** ☐ Pass ☐ Fail

### C2. The assigned trainer can approve

- **Objective:** an assessor who is a trainer of the cohort may review.
- **Role:** Trainer T
- **Steps:** approve one entry; reject another with a reason.
- **Expected:** both succeed with clear messages.
- **Result:** ☐ Pass ☐ Fail

### C3. An assessor who is not a trainer cannot decide

- **Objective:** assessors decide only for cohorts they train.
- **Role:** Assessor X
- **Steps:** open the review page of Cohort 1.
- **Expected:** the list is visible, but each entry says "Only trainers assigned to this cohort (or
  coordinators and admins) can review these hours." — no Approve/Reject buttons.
- **Result:** ☐ Pass ☐ Fail

### C4. Learners cannot reach the review page

- **Objective:** learner restriction.
- **Role:** Learner 1
- **Steps:** type the review page address directly.
- **Expected:** the access-denied page. No Approve/Reject is possible.
- **Result:** ☐ Pass ☐ Fail

### C5. Nobody approves their own hours

- **Objective:** self-approval prevention.
- **Expected:** staff cannot log hours in the app, so this cannot be done by hand. It is enforced
  by the database ("You cannot review your own hours") and covered by automated tests. Mark
  **Pass** after confirming staff have no **Log hours** form.
- **Result:** ☐ Pass ☐ Fail

---

## D. Reviewer assignment

### D1. Assign a reviewer

- **Objective:** managers route an entry to a trainer.
- **Role:** Coordinator A
- **Steps:** on a submitted entry, choose **Trainer T** and click **Assign reviewer**.
- **Expected:** "Assigned to Trainer T." and "Reviewer: Trainer T" on the entry.
- **Result:** ☐ Pass ☐ Fail

### D2. Reassign and clear

- **Objective:** change the reviewer.
- **Role:** Coordinator A
- **Steps:** choose **Trainer U** → **Assign reviewer**; then choose **Unassigned** → **Assign
  reviewer**.
- **Expected:** "Assigned to Trainer U.", then "Reviewer cleared." Only the cohort's trainers are
  in the list.
- **Result:** ☐ Pass ☐ Fail

### D3. "Assigned to me"

- **Objective:** a trainer sees the entries routed to them.
- **Role:** Trainer T, then Trainer U **(several accounts)**
- **Steps:** tick **Assigned to me** and click **Apply**.
- **Expected:** each trainer sees only entries assigned to them.
- **Result:** ☐ Pass ☐ Fail

### D4. Unauthorized assignment attempts

- **Objective:** only managers assign.
- **Role:** Trainer T, Learner 1 **(several accounts)**
- **Steps:** look for the **Assign reviewer** form.
- **Expected:** Trainer T sees none; Learner 1 cannot open the page. (The API and database refuse
  them too — covered by automated tests.)
- **Result:** ☐ Pass ☐ Fail

### D5. Assignment history

- **Objective:** assignments are recorded.
- **Role:** Coordinator A
- **Steps:** click **History** on the entry from D1–D2.
- **Expected:** "Reviewer assigned" steps showing "Assigned to Trainer T", "Reassigned from
  Trainer T to Trainer U", "Reviewer cleared", each with time and "by Coordinator A".
- **Result:** ☐ Pass ☐ Fail

---

## E. Approval revocation

### E1. Revoke an approval with a reason

- **Objective:** managers can take back an approval.
- **Role:** Coordinator A
- **Steps:** on the review page set **Status = Approved** → **Apply**. On L1-c (45 practical
  minutes, approved earlier) open **Revoke approval**, try with an empty reason, then enter
  "Logged twice" and confirm.
- **Expected:** empty reason refused. Then "Approval revoked for Learner 1 (45m). These hours no
  longer count; the entry stays in the history."
- **Result:** ☐ Pass ☐ Fail

### E2. It cannot be revoked twice or re-approved

- **Objective:** a revoked entry stays revoked.
- **Role:** Coordinator A
- **Steps:** with a second tab still showing the old page, click **Revoke approval** again.
- **Expected:** "Only approved hours can be revoked. This entry may already have been revoked -
  refresh the page to see its current status." There is no way to approve it again.
- **Result:** ☐ Pass ☐ Fail

### E3. Only managers can revoke

- **Role:** Trainer T
- **Expected:** no **Revoke approval** option anywhere.
- **Result:** ☐ Pass ☐ Fail

### E4. Totals recalculate

- **Role:** Coordinator A, then Learner 1 **(several accounts)**
- **Steps:** compare the **Approved** totals (review page, Learner progress, My progress, My
  approved hours) before and after E1.
- **Expected:** each drops by exactly 45 minutes.
- **Result:** ☐ Pass ☐ Fail

### E5. The revocation is in the audit history

- **Role:** Coordinator A
- **Steps:** open **History** for L1-c.
- **Expected:** last step "Approval revoked", by Coordinator A, with a time. The reason itself is
  **not** in the history (it is shown on the entry and the ledger instead).
- **Result:** ☐ Pass ☐ Fail

---

## F. Approved-hours ledger

Staff: **Learner progress** → **Approved hours ledger** (`/org/{slug}/enrollments/{enrollmentId}/hours`).
Learner: **My approved hours** (`/org/{slug}/my-hours`).

Before these tests, make sure L1-a (60 classroom) and L1-b (30 online) are **approved** and L1-c
(45 practical) is **revoked** (E1). Leave L1-d and L1-e waiting.

### F1. Approved entries and running total

- **Role:** Coordinator A
- **Expected:** "Approved hours" lists L1-a and L1-b in date order with "Approved by", "Approved
  on" and a running total that ends at **1h 30m** — never including the revoked 45 minutes.
- **Result:** ☐ Pass ☐ Fail

### F2. Revoked entries are separate

- **Role:** Coordinator A
- **Expected:** a separate **Revoked approvals** section shows L1-c: date, category, activity,
  45m struck through ("not counted"), revoked on, **revoked by Coordinator A**, reason "Logged
  twice", and "originally approved … by …".
- **Result:** ☐ Pass ☐ Fail

### F3. All five categories, including zero

- **Role:** Coordinator A, then Learner 1
- **Expected:** the totals table lists all five categories: Classroom **1h**, Practical **0m**,
  Online **30m**, Supervised placement **0m**, Other **0m**. Approved total **1h 30m**; revoked
  (not counted) **45m**.
- **Result:** ☐ Pass ☐ Fail

### F4. Learner sees names, not more

- **Role:** Learner 1
- **Expected:** the same entries and totals as staff; "Approved by" and "Revoked by" show
  **names only** (no email addresses). A person who left the organization shows as "(former staff
  member)".
- **Result:** ☐ Pass ☐ Fail

### F5. Ledger matches progress

- **Role:** Learner 1
- **Expected:** the approved total on **My approved hours** equals the approved hours on **My
  progress**.
- **Result:** ☐ Pass ☐ Fail

---

## G. Audit history

### G1. Learner history

- **Role:** Learner 1
- **Steps:** on **My approved hours** click an entry's date (or **History** on My training).
- **Expected:** status steps only ("You submitted these hours", "You edited this entry",
  "Approved", "Approval revoked - these hours no longer count") with times. **No** staff names and
  **no** reviewer-assignment steps.
- **Result:** ☐ Pass ☐ Fail

### G2. Staff history

- **Role:** Coordinator A (also try Trainer T and Assessor X)
- **Steps:** click **History** on the review page or the staff ledger.
- **Expected:** every step, oldest first, with time (UTC), who did it and safe details (minutes,
  category, changed field names, status change). No descriptions, notes or reasons.
- **Result:** ☐ Pass ☐ Fail

### G3. Organization-wide audit page

- **Role:** Owner A, Admin A **(several accounts)**
- **Steps:** click **Hours audit** in the navigation (`/org/{slug}/audit/hours`).
- **Expected:** a list of hours events, newest first, with action, time, who, learner and cohort.
- **Result:** ☐ Pass ☐ Fail

### G4. Filters

- **Role:** Owner A
- **Steps:** try **Action = Approved**; **Cohort = Cohort 1**; then Cohort 2; a **From/To** date
  range of today only; then a range in the past; combine Action + Cohort; click **Clear**.
- **Expected:** each filter narrows the list correctly; combinations work; a past range with no
  activity shows "No hours events match these filters."
- **Result:** ☐ Pass ☐ Fail

### G5. Pagination

- **Role:** Owner A
- **Steps:** with more than 25 events, use **Older →** and **← Newer**.
- **Expected:** 25 per page, no repeats or gaps; filters are kept between pages.
- **Result:** ☐ Pass ☐ Fail

### G6. Unauthorized access to audit history

- **Role:** Coordinator A, Trainer T, Learner 1 **(several accounts)**
- **Steps:** open `/org/{slug}/audit/hours` directly; as Learner 2 open Learner 1's history address
  (`/org/{slug}/my-hours/{entryId}`).
- **Expected:** no **Hours audit** menu item and access denied for the audit page; Learner 2 gets
  **Not found**.
- **Result:** ☐ Pass ☐ Fail

---

## H. Review queue

On `/org/{slug}/cohorts/{cohortId}/hours`.

### H1. Status filter

- **Role:** Coordinator A
- **Steps:** try each **Status**: Waiting for review, Approved, Rejected, Approval revoked,
  Withdrawn, All statuses.
- **Expected:** only entries with that status appear.
- **Result:** ☐ Pass ☐ Fail

### H2. Category filter

- **Role:** Coordinator A
- **Steps:** with **All statuses**, try each **Category**, including Supervised placement and
  Other; then combine with a status.
- **Expected:** only matching entries; combinations narrow correctly.
- **Result:** ☐ Pass ☐ Fail

### H3. Assigned to me

- **Role:** Trainer T
- **Expected:** with **Assigned to me** ticked, only entries routed to Trainer T. (Owners, admins
  and coordinators always see an empty list here — only trainers can be assigned.)
- **Result:** ☐ Pass ☐ Fail

### H4. Sorting

- **Role:** Coordinator A
- **Steps:** try **Sort by** Submission date, Activity date, Status, Category, Assigned reviewer,
  with both **Order** options; reload the page.
- **Expected:** the order changes as chosen and is the same after every reload; unassigned
  entries sort last by reviewer.
- **Result:** ☐ Pass ☐ Fail

### H5. Page navigation

- **Role:** Coordinator A
- **Steps:** with more than 50 matching entries, use **Next →** / **← Previous**.
- **Expected:** 50 per page; filters and sorting are kept.
- **Result:** ☐ Pass ☐ Fail

### H6. API paging (browser, while signed in)

- **Role:** Coordinator A
- **Steps:** open in the browser:
  `/api/v1/orgs/{slug}/cohorts/{cohortId}/hours?status=all&pageSize=2`, then add `&page=2`,
  `&page=3` …
- **Expected:** JSON with `data` (at most 2 entries) and `meta` (`page`, `pageSize`, `hasNext`,
  `hasPrevious`). Following `page` until `hasNext` is false shows every entry once.
- **Result:** ☐ Pass ☐ Fail

### H7. Approval and rejection messages

- **Role:** Trainer T
- **Steps:** approve one entry; reject one with no reason, then with a reason.
- **Expected:** "Approved {time} for {learner}…"; "Please give a reason."; "Rejected {time} for
  {learner}. The learner can see your reason."
- **Result:** ☐ Pass ☐ Fail

### H8. Duplicate decisions are prevented

- **Role:** Trainer T and Coordinator A **(several accounts)**
- **Steps:** click **Approve** and quickly click again; then open the same entry in two tabs (or
  as two people) and decide in both.
- **Expected:** the button shows **Done** and stays disabled after success; the second decision
  says "This entry has already been reviewed or withdrawn, so it can no longer be changed. Refresh
  the page to see its current status." The entry's **History** shows only **one** decision.
- **Result:** ☐ Pass ☐ Fail

### H9. Individual decisions only — no bulk approval

- **Role:** Coordinator A
- **Expected:** every entry has its own Approve and Reject; there is **no** "select all",
  "approve all" or bulk option anywhere. Deciding one entry leaves the others unchanged.
- **Result:** ☐ Pass ☐ Fail

---

## I. Security testing (safe, test data only)

### I1. Cross-organization access

- **Role:** Owner B **(several accounts)**
- **Steps:** as Owner A copy the addresses of: Cohort 1's review page, a staff ledger, an entry
  history page, the hours audit page, and the API address from H6. Open each as **Owner B**.
- **Expected:** access denied or **Not found** for all — never any Org A data. Owner B's own audit
  page shows only Org B events.
- **Result:** ☐ Pass ☐ Fail

### I2. Cross-learner access

- **Role:** Learner 2
- **Steps:** open Learner 1's entry history address and the staff ledger address of Learner 1.
- **Expected:** **Not found** / access denied.
- **Result:** ☐ Pass ☐ Fail

### I3. Unauthorized roles

- **Role:** Learner 1, Assessor X
- **Steps:** Learner 1 opens the review page, staff ledger, staff history, audit page and the API
  address; Assessor X opens the audit page.
- **Expected:** access denied (API: HTTP 403) every time.
- **Result:** ☐ Pass ☐ Fail

### I4. Reviewer identity cannot be changed

- **Role:** Trainer T
- **Steps:** add `&userId=…` or `&reviewerUserId=…` (any id) to the API address from H6, or to the
  review page address.
- **Expected:** API: **400**; page: "Some filters were not valid, so the default view is shown".
  "Assigned to me" always means the signed-in person.
- **Result:** ☐ Pass ☐ Fail

### I5. Invalid filters and paging

- **Role:** Coordinator A
- **Steps:** on the API address try `status=deleted`, `category=lunch`, `sort=x`, `dir=up`,
  `page=0`, `page=abc`, `pageSize=0`, `pageSize=101`. On the review and audit pages try
  `status=deleted` and `page=abc` in the address bar.
- **Expected:** API: **400** each time; pages: a clear "not valid" message and the default view.
  `pageSize=100` works; `101` is refused.
- **Result:** ☐ Pass ☐ Fail

### I6. Audit history protection

- **Role:** Coordinator A, Owner A
- **Expected:** audit timelines and the audit page never show descriptions, notes, rejection
  reasons, revocation reasons or email addresses. Nobody has a way in the app to edit or delete
  audit events.
- **Result:** ☐ Pass ☐ Fail

---

## J. Recording results

For each test above, tick **Pass** or **Fail**. For every **Fail**, write: the test number, what
you did, what you expected, what happened, the date and the environment (local/test). Do not paste
passwords, cookies or tokens into your notes.

| Summary       | Count |
| ------------- | ----: |
| Tests passed  |       |
| Tests failed  |       |
| Tests not run |       |
| Tester / date |       |
