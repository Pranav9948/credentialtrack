# Stage 10 — Manual testing guide (training hours)

This guide checks the training-hours features by hand in a running app. Use a **local or test
environment with synthetic (made-up) data only**. Never use real people's data and never write
passwords or secrets into this file or into test notes.

## Before you start

### Test accounts you need

Create these accounts (sign up through the normal sign-in page) and invite them into **one
test organization** ("Org A") from **All members** with the roles shown:

| Name in this guide | Role in Org A      | Notes                                              |
| ------------------ | ------------------ | -------------------------------------------------- |
| **Owner A**        | owner              | Creates the organization                           |
| **Admin A**        | admin              |                                                    |
| **Coordinator A**  | coordinator        |                                                    |
| **Trainer T**      | assessor           | Will be assigned as a trainer of Cohort 1          |
| **Assessor X**     | assessor           | **Not** a trainer of any cohort                    |
| **Learner 1**      | learner            | Enrolled in Cohort 1                               |
| **Learner 2**      | learner            | Enrolled in Cohort 1                               |
| **Owner B**        | owner of **Org B** | A second, separate organization (isolation checks) |

Checks marked **(several accounts)** need more than one of these. Use separate browsers or
private windows so you can stay signed in as different people.

### Test data

As **Owner A** or **Coordinator A**:

1. **Programs** → create a program (for example "Clinical Basics"). Optional: set a minimum of
   10 approved hours so progress shows a percentage.
2. In the program, create **Cohort 1** with today inside its start and end dates, and set it to
   **active**.
3. On the Cohort 1 page: assign **Trainer T** as a trainer; enroll **Learner 1** and **Learner 2**.
4. Optional: create **Cohort 2** (active) for the cohort-filter checks.

Page addresses below use `{slug}` for the organization's short name (shown in the address bar).

---

## 1. Learner submits training hours

- **Role:** Learner 1
- **Steps:**
  1. Open **My training** (`/org/{slug}/my-training`).
  2. In the Cohort 1 section, enter today's date, `90` minutes, a short description, category
     **Classroom**, and click **Log hours**.
- **Expected:**
  - Green message: "Submitted 1h 30m for review. You can edit or withdraw it until it is
    reviewed."
  - The entry appears with status **submitted**; "Pending" goes up by 1h 30m.
  - A date in the future or outside the cohort dates is refused with a clear message.

## 2. Learner edits and withdraws an entry

- **Role:** Learner 1
- **Steps:**
  1. On the submitted entry, change minutes to `120` and click **Save changes**.
  2. Log a second entry, then click **Withdraw** on it and confirm.
  3. Try to edit the withdrawn entry (the edit form should no longer be offered).
- **Expected:**
  - Edit: "Changes saved. The entry is still waiting for review."
  - Withdraw: "Entry withdrawn. It will not be reviewed and does not count." Status
    **withdrawn**; it does not count as pending.
  - Withdrawn (and reviewed) entries cannot be edited.

## 3. Learner selects a reviewer

- **Role:** Learner 1
- **Steps:** Log a new entry and choose **Trainer T** in the optional **Reviewer** list.
- **Expected:**
  - The list shows only the cohort's **active trainers** (Trainer T, not Assessor X or
    coordinators).
  - The entry shows "Reviewer: Trainer T".
  - "No preference" leaves it unassigned.

## 4. Reviewer assignment and reassignment

- **Role:** Coordinator A (or Owner A / Admin A) — **(several accounts)** to also try Trainer T
- **Steps:**
  1. Open the cohort's hours review page (`/org/{slug}/cohorts/{cohortId}/hours`).
  2. On a submitted entry, choose a reviewer and click **Assign reviewer**; then choose
     **Unassigned** and click it again.
  3. As **Trainer T** (an assessor), open the same page.
- **Expected:**
  - Messages "Assigned to …" and "Reviewer cleared."
  - Only active trainers of the cohort can be chosen.
  - Trainer T sees **no** "Assign reviewer" form (assessors cannot assign).

## 5. Authorized staff approve and reject entries

