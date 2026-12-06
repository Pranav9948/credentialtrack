# Stage 11 — Manual testing guide (complete application workflow)

This guide lets a tester check the whole CredentialTrack workflow by hand, from an empty
organization to a revoked certificate, in a running copy of the app. Each test says **who** to
sign in as, **what must already exist**, **what to do**, and **what should happen**. Write what
you saw in **Actual result** and tick **PASS**, **FAIL** or **BLOCKED**.

> **Safety:** use a local or test environment with **made-up data only**. Never use real people,
> production data or production accounts. Never write passwords, cookies, tokens, verification
> codes or secret values into this file or your notes.

## Status of this guide

**No test in this guide has been performed by a person yet.** Every Status box is empty on
purpose. Automated tests (see
[application-completion-report.md](application-completion-report.md)) cover the same rules in
code and in the database, but **they do not count as manual results** — a manual test is only
PASS when a person has done it in a browser and written down what happened.

Manual checks listed in earlier stage reports, with their recorded status (unchanged):

| Stage | Report                                                   | Checks | Recorded status         | Covered again here     |
| ----- | -------------------------------------------------------- | -----: | ----------------------- | ---------------------- |
| 11.6  | [stage-11.6](stage-11.6-implementation-report.md) §16–17 |      7 | BLOCKED                 | Sections 13–14         |
| 11.7  | [stage-11.7](stage-11.7-implementation-report.md) §17    |      6 | BLOCKED / not performed | Sections 15–16         |
| 11.8  | [stage-11.8](stage-11.8-implementation-report.md) §13    |      9 | NOT PERFORMED           | Sections 17, 25        |
| 11.9  | [stage-11.9](stage-11.9-implementation-report.md) §10    |      9 | NOT PERFORMED           | Sections 18, 25        |
| 11.10 | [stage-11.10](stage-11.10-implementation-report.md) §17  |     11 | NOT PERFORMED           | Sections 19–21, 24, 25 |

Earlier stages (11.3–11.5) also listed screen checks; they are covered by Sections 10–13.

