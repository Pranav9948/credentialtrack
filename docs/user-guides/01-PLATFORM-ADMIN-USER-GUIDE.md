# 01 — Platform Admin User Guide

Back to [[README]] · Next: [[02-OWNER-USER-GUIDE]]

## Table of contents

- [A. Role introduction](#a-role-introduction)
- [B. Login and first-time setup](#b-login-and-first-time-setup)
- [C. Navigation guide](#c-navigation-guide)
- [D. Complete workflow in the correct order](#d-complete-workflow-in-the-correct-order)
- [E. Feature-by-feature testing checklist](#e-feature-by-feature-testing-checklist)
- [F. Restrictions and security](#f-restrictions-and-security)
- [G. Troubleshooting](#g-troubleshooting)
- [H. Final completion checklist](#h-final-completion-checklist)

Test account: **PA — Pat Platform (TEST)** (see [[README#4. Test accounts and test data (use these everywhere)|README §4]]).

---

## A. Role introduction

**Who:** the person who operates the CredentialTrack service for all training providers.

**Responsibility:** onboarding training providers (organizations) and pausing them when needed.

**Can do (in the browser):**

- See every organization (name, address, status, number of active members, creation date).
- Create an organization **for a provider**, naming the email of its future owner.
- Open an organization's **member list** (read only; this view is recorded in that
  organization's audit log).
- **Suspend** an organization (its members are blocked; data is kept) and **reactivate** it.

**Cannot do:**

- Cannot see programs, cohorts, learner progress, certificates or reports of any organization. The page
  says: _"Platform admins do not join organizations and cannot see their training data."_
- Cannot invite, change or remove organization members.
- Cannot delete an organization (no page exists for this).
- Cannot make someone else a platform admin in the browser — command line only.

**Platform admin vs Owner:** platform admin works _above_ organizations (create / suspend). An
**owner** works _inside_ one organization (people, settings, training). When the platform admin
creates an organization, they do **not** become a member of it; the named provider becomes the
owner by accepting the invitation.

**Works with:** the **Owner** of each organization (they accept the owner invitation).

**Finished workflow looks like:** Harbourview Clinical Training (TEST) exists, its owner has
accepted, and you have suspended and reactivated it once, confirming members were blocked and
then let back in.

---

## B. Login and first-time setup

### Making the account a platform admin (command line, once)

1. Create the PA account and sign in once (see [[README#3.5 Create the test accounts|README §3.5]]).
2. In a terminal in the project folder:

   ```powershell
   npm run admin:grant -- --email you+ct-platform@yourmail.com
   ```

   The person must have signed in at least once **with a verified email**.

3. To remove admin rights later: `npm run admin:revoke -- --email …`.

Code: `scripts/db/grant-admin.mts`; the check is `src/server/authz/platform-admin.ts` (the flag
`users.is_platform_admin` is read from the database on every request).

### Signing in

1. Open **http://localhost:3000**.
2. Click **Sign in** (top right, or the button in the middle of the home page).
3. The browser goes to the Cognito sign-in screen. Enter the PA email and password.
4. You come back to **Dashboard** (`/dashboard`): _"Welcome, Pat Platform (TEST)"_. Because the
   platform admin has no organization, it shows _"You are not part of an organization yet"_.
5. There is **no link to the admin area** in the menu. Type the address yourself:
   **http://localhost:3000/admin**.

### If access is denied

- A normal user (not admin) who opens `/admin` gets a **404 "not found"** page — by design, the
  admin area is hidden from non-admins.
- If you were just granted admin, sign out and sign in again, then reload `/admin`.

### Suspended organizations

Suspension affects **members** of the organization, not the platform admin. See Step 8.

---

## C. Navigation guide

| Page / item                       | URL                | What it does                                                         | Read only?                        | Code                                                      |
| --------------------------------- | ------------------ | -------------------------------------------------------------------- | --------------------------------- | --------------------------------------------------------- |
| Top bar: Dashboard                | `/dashboard`       | Your welcome page                                                    | yes                               | `src/app/dashboard/page.tsx`                              |
| Top bar: Organizations            | `/orgs`            | Organizations you are a **member** of (none for PA)                  | yes                               | `src/app/orgs/page.tsx`                                   |
| Top bar: Profile                  | `/profile`         | Change your display name                                             | no                                | `src/app/profile/page.tsx`                                |
| Top bar: Sign out                 | (button)           | Ends the session                                                     | —                                 | `src/app/auth/logout/route.ts`                            |
| **Platform admin** (type the URL) | `/admin`           | Create organizations; list all; Suspend / Reactivate; "Members" link | no                                | `src/app/admin/page.tsx`, `admin-forms.tsx`, `actions.ts` |
| Organization members (admin)      | `/admin/orgs/<id>` | Name, address, status, list of members and roles                     | **yes** (and the view is audited) | `src/app/admin/orgs/[id]/page.tsx`                        |

Typical path: `/admin` → create → **Members** link → back (← Platform admin) → Suspend /
Reactivate.

---

## D. Complete workflow in the correct order

### Step 1 — Sign in

**Where to go:** http://localhost:3000 → **Sign in**.

**What to do:** Sign in with the PA account.

**What information is required:** PA email and password.

**Expected result:** You land on `/dashboard` with "Welcome, …".

**How to verify:** Top bar shows **Dashboard · Organizations · Profile · Sign out**.

**Next step:** Step 2.

**If something goes wrong:** "Sign-in didn't complete" page (`/auth/error`) → click **Try again**
(link to `/auth/login`). Wrong password is handled on the Cognito screen.

### Step 2 — Open the Platform admin page

**Where to go:** type **http://localhost:3000/admin**.

**What to do:** Read the page.

**What information is required:** none.

**Expected result:** Heading **Platform admin**, a form **"Create an organization for a
provider"**, and **"Organizations (N)"**.

**How to verify:** The subtitle says platform admins cannot see training data.

**Next step:** Step 3.

**If something goes wrong:** 404 → the account is not a platform admin (see section B), or you
need to sign out and in again.

### Step 3 — Understand the organization list

**Where to go:** `/admin`, section **Organizations (N)**.

**What to do:** Look at each row.

**Expected result:** Each row shows the **name** (with an amber **Suspended** label if
suspended), the address `/org/<slug>`, **"N active members"**, **"created YYYY-MM-DD"**, a
**Members** link and a **Suspend** (or **Reactivate**) button.

**How to verify:** The count in the heading equals the number of rows.

**Next step:** Step 4.

### Step 4 — Create a training-provider organization

**Where to go:** `/admin` → **Create an organization for a provider**.

**What to do:** Fill in the three fields and click **Create**.

**What information is required:**

| Field                | Rule                                                                                              | Test value                             |
| -------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Organization name    | required, 1–100 characters                                                                        | `Harbourview Clinical Training (TEST)` |
| URL (/org/…)         | required, 3–40 lowercase letters, numbers or hyphens, start and end with a letter/number, no `--` | `harbourview-test`                     |
| Provider owner email | required, valid email, max 320                                                                    | `you+ct-owner@yourmail.com`            |

**Expected result:** Green message: _"Created Harbourview Clinical Training (TEST).
you+ct-owner@… can accept the owner invitation after signing in with that verified email."_

**How to verify:** A new row appears with `/org/harbourview-test` and **0 active members**.

**Next step:** Step 5.

**If something goes wrong (actual messages):**

- _"That URL is already taken. Please choose another."_ — the slug exists.
- _"That URL is reserved. Please choose another."_ — reserved words: admin, api, app, auth,
  help, login, logout, new, org, orgs, settings, support, www.
- _"Use 3-40 lowercase letters, numbers or hyphens, starting and ending with a letter or number."_
- _"Please enter a valid email address."_
- _"Something went wrong. Please try again."_ — check the terminal running `npm run dev`.

### Step 5 — Open the organization's details

**Where to go:** `/admin` → the Harbourview row → **Members**.

**What to do:** Read the page (`/admin/orgs/<id>`).

**Expected result:** Name, `/org/harbourview-test` · **active**, the note _"Read-only. This view is
recorded in the organization's audit log."_ and either:

- _"No members yet. If you created it for a provider, the owner invitation may still be open."_
  (before the owner accepts), or
- the member list: name, email (or "email not verified"), role (and "(disabled)" if so).

**How to verify:** After OW accepts (see [[02-OWNER-USER-GUIDE]] Step 2), reload: Olivia Owner
(TEST) appears with role **owner**.

**Next step:** Step 6.

**If something goes wrong:** 404 for an unknown id.

### Step 6 — Review organization information

**Where to go:** `/admin`.

**What to do:** Confirm the row now says **1 active member** (after the owner accepted) and,
later, more as people join.

**Expected result:** Member count grows as invitations are accepted.

**Next step:** Continue the end-to-end test ([[README#5. End-to-end test order (all roles together)|README §5]]).
Return here for Steps 7–10 at **phase 13**, when the organization has several members.

### Step 7 — Suspend an organization

**Where to go:** `/admin` → Harbourview row → **Suspend**.

**What to do:** Click **Suspend**. The browser asks: _"Suspend this organization? Its members
will be blocked; data is kept."_ Click **OK**.

**Expected result:** The row shows the amber **Suspended** label; the button now says
**Reactivate**.

**How to verify:** Open **Members** for the org: status shows **suspended**.

**Next step:** Step 8.

**If something goes wrong:** _"Already suspended."_ — someone else suspended it; reload.

### Step 8 — Verify suspended-member behaviour

**Where to go:** In another browser window, sign in as a member (e.g. **CO**).

**What to do:**

1. Open `/dashboard`: the organization is listed but there is **no "Open …" link** for a
   suspended organization.
2. Type http://localhost:3000/org/harbourview-test/dashboard.

**Expected result:** You are sent to `/access/suspended`: **"Organization suspended"** with a
link back to Dashboard. Any form submitted in the organization returns _"This organization is
suspended."_

**How to verify:** Try two or three organization pages (e.g. `/org/harbourview-test/programs`) —
all go to the suspended page.

**Next step:** Step 9.

### Step 9 — Reactivate the organization

**Where to go:** `/admin` → Harbourview → **Reactivate** (no confirmation dialog).

**Expected result:** The Suspended label disappears; the button says **Suspend** again.

**If something goes wrong:** _"Already active."_

**Next step:** Step 10.

### Step 10 — Verify members can access it again

**Where to go:** As CO, reload http://localhost:3000/org/harbourview-test/dashboard.

**Expected result:** The organization overview opens normally; all data is still there.

**Next step:** Done. Continue with [[README#5. End-to-end test order (all roles together)|README phase 14]].

---

## E. Feature-by-feature testing checklist

### E1. Admin area access

- [ ] As PA, open `/admin` → page **Platform admin** loads.
- [ ] As a non-admin (e.g. LE), open `/admin` → **404**.
- [ ] As a non-admin, open `/admin/orgs/<the Harbourview id>` → **404**.
- [ ] Signed out, open `/admin` → redirected to sign in.

### E2. Create organization for a provider

- [ ] Create `Harbourview Clinical Training (TEST)` / `harbourview-test` / OW email → green message.
- [ ] Row appears with 0 active members.
- [ ] Negative: same slug again → _"That URL is already taken…"_.
- [ ] Negative: slug `admin` → _"That URL is reserved…"_.
- [ ] Negative: slug `ab` (too short) → browser blocks it (minimum 3 characters) or the format message.
- [ ] Negative: slug `Bad--Slug` → format message.
- [ ] Negative: email `not-an-email` → validation message.
- [ ] As OW, sign in → **Pending invitations** shows Harbourview, "Invited as Owner · expires YYYY-MM-DD".

### E3. Member list (read only)

- [ ] **Members** link opens `/admin/orgs/<id>`.
- [ ] Before OW accepts: "No members yet…".
- [ ] After OW accepts: Olivia Owner (TEST) · owner.
- [ ] No edit buttons exist on the page.
- [ ] (Audit) The view is recorded in the organization's audit log — **Needs verification** in
      the UI: no organization page lists this kind of event, so it is not visible in the browser.

### E4. Suspend / reactivate

- [ ] Suspend asks for confirmation; Cancel keeps it active.
- [ ] Suspend → amber label; button becomes Reactivate.
- [ ] Member's dashboard shows the org without an "Open" link.
- [ ] Member opening any `/org/harbourview-test/...` page → `/access/suspended`.
- [ ] Reactivate → member can open the org again; data unchanged.

---

## F. Restrictions and security

| Attempt                                                                   | Expected                                        |
| ------------------------------------------------------------------------- | ----------------------------------------------- |
| PA opens `/org/harbourview-test/dashboard`                                | **404** (PA is not a member)                    |
| PA opens `/org/harbourview-test/programs`                                 | **404**                                         |
| Non-admin opens `/admin`                                                  | **404** (the admin area does not reveal itself) |
| Non-admin submits the admin form (e.g. old open tab after `admin:revoke`) | _"Not found."_                                  |
| Granting admin in the browser                                             | Not possible — only `npm run admin:grant`       |
| Deleting an organization                                                  | Not available anywhere in the UI                |

Safe negative tests: use only the (TEST) organizations and accounts. Never test with real data.

What the platform admin can see: organization names, slugs, status, member counts, creation
dates, and member names/emails/roles. Nothing about training.

---

## G. Troubleshooting

| Problem                                    | What to do                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `/admin` shows 404                         | Run `npm run admin:grant -- --email <PA email>`; sign out and in.                                                  |
| `admin:grant` says the user was not found  | Sign in once with that email (verified) first.                                                                     |
| Sign-in loops or "Sign-in didn't complete" | Make sure the app runs on http://localhost:3000; try again; check the `npm run dev` terminal.                      |
| Owner says no invitation is shown          | They must sign in with **exactly** the email you typed, and it must be verified. Invitations expire after 14 days. |
| "Something went wrong. Please try again."  | Check the `npm run dev` terminal and that the database is running (`npm run db:start`).                            |
| Pages error about missing tables           | Run `npm run db:migrate` ([[README#3.1 Start the database and bring it up to date                                  | README §3.1]]). |

---

## H. Final completion checklist

- [ ] PA account created, verified, granted platform admin by command line.
- [ ] Opened `/admin` and understood the list.
- [ ] Created Harbourview for OW; saw the success message.
- [ ] Saw all validation errors in E2.
- [ ] Opened the member list before and after the owner accepted.
- [ ] Suspended Harbourview; confirmed a member is blocked.
- [ ] Reactivated; confirmed the member is back.
- [ ] Confirmed PA cannot open any organization page (404).
- [ ] Confirmed a non-admin cannot open `/admin` (404).