- **Role:** Trainer T (assigned trainer), and Coordinator A
- **Steps:**
  1. As Trainer T, on the review page click **Approve …** on one submitted entry (note optional).
  2. On another entry, click **Reject** with an empty reason, then with a reason.
- **Expected:**
  - Approve: "Approved 1h 30m for Learner 1. These hours now count toward progress."
  - Reject without a reason: "Please give a reason." With a reason: "Rejected … The learner can
    see your reason."
  - Learner 1 sees the rejection reason on **My training**.

## 6. Unauthorized staff cannot review entries

- **Role:** Assessor X; also Learner 1 — **(several accounts)**
- **Steps:**
  1. As Assessor X (not a trainer of Cohort 1), open the cohort's review page.
  2. As Learner 1, try to open `/org/{slug}/cohorts/{cohortId}/hours` directly.
- **Expected:**
  - Assessor X can see the list but each entry says "Only trainers assigned to this cohort (or
    coordinators and admins) can review these hours." — no Approve/Reject buttons.
  - Learner 1 gets the access-denied page.
  - (Self-review is also blocked — "You cannot review your own hours." — but staff cannot log
    hours in the app, so this is covered by the automated database tests rather than by hand.)

## 7. Manager revokes approved hours

- **Role:** Coordinator A (or Owner A / Admin A)
- **Steps:**
  1. On the review page set **Status** to **Approved** and click **Apply**.
  2. Open **Revoke approval** on an entry, try with an empty reason, then enter a reason and
     confirm.
  3. Try to revoke the same entry again (for example from a second tab).
  4. As Trainer T, look for the revoke option.
- **Expected:**
  - Empty reason is refused.
  - Success: "Approval revoked for Learner 1 (…). These hours no longer count; the entry stays
    in the history."
  - Second attempt: "Only approved hours can be revoked. This entry may already have been
    revoked - refresh the page to see its current status."
  - Trainer T (assessor) has no **Revoke approval** option.

## 8. Revoked hours stay visible but do not count

- **Role:** Coordinator A, then Learner 1 — **(several accounts)**
- **Steps:**
  1. Before revoking (check 7), note Learner 1's **Approved** total on the review page and on
     **Learner progress** (`/org/{slug}/enrollments/{enrollmentId}/progress`).
  2. After revoking, check both again; set the review **Status** filter to **Approval revoked**.
  3. As Learner 1, open **My training** and **My progress**.
- **Expected:**
  - Approved totals and progress go **down** by the revoked minutes.
  - The revoked entry is still listed (status **revoked**, with date and reason).
  - Learner 1 sees "Approval revoked: … (these hours no longer count)".

## 9. Learner sees the approved-hours ledger and reviewer name

- **Role:** Learner 1
- **Steps:** Open **My approved hours** (`/org/{slug}/my-hours`).
- **Expected:**
  - Approved and revoked entries in **date order**, with category, "Approved by" (the reviewer's
    **name only**), approval date and a **running total**.
  - Revoked entries are greyed and struck through, marked **revoked** and "Not counted"; they do
    not add to the running total or the category totals.
  - The approved total equals the approved hours on **My progress**.
  - If the reviewer has left the organization: "(former staff member)".

## 10. Learner cannot see another learner's entries or reviewer information

- **Role:** Learner 2 — **(several accounts)**
- **Steps:**
  1. As Learner 1, open one of your entries' history page and copy its address
     (`/org/{slug}/my-hours/{entryId}`).
  2. Sign in as Learner 2 and open that address. Also open **My approved hours**.
- **Expected:**
  - Learner 2 gets **Not found** for Learner 1's entry.
  - Learner 2's ledger shows only Learner 2's own entries (or none).
  - Learner 2 cannot open staff pages (review page, staff ledger, audit page): access denied.

## 11. Staff and learners see the correct audit history

- **Role:** Coordinator A or Trainer T (staff), and Learner 1 — **(several accounts)**
- **Steps:**
  1. As staff, open an entry's **History** link (review page, staff ledger, or
     `/org/{slug}/hours/{entryId}/history`) for an entry that was submitted, edited,
     reassigned, approved and revoked.
  2. As Learner 1, open the same entry from **My approved hours** (click its date) or the
     **History** link on **My training**.