Page addresses use `{slug}` (the organization's short name), `{programId}`, `{cohortId}`,
`{enrollmentId}`, `{assessmentId}` and `{certificateId}`. Copy them from the browser's address
bar when you open those pages.

---

## 1. Test environment setup

### 1.1 Start the application locally

- **Role:** developer / tester
- **Preconditions:** Node.js 24, Docker Desktop running, the repository installed (`npm install`),
  `.env.local` created from `.env.example` with real **test** values (see Section 2).
- **Steps:**
  1. `npm run db:start`, then (first time only) `npm run db:bootstrap` and `npm run db:migrate`.
  2. `npm run db:check`.
  3. `npm run dev` and open `http://localhost:3000`.
  4. Open `http://localhost:3000/api/health` and `http://localhost:3000/api/health/ready`.
- **Expected result:** `db:check` reports the app role is restricted. The home page loads. Both
  health addresses answer with an "ok" style response (status 200).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 1.2 File storage for certificate PDFs (local)

- **Role:** developer / tester
- **Preconditions:** 1.1 done.
- **Steps:** in `.env.local` set `FILE_STORAGE_DRIVER=local` and a random
  `FILE_STORAGE_SIGNING_SECRET` of at least 32 characters (generate it; do not copy one from
  anywhere). Restart `npm run dev`.
- **Expected result:** the app starts without a storage error in the terminal. (Without these
  settings, PDF downloads say "Certificate downloads are not available right now." — that is
  also correct behavior, see test 24.3.)
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 2. Required environment variables (no secret values)

### 2.1 Check that every required variable is set

- **Role:** developer / tester
- **Preconditions:** `.env.local` exists.
- **Steps:** check that these names have values (do **not** print or share the values):
  `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_URL` (`http://localhost:3000`), `COGNITO_ISSUER_URL`,
  `COGNITO_DOMAIN_URL`, `COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET`, `SESSION_SECRET`,
  `DATABASE_URL` (must use the `credentialtrack_app` role). Optional: `FILE_STORAGE_*`
  (Section 1.2), `CONVEX_URL` + `CONVEX_SYNC_SECRET` (live progress).
- **Expected result:** all required names are present. Temporarily blanking `SESSION_SECRET`
  and restarting gives a clear error that names the variable but never shows a value. (Put the
  value back afterwards.)
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 3. Test account setup

### 3.1 Create the test accounts

- **Role:** tester
- **Preconditions:** the app runs; the Cognito test user pool allows sign-up.
- **Steps:** sign up (through **Sign in**) one account per row below, with made-up names and
  email addresses you control in a test mailbox. Use separate browsers or private windows to
  stay signed in as several people at once.

| Name in this guide | Will be              | Purpose                                      |
| ------------------ | -------------------- | -------------------------------------------- |
| **Owner A**        | owner of Org A       | Creates the organization                     |
| **Coordinator A**  | coordinator in Org A | Programs, cohorts, enrollments, certificates |
| **Assessor A**     | assessor in Org A    | Records attempts; cannot manage certificates |
| **Learner 1**      | learner in Org A     | Main learner                                 |
| **Learner 2**      | learner in Org A     | Second learner (cross-learner checks)        |
| **Owner B**        | owner of Org B       | Separate organization (isolation checks)     |

- **Expected result:** each account can sign in and reaches its dashboard; signing out returns
  to the home page.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 3.2 Signed-out access is refused

- **Role:** nobody signed in
- **Preconditions:** none.
- **Steps:** in a private window, open `/dashboard`, `/org/{slug}/certificates` and
  `/api/v1/orgs/{slug}/certificates`.
- **Expected result:** the pages send you to sign in. The API answers **401** with a JSON error
  (no redirect, no internal details).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 4. Organization and role setup

### 4.1 Create Org A and invite members

- **Role:** Owner A
- **Preconditions:** 3.1 done.
- **Steps:** **Organizations → New** → create "Org A". Open **All members** and invite
  Coordinator A (coordinator), Assessor A (assessor), Learner 1 and Learner 2 (learner). Each
  invited person signs in and accepts the invitation from their dashboard.
- **Expected result:** all four appear in **All members** with the right roles.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 4.2 Create Org B

- **Role:** Owner B
- **Preconditions:** 3.1 done.
- **Steps:** create "Org B" and one program in it.
- **Expected result:** Org B exists. Owner B is not a member of Org A.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 4.3 Navigation by role

- **Role:** Coordinator A, Assessor A, Learner 1 (one after another)
- **Preconditions:** 4.1 done.
- **Steps:** open Org A and look at the navigation links.
- **Expected result:** Coordinator A sees **Certificates** (not "My certificates"). Assessor A
  sees neither "Certificates" nor "My certificates". Learner 1 sees **My training**,
  **My progress**, **My approved hours** and **My certificates**, but no staff links.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 5. Program creation

### 5.1 Create a program with requirements and certificate settings

- **Role:** Coordinator A
- **Preconditions:** 4.1 done.
- **Steps:**
  1. **Programs** → create "Clinical Basics".
  2. On the program page, **Certificate settings**: set a certificate title and a validity
     (for example 12 months) → **Save certificate settings**.
  3. **Credential requirements**: **Set minimum hours** (for example 2 hours).
- **Expected result:** a success message after each step; the requirement appears in the list.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 5.2 Assessor cannot change the program

- **Role:** Assessor A
- **Preconditions:** 5.1 done.
- **Steps:** open the program page.
- **Expected result:** the program is visible, but no forms to edit it, add requirements or
  change certificate settings are shown.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 6. Cohort creation

### 6.1 Create and activate a cohort

- **Role:** Coordinator A
- **Preconditions:** 5.1 done.
- **Steps:** on the program page, **New cohort** → "Cohort 1" with today inside its dates →
  **Create cohort**. Open the cohort and set its status to **active**.
- **Expected result:** Cohort 1 is listed and shows status **active**.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 7. Learner enrollment

### 7.1 Enroll learners

- **Role:** Coordinator A
- **Preconditions:** 6.1 done.
- **Steps:** on Cohort 1, enroll Learner 1 and Learner 2 with the learner picker.
- **Expected result:** both appear as enrolled. Enrolling Learner 1 again is refused with a
  clear message.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 7.2 Learner sees the enrollment

- **Role:** Learner 1
- **Preconditions:** 7.1 done.
- **Steps:** open **My training** and **My progress**.
- **Expected result:** "Clinical Basics / Cohort 1" is shown with the requirements checklist
  (nothing met yet).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 8. Training hour submission

### 8.1 Log hours

- **Role:** Learner 1
- **Preconditions:** 7.1 done.
- **Steps:** on **My training**, log 90 minutes (date today, a short description, category
  Classroom). Log a second entry of 60 minutes.
- **Expected result:** a success message each time; both entries show **submitted**; "Pending"
  goes up; "Approved" stays at 0.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 8.2 Invalid hours are refused

- **Role:** Learner 1
- **Preconditions:** 7.1 done.
- **Steps:** try 0 minutes, 721 minutes, and a date far in the future.
- **Expected result:** each is refused with a clear message; nothing is added.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 9. Training hour review and approval

### 9.1 Approve hours

- **Role:** Coordinator A
- **Preconditions:** 8.1 done.
- **Steps:** open Cohort 1 → hours review queue. Approve both of Learner 1's entries.
- **Expected result:** the entries move to **approved**. Learner 1's **My approved hours**
  shows 2h 30m.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 9.2 Reject needs a reason

- **Role:** Coordinator A
- **Preconditions:** Learner 2 has logged one entry.
- **Steps:** reject it with an empty reason, then with a reason.
- **Expected result:** the empty reason is refused; with a reason the entry is **rejected** and
  Learner 2 sees the note on that entry.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 10. Assessment creation

### 10.1 Create an assessment with criteria

- **Role:** Coordinator A
- **Preconditions:** 5.1 done.
- **Steps:** on the program page, **Assessments** → **Create assessment** ("Practical skills",
  pass mark 70 %, maximum 3 attempts). Open it and **Change criteria** → two criteria (for example
  "Hand hygiene" 50 points, "Patient ID" 50 points) → **Save criteria**.
- **Expected result:** success messages; the assessment page lists both criteria.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 10.2 Require passing the assessment

- **Role:** Coordinator A
- **Preconditions:** 10.1 done.
- **Steps:** on the program page, **Credential requirements** → **Require passing** →
  "Practical skills".
- **Expected result:** the requirement appears; Learner 1's **My progress** now lists it as not
  met.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 11. Assessment attempt recording

### 11.1 Record a failing attempt

- **Role:** Assessor A
- **Preconditions:** 10.1 and 7.1 done.
- **Steps:** open Learner 1's progress page (Cohort 1 → Learner 1 → progress) → **Assessments**
  → enter 30 and 30 points → **Record attempt** → confirm.
- **Expected result:** the attempt is saved as **attempt 1**, 60 %, **not passed**. The form
  cannot edit the saved attempt.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 11.2 Criteria are frozen after an attempt

- **Role:** Coordinator A
- **Preconditions:** 11.1 done.
- **Steps:** try to change the criteria or the pass mark of "Practical skills".
- **Expected result:** refused with a clear message (criteria and pass mark are frozen once
  attempts exist).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 11.3 Nobody assesses themselves

- **Role:** a coordinator who is also enrolled as a learner (optional setup)
- **Preconditions:** a staff member enrolled in Cohort 1.
- **Steps:** try to record an attempt for your own enrollment.
- **Expected result:** refused ("You cannot assess yourself" or similar).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 12. Pass/fail verification

### 12.1 Record a passing attempt

- **Role:** Assessor A
- **Preconditions:** 11.1 done.
- **Steps:** record attempt 2 with 40 and 40 points.
- **Expected result:** **attempt 2**, 80 %, **passed**. Learner 1's **My progress** shows the
  result and the assessment requirement as met.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 12.2 Void an attempt

- **Role:** Coordinator A
- **Preconditions:** a third learner attempt, or use attempt 1.
- **Steps:** **Void attempt** with an empty reason, then with a reason.
- **Expected result:** the empty reason is refused. With a reason, the attempt is shown crossed
  out / voided and no longer counts; attempt numbers are not reused.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 13. Eligibility verification

### 13.1 Not eligible while a requirement is missing

- **Role:** Coordinator A
- **Preconditions:** Learner 2 enrolled, with no approved hours or passed assessment.
- **Steps:** open Learner 2's progress page → **Eligibility**.
- **Expected result:** "not eligible", with each unmet requirement and its current / required
  value. No **Issue certificate** button.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 13.2 Eligible when everything is met

- **Role:** Coordinator A, then Learner 1
- **Preconditions:** 9.1 and 12.1 done (hours ≥ minimum, assessment passed).
- **Steps:** open Learner 1's progress page; then, as Learner 1, open **My progress**.
- **Expected result:** both show **eligible** with every requirement met. The learner view shows
  nothing internal (no ids, no other learners).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 14. Certificate issuance

### 14.1 Issue a certificate

- **Role:** Coordinator A
- **Preconditions:** 13.2 done.
- **Steps:** on Learner 1's progress page → **Certificate** → **Issue certificate** → confirm.
- **Expected result:** a success message; the certificate shows its number (`CT-YYYY-XXXX-XXXX`
  format), issue date, expiry date (issue date + validity) and a green **Valid** badge. No
  verification code is shown as text.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 14.2 No duplicate certificate

- **Role:** Coordinator A
- **Preconditions:** 14.1 done.
- **Steps:** refresh the page; use the browser's back button and try to submit the form again.
- **Expected result:** the button is gone; a repeated submit is refused with "already has a
  valid certificate" (or similar). Only one certificate exists.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 14.3 Who cannot issue

- **Role:** Assessor A; Coordinator A for Learner 2
- **Preconditions:** 14.1 and 13.1 done.
- **Steps:** as Assessor A open Learner 1's progress page; as Coordinator A open Learner 2's.
- **Expected result:** no **Issue certificate** button in either case; Learner 2's page explains
  why (not eligible).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 15. PDF download

### 15.1 Learner downloads their certificate

- **Role:** Learner 1
- **Preconditions:** 14.1 and 1.2 done.
- **Steps:** **My certificates** → **Download PDF**. Download it a second time.
- **Expected result:** a PDF opens with the holder's name, organization, certificate title,
  number, issue and expiry dates, and a verification link/code. The second download gives the
  same document.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 15.2 Staff download; assessor cannot

- **Role:** Coordinator A, then Assessor A
- **Preconditions:** 14.1 done.
- **Steps:** as Coordinator A download from the certificate detail page. As Assessor A, open
  the download address copied from the coordinator's page.
- **Expected result:** the coordinator gets the PDF. The assessor is refused (no file).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 15.3 Another learner cannot download

- **Role:** Learner 2
- **Preconditions:** 14.1 done; the download address of Learner 1's certificate.
- **Steps:** open that address while signed in as Learner 2.
- **Expected result:** refused (not found / not allowed); no file.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 16. Public certificate verification

### 16.1 Verify a valid certificate

- **Role:** nobody signed in (private window)
- **Preconditions:** 15.1 done (the PDF shows the verification code/link).
- **Steps:** open `/verify`, type the code from the PDF → check. Also open the link printed on
  the PDF directly.
- **Expected result:** **VALID**, with holder name, organization, certificate title, number,
  issue date and "Valid until" date. Nothing else (no email, no ids, no reasons).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 16.2 Wrong code and rate limit

- **Role:** nobody signed in
- **Preconditions:** none.
- **Steps:** enter a made-up code in the right format. Then check more than 30 codes within
  10 minutes.
- **Expected result:** "No certificate matches this code." After 30 checks in 10 minutes,
  "Too many checks." appears until the window passes. (Locally, every visitor shares one limit.) The page never says whether a code was "almost" right.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 17. Expiry tracking

Expiring and expired certificates need dates prepared by a developer, because issuing always
starts a new validity period. **Local test database only, never production:**

```sql
-- docker compose exec db psql -U postgres -d credentialtrack
BEGIN;
SET LOCAL session_replication_role = replica;  -- bypasses the guard triggers for this test only
UPDATE certificates SET expires_at = now() + interval '20 days' WHERE number = 'CT-....';
COMMIT;
```

### 17.1 States and days remaining

- **Role:** Learner 1 and Coordinator A
- **Preconditions:** three certificates prepared: one expiring in more than 90 days, one in
  20 days, one 5 days in the past.
- **Steps:** open **My certificates** (learner) and the progress / register pages (staff).
- **Expected result:** green **Valid** with "Expires YYYY-MM-DD"; amber **Expiring soon** with
  "Expires in 20 days (date)"; orange **Expired** with "Expired 5 days ago (date)".
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 17.2 30 / 60 / 90-day lists

- **Role:** Coordinator A
- **Preconditions:** 17.1 prepared, plus one certificate at 45 days and one at 80 days.
- **Steps:** **Certificates** → status chips "Within 30 days", "Within 60 days" and
  "Expiring soon (90 days)".
- **Expected result:** 30 days: only the 20-day one; 60: also the 45-day one; 90: also the
  80-day one. Soonest first; counts match the list.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 17.3 Expired certificate on the public page

- **Role:** nobody signed in
- **Preconditions:** the expired certificate's code (from its PDF).
- **Steps:** verify it.
- **Expected result:** **EXPIRED** with the expiry date.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 18. Certificate revocation

### 18.1 Revoke with a reason

- **Role:** Coordinator A
- **Preconditions:** a valid certificate (for example Learner 1's).
- **Steps:** certificate detail page (or Learner 1's progress page) → **Revoke certificate** →
  try an empty reason, 4 characters and more than 500 characters; then a proper reason → confirm.
- **Expected result:** the bad reasons are refused with a clear message and nothing changes.
  With a proper reason: success, red **Revoked** badge, "Revoked on", "Revoked by" and
  "Reason (staff only)" are shown; the revoke form disappears.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 18.2 What others see after revocation

- **Role:** Learner 1; nobody signed in; Assessor A
- **Preconditions:** 18.1 done.
- **Steps:** Learner 1 opens **My certificates**; a private window verifies the code; Assessor A
  opens Learner 1's progress page.
- **Expected result:** the learner sees **Revoked** and the date, **no reason**, no download link
  and no revoke option. The public page shows **REVOKED**, the revocation date and "Expiry date"
  (not "Valid until"), and **no reason**. The assessor has no revoke option.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 18.3 Revocation is permanent; staff can still download

- **Role:** Coordinator A
- **Preconditions:** 18.1 done.
- **Steps:** look for any way to undo the revocation; download the PDF from the detail page.
- **Expected result:** there is no "un-revoke". Staff can still download the PDF; number and
  dates are unchanged.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 19. Staff certificate register

### 19.1 Register contents

- **Role:** Coordinator A
- **Preconditions:** several certificates in different states.
- **Steps:** open **Certificates**.
- **Expected result:** "Certificate register" with counts per state, status chips with counts,
  and rows with holder, program, number, dates and state. No verification codes anywhere.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 19.2 Detail and history

- **Role:** Coordinator A
- **Preconditions:** a revoked certificate that has been downloaded.
- **Steps:** open it from the register ("View certificate and history").
- **Expected result:** details, PDF status, revocation box (date, who, reason) and a history
  list (issued, document created, downloaded, revoked) with names and times — no internal
  details.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 19.3 Who can open the register

- **Role:** Assessor A, Learner 1
- **Preconditions:** none.
- **Steps:** type `/org/{slug}/certificates` and a certificate detail address directly.
- **Expected result:** both are refused (access denied); nothing about certificates is shown.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 20. Certificate filters and pagination

### 20.1 Every filter

- **Role:** Coordinator A
- **Preconditions:** 19.1.
- **Steps:** try each status chip; program; learner (part of a name, then part of an email);
  number (part of a number); issued from/to; expires from/to; each sort order; each page size;
  then **Reset filters**.
- **Expected result:** each filter narrows the list correctly and the counts match. Reset
  returns to all certificates.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 20.2 Bad filter values

- **Role:** Coordinator A
- **Preconditions:** none.
- **Steps:** set "issued from" after "issued to"; edit the address to `pageSize=500` and
  `status=unknown`.
- **Expected result:** a clear warning for the backwards range (other filters still apply);
  invalid address values are ignored or corrected without an error page.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 20.3 Pagination

- **Role:** Coordinator A
- **Preconditions:** more than 25 certificates (prepared by a developer, or use page size 10).
- **Steps:** use **Next** / **Previous**; open a page number past the end in the address.
- **Expected result:** filters are kept between pages; "Showing x–y of N" is right; a page past
  the end shows a "nothing on this page" message with a way back.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 21. Learner "My certificates" page

### 21.1 Own certificates only

- **Role:** Learner 1, then Learner 2
- **Preconditions:** Learner 1 has certificates in different states; Learner 2 has none.
- **Steps:** open **My certificates** as each learner.
- **Expected result:** Learner 1 sees only their own certificates with title, program,
  organization, number, dates, state and days remaining; download links only where allowed (not
  for revoked). Learner 2 sees the empty message ("You have no certificates yet…").
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 21.2 Staff cannot open it

- **Role:** Coordinator A, Assessor A
- **Preconditions:** none.
- **Steps:** type `/org/{slug}/my-certificates`.
- **Expected result:** access denied (the page is for learners).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 22. API testing

Use the browser (signed in) for GET requests, or the browser's developer tools for POST
requests from the same site. Never paste cookies into other tools or notes.

### 22.1 Register and detail API

- **Role:** Coordinator A
- **Preconditions:** certificates exist.
- **Steps:** open `/api/v1/orgs/{slug}/certificates?status=valid&pageSize=10` and
  `/api/v1/orgs/{slug}/certificates/{certificateId}`.
- **Expected result:** JSON `{ "data": [...], "meta": { page, pageSize, total, hasNext,
hasPrevious } }`; the detail has `data` with history. No verification codes or storage keys.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 22.2 Validation errors

- **Role:** Coordinator A
- **Preconditions:** none.
- **Steps:** open `/api/v1/orgs/{slug}/certificates?pageSize=500` and `?colour=red`.
- **Expected result:** **400** with `VALIDATION_FAILED`, field errors, a `requestId`, and no
  stack trace or SQL.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 22.3 Same rules as the pages

- **Role:** Assessor A, Learner 1
- **Preconditions:** none.
- **Steps:** open `/api/v1/orgs/{slug}/certificates` as each; as Learner 1 also open
  `/api/v1/orgs/{slug}/my/certificates`.
- **Expected result:** **403** for the register as both. Learner 1's own list works and contains
  only their certificates.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 22.4 Revoke API

- **Role:** Coordinator A
- **Preconditions:** a valid certificate.
- **Steps:** from the browser console on the app's own page:
  `fetch('/api/v1/orgs/{slug}/certificates/{certificateId}/revoke', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({reason:'Issued in error during testing'})}).then(r=>r.status)`.
  Run it twice.
- **Expected result:** first **200**; second **409** (already revoked).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 23. Tenant isolation testing

### 23.1 Another organization's pages

- **Role:** Owner B
- **Preconditions:** Org A's slug and a certificate id from Org A.
- **Steps:** open `/org/{OrgA-slug}/certificates`, the Org A certificate detail address, and the
  Org A download address.
- **Expected result:** refused or "not found" every time — nothing from Org A is shown, and
  the message does not confirm that the certificate exists.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 23.2 Another organization's API

- **Role:** Owner B
- **Preconditions:** as 23.1.
- **Steps:** open `/api/v1/orgs/{OrgA-slug}/certificates` and
  `/api/v1/orgs/{OrgB-slug}/certificates/{OrgA-certificateId}`.
- **Expected result:** **404** for both (no Org A data).
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 23.3 Cross-learner access

- **Role:** Learner 2
- **Preconditions:** Learner 1's enrollment id.
- **Steps:** open `/api/v1/orgs/{slug}/my/enrollments/{Learner1-enrollmentId}/assessment-attempts`.
- **Expected result:** refused / not found; none of Learner 1's results.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 24. Error handling

### 24.1 Unknown certificate

- **Role:** Coordinator A
- **Preconditions:** none.
- **Steps:** open a certificate detail address with a made-up id.
- **Expected result:** "Certificate not found" page with a link back; no technical details.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 24.2 Database unavailable

- **Role:** Coordinator A and Learner 1
- **Preconditions:** local environment only.
- **Steps:** `npm run db:stop`; reload **Certificates** and **My certificates**; open the
  register API. Then `npm run db:start`.
- **Expected result:** "temporarily unavailable" messages (API: **503**), no stack traces; the
  pages work again after the database starts.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 24.3 File storage turned off

- **Role:** Learner 1
- **Preconditions:** remove `FILE_STORAGE_DRIVER` from `.env.local` and restart.
- **Steps:** click **Download PDF**. Then restore the setting and restart.
- **Expected result:** "Certificate downloads are not available right now." (status 503); the
  rest of the page still works.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 24.4 Session expired

- **Role:** any signed-in user
- **Preconditions:** none.
- **Steps:** sign out in another tab, then submit a form (for example the register filters).
- **Expected result:** you are sent to sign in; no data is changed.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## 25. Dark mode and responsive checks

### 25.1 Dark mode

- **Role:** Coordinator A and Learner 1
- **Preconditions:** the operating system or browser set to dark mode.
- **Steps:** visit the program page (forms), learner progress page (assessments, eligibility,
  certificate, revoke form), **Certificates** (chips, filters, detail), **My certificates**,
  `/verify` and a verification result.
- **Expected result:** all text, badges (valid / expiring / expired / revoked), messages and
  form fields are readable with enough contrast.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 25.2 Narrow screen (about 360 px)

- **Role:** Coordinator A and Learner 1
- **Preconditions:** the browser's device toolbar at about 360 px wide.
- **Steps:** visit the same pages as 25.1.
- **Expected result:** filter forms stack in one column, chips and tabs wrap, long names and
  certificate numbers wrap, buttons stay usable, and there is no horizontal scrolling.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

### 25.3 Keyboard and screen reader basics

- **Role:** Learner 1
- **Preconditions:** none.
- **Steps:** use only the Tab key on **My certificates** and `/verify`.
- **Expected result:** every link and button can be reached and shows a visible focus outline;
  download links say which certificate they download.
- **Actual result:** ______________________________________________
- **Status:** ☐ PASS ☐ FAIL ☐ BLOCKED

---

## Sign-off

| Tester | Date | Environment (local / test) | Tests PASS | FAIL | BLOCKED | Notes |
| ------ | ---- | -------------------------- | ---------: | ---: | ------: | ----- |
|        |      |                            |            |      |         |       |