- **Expected:**
  - Staff timeline, oldest first: Submitted, Edited by the learner, Reviewer assigned,
    Approved, Approval revoked — each with time (UTC), who did it, and safe details (minutes,
    category, changed field names, status change).
  - **No** descriptions, notes, rejection reasons or revocation reasons appear in the timeline.
  - Learner timeline shows only status steps ("You submitted these hours", "You edited this
    entry", "Approved", "Approval revoked - …") — **no** names of staff and **no** reviewer
    assignment steps.

## 12. Owners and admins access organization-wide audit history

- **Role:** Owner A and Admin A; also Coordinator A, Trainer T, Learner 1 — **(several accounts)**
- **Steps:** Open **Hours audit** in the navigation (`/org/{slug}/audit/hours`) as each person.
- **Expected:**
  - Owner A and Admin A see the page and the **Hours audit** menu item.
  - Coordinator A, Trainer T and Learner 1 do **not** see the menu item and get access denied if
    they open the address.

## 13. Audit filters and pagination work

- **Role:** Owner A or Admin A
- **Steps:**
  1. Choose **Action = Approved** and click **Filter**; then **Cohort = Cohort 1**; then a
     **From/To** date range; then **Clear**.
  2. Put `page=abc` or `from=2026-13-01` in the address bar.
  3. With more than 25 events, use **Older →** and **← Newer**.
- **Expected:**
  - Each filter narrows the list correctly, and filters can be combined.
  - Invalid values show "Some filters are not valid" with a reason; nothing else breaks.
  - Pages show 25 events each, newest first, with no repeats or gaps; the filters are kept when
    changing pages.

## 14. Review queue filters, sorting and "Assigned to me"

- **Role:** Trainer T and Coordinator A — **(several accounts)**
- **Steps:**
  1. On the review page, try **Status** (Waiting for review, Approved, Rejected, Approval
     revoked, Withdrawn, All statuses), **Category**, and **Assigned to me**; combine them.
  2. Try **Sort by** (Submission date, Activity date, Status, Category, Assigned reviewer) with
     both **Order** options.
  3. Put `status=deleted` or `sort=x` in the address bar.
- **Expected:**
  - Filters combine; "Assigned to me" as Trainer T shows only entries whose reviewer is Trainer T.
  - Sorting is stable (same order every reload); unassigned entries sort last by reviewer.
  - Invalid values show "Some filters were not valid, so the default view is shown".
  - "Totals by learner" stay the same whatever the filters.
  - With more than 50 entries, **Next →** / **← Previous** keep the filters.

## 15. Individual approval and rejection behavior

- **Role:** Trainer T — **(several accounts)** for the second tab check
- **Steps:**
  1. Click **Approve** on one entry and quickly click it again.
  2. Open the review page in two tabs; approve an entry in tab 1, then click **Approve** or
     **Reject** on the same entry in tab 2.
  3. Look for any "approve all" or "select several" option.
- **Expected:**
  - After success the button shows **Done** and stays disabled until the page refreshes.
  - Tab 2: "This entry has already been reviewed or withdrawn, so it can no longer be changed.
    Refresh the page to see its current status."
  - Only one approval is recorded in the entry's history.
  - There is **no** bulk approval or bulk rejection anywhere.

## 16. Organization and role isolation

- **Role:** Owner B (Org B) and Learner 1 — **(several accounts)**
- **Steps:**
  1. As Owner A, copy addresses of: Cohort 1's review page, a staff ledger, an entry's history
     page and the hours audit page.
  2. Sign in as **Owner B** and open each copied address (replace nothing).
  3. As Owner B, open your own Org B **Hours audit** page.
  4. As Learner 1, try the staff ledger and staff history addresses.
- **Expected:**
  - Owner B gets access denied or **Not found** for every Org A page — never Org A data.
  - Org B's audit page shows only Org B events (none of Org A's).
  - Learner 1 gets access denied for staff pages.

---

## Recording results

For each check write: date, tester, environment (local/test), **pass/fail**, and a short note.
Do not paste passwords, session cookies or tokens into the notes.
