# 02 — Owner User Guide

Back to [[README]] · Previous: [[01-PLATFORM-ADMIN-USER-GUIDE]] · Next: [[03-ADMIN-USER-GUIDE]]

## Table of contents

- [A. Role introduction](#a-role-introduction)
- [B. Login and first-time setup](#b-login-and-first-time-setup)
- [C. Navigation guide](#c-navigation-guide)
- [D. Complete workflow in the correct order](#d-complete-workflow-in-the-correct-order)
- [E. Feature-by-feature testing checklist](#e-feature-by-feature-testing-checklist)
- [F. Restrictions and security](#f-restrictions-and-security)
- [G. Troubleshooting](#g-troubleshooting)
- [H. Final completion checklist](#h-final-completion-checklist)

Test accounts: **OW — Olivia Owner (TEST)**, plus **O2 — Owen Second Owner (TEST)** for owner tests.

---

## A. Role introduction

**Who:** the head of a training provider (for example the director of Harbourview Clinical
Training).

**Responsibility:** the organization itself — its details, its people and who holds which role.

**Can do:** everything in the organization:

- organization **settings** (name, contact email, contact phone);
- **invite** people in any role, including **owner**; **revoke** open invitations;
- **change roles** and **remove members**, including other **owners**;
- every training feature a coordinator has (programs, materials, cohorts, enrollments,
  assessments, certificates, reports, exports) — described step by step in
  [[04-COORDINATOR-USER-GUIDE]];
- on **My exports**, see the list of **all** exports in the organization (details only).

**Cannot do:**

- change or remove **their own** membership (no "leave organization" button);
- **delete the organization** — the permission exists (`org:delete`), but **there is no page for
  it**. A platform admin can suspend the organization instead;
- **download other people's exports** — only the person who requested an export can download it;
- see "My …" learner pages (those are for learners);
- log, review or report training hours — that feature was removed for everyone (Step 12).

**Works with:** the platform admin (who may have created the organization), admins,
coordinators, assessors and learners.

**Finished workflow looks like:** Harbourview has its settings filled in, all test people have
joined with the right roles, role changes and removal were tested, and you understand what the
coordinator builds.

---

## B. Login and first-time setup

1. Create the OW account (see [[README#3.5 Create the test accounts|README §3.5]]) and set the
   display name at **Profile** to `Olivia Owner (TEST)`.
2. Open http://localhost:3000 → **Sign in** → Cognito → back to **Dashboard**.
3. **Two ways to become an owner:**
   - **A — the platform admin created the organization for you** (the test path): Dashboard
     shows **Pending invitations** → _Harbourview Clinical Training (TEST) · Invited as Owner ·
     expires YYYY-MM-DD_ → **Accept**.
   - **B — create it yourself:** Dashboard → **Create an organization** (`/orgs/new`). Any
     signed-in user who creates an organization becomes its owner.
4. **Finding your organization:** Dashboard lists it under **"Your organization"** (or **"Choose
   an organization"** if you have several) with your role. Click **Open Harbourview Clinical
   Training (TEST)** or the row. The top-bar link **Organizations** (`/orgs`) shows the same list.
5. The organization portal is `/org/harbourview-test/dashboard`. Under the name it says **Your
   role: owner** and shows the menu.
6. **Access denied:** a page you may not use sends you to **Access denied** (`/access/forbidden`):
   _"Your role in this organization does not allow this…"_. An organization you are not a
   member of shows **404**.
7. **Suspended:** if a platform admin suspends the organization, every organization page sends
   you to **Organization suspended** (`/access/suspended`); the dashboard lists it without an
   "Open" link. Data is kept.

---

## C. Navigation guide

The organization menu (`src/components/org-nav.tsx`) shows only what your role may use. Owner's
menu:

| Menu item    | URL                                  | What it does                                          | Changes data?              | Code                                       |
| ------------ | ------------------------------------ | ----------------------------------------------------- | -------------------------- | ------------------------------------------ |
| Overview     | `/org/harbourview-test/dashboard`    | Cards linking to every section you may use            | no                         | `src/app/org/[slug]/dashboard/page.tsx`    |
| Programs     | `/org/harbourview-test/programs`     | Programs list; new program                            | yes                        | `src/app/org/[slug]/programs/page.tsx`     |
| Cohorts      | `/org/harbourview-test/cohorts`      | All cohorts with filters                              | no (links to cohort pages) | `src/app/org/[slug]/cohorts/page.tsx`      |
| Certificates | `/org/harbourview-test/certificates` | Certificate register                                  | no (links to details)      | `src/app/org/[slug]/certificates/page.tsx` |
| Reports      | `/org/harbourview-test/reports`      | Four reports; Export CSV/PDF; My exports link         | creates exports            | `src/app/org/[slug]/reports/page.tsx`      |
| Staff        | `/org/harbourview-test/staff`        | Owners, admins, coordinators, assessors; invite staff | yes                        | `src/app/org/[slug]/staff/page.tsx`        |
| All members  | `/org/harbourview-test/members`      | Everyone including learners; invite any role          | yes                        | `src/app/org/[slug]/members/page.tsx`      |
| Settings     | `/org/harbourview-test/settings`     | Name and contact details                              | yes                        | `src/app/org/[slug]/settings/page.tsx`     |

Not in the menu but used: **My exports** `/org/harbourview-test/reports/exports` (link on the
Reports page). Note: the **All members** page has a "← Harbourview…" back link instead of the menu.

Order for a new organization: **Settings → All members / Staff (invite) → Programs** (hand over to
the coordinator) → later **Certificates, Reports**.

---

## D. Complete workflow in the correct order

### Step 1 — Sign in

**Where to go:** http://localhost:3000 → **Sign in**.

**What to do:** sign in as OW.

**Expected result:** `/dashboard` with "Welcome, Olivia Owner (TEST)".

**How to verify:** your email is shown under the heading.

**Next step:** Step 2.

**If something goes wrong:** see section G.

### Step 2 — Accept the owner invitation (or create the organization)

**Where to go:** `/dashboard` → **Pending invitations**.

**What to do:** click **Accept** next to Harbourview Clinical Training (TEST) (button shows
"Joining…").

**What information is required:** none.

**Expected result:** you are taken to `/org/harbourview-test/dashboard`.

**How to verify:** heading _Harbourview Clinical Training (TEST)_, **Your role: owner**.

**Alternative (no platform admin):** `/orgs/new` → **Organization name** (required, max 100) and
**URL** (filled in automatically from the name; 3–40 lowercase letters, numbers or hyphens) →
**Create organization** → you land on the new organization as owner.

**Next step:** Step 3.

**If something goes wrong:**

- No invitation shown → you signed in with a different or unverified email, or it expired (14
  days) or was revoked.
- _"This invitation is no longer available."_ — it was accepted, revoked or expired.
- _"You are already a member of this organization."_
- Create form: _"That URL is already taken. Please choose another."_, _"That URL is reserved…"_,
  _"Please enter a name."_

### Step 3 — Understand the organization dashboard

**Where to go:** **Overview** (`/org/harbourview-test/dashboard`).

**What to do:** read the cards. Each card is a menu section, some with a description (e.g.
Programs: _"Programs, courses, materials, cohorts and enrollments."_; Staff: _"Owners, admins,
coordinators and assessors: invite, change roles, remove."_; Settings: _"Organization name and
contact details."_).

**Expected result:** cards for Programs, Cohorts, Certificates, Reports, Staff, All members,
Settings.

**Next step:** Step 4.

### Step 4 — Configure organization settings

**Where to go:** menu **Settings** (`/org/harbourview-test/settings`).

**What to do:** fill in and click **Save settings**.

**What information is required:**

| Field             | Rule                                                                      | Test value                                  |
| ----------------- | ------------------------------------------------------------------------- | ------------------------------------------- |
| Organization name | required, max 100                                                         | keep `Harbourview Clinical Training (TEST)` |
| Contact email     | optional, valid email, max 320                                            | `training-office@example.com`               |
| Contact phone     | optional; digits, spaces, `+`, `-`, brackets; 6–30 characters; ≥ 6 digits | `+61 2 5550 1234`                           |

**Expected result:** green _"Settings saved."_ (or _"No changes."_ if nothing changed).

**How to verify:** reload — the values stay.

**Next step:** Step 5.

**If something goes wrong:** _"Please check the highlighted fields."_ with a message under the
field, e.g. _"Please enter a valid email address."_, _"Use digits, spaces, +, - and brackets (6
to 30 characters)."_, _"A phone number needs at least 6 digits."_

Note: the address (`harbourview-test`) cannot be changed here.

### Step 5 — Invite a second owner

**Where to go:** **All members** (`/org/harbourview-test/members`) → **Invite someone**.

**What to do:** **Email** `you+ct-owner2@yourmail.com`, **Role** `Owner` → **Invite**.

**What information is required:** Email (required, valid, max 320); Role (Owner, Admin,
Coordinator, Assessor, Learner; default Learner).

**Expected result:** _"Invitation saved for you+ct-owner2@…. They can accept it after signing in
with that verified email."_

**How to verify:** **Open invitations** lists the email, "owner · expires YYYY-MM-DD" and a
**Revoke** button. The page notes: _"No email is sent… Invitations expire after 14 days."_

**Next step:** Step 6.

**If something goes wrong:** _"There is already an open invitation for that email address."_,
_"That person is already a member of this organization."_, _"Please enter a valid email address."_

### Step 6 — Invite admin, coordinator, assessor and learners

**Where to go:** staff on **Staff** (`/org/harbourview-test/staff`) → **Invite staff** (roles:
Owner, Admin, Coordinator, Assessor); learners on **All members** → **Invite someone**.

**What to do:** create these invitations:

| Email                          | Role        | Page        |
| ------------------------------ | ----------- | ----------- |
| `you+ct-admin@yourmail.com`    | Admin       | Staff       |
| `you+ct-coord@yourmail.com`    | Coordinator | Staff       |
| `you+ct-assessor@yourmail.com` | Assessor    | Staff       |
| `you+ct-learner@yourmail.com`  | Learner     | All members |
| `you+ct-learner2@yourmail.com` | Learner     | All members |

**Expected result:** the success message each time; the Staff page lists staff invitations under
**Open staff invitations**, All members lists all under **Open invitations**.

**How to verify:** 6 open invitations in total (with O2's).

**Next step:** Step 7.

### Step 7 — Manage invitations (revoke one)

**Where to go:** **All members** → invite `you+ct-unused@yourmail.com` as **Learner** → in
**Open invitations** click **Revoke** on it.

**Expected result:** _"Invitation revoked."_; it disappears from the list.

**How to verify:** the revoked person would see nothing on their dashboard.

**Next step:** Step 8.

**If something goes wrong:** _"That invitation is no longer open."_ (already accepted/revoked).

### Step 8 — Member onboarding (each person accepts)

**Where to go:** each invited person signs in (own window) → **Dashboard** → **Pending
invitations** → **Accept**.

**What to do:** ask O2, AD, CO, AS, LE and L2 to accept (you do it yourself in their windows).

**Expected result:** each lands on `/org/harbourview-test/dashboard` with their role.

**How to verify:** as OW, **All members** lists everyone with their role; **Open invitations**
says _"No open invitations."_; **Staff** shows only staff roles (no learners).

**Next step:** Step 9.

### Step 9 — Change a member's role

**Where to go:** **All members** → row of **Lena Learner Two (TEST)**.

**What to do:** in the role dropdown choose **Coordinator** → **Save**. Then change it back to
**Learner** → **Save**.

**Expected result:** _"Role updated."_ each time.

**How to verify:** reload: the role shows as selected. While L2 was coordinator, L2's menu
showed Programs, Cohorts, Certificates, Reports etc.; after changing back, learner menu again.

**Next step:** Step 10.

**If something goes wrong:** your own row has no dropdown (you cannot change yourself); message
_"You cannot change or remove your own membership here."_ if forced.

> Tip: do this **before** L2 is enrolled, to keep the training data simple.

### Step 10 — Manage other owners

**Where to go:** **Staff** → row of **Owen Second Owner (TEST)**.

**What to do:** change O2 from **Owner** to **Admin** → **Save**; then back to **Owner** →
**Save**.

**Expected result:** _"Role updated."_

**How to verify:** as AD (admin) open **Staff**: owner rows show only a role label, **no
dropdown or Remove button** — only owners manage owners. Admins also do not get "Owner" in the
invite role list.

**Next step:** Step 11.

### Step 11 — Remove a member

**Where to go:** **Staff** → row of **Owen Second Owner (TEST)** → **Remove**.

**What to do:** confirm _"Remove this member from the organization?"_ → **OK**.

**Expected result:** _"Member removed."_; O2 disappears from the lists.

**How to verify:** as O2, reload `/org/harbourview-test/dashboard` → **404** (no longer a
member); O2's dashboard no longer lists Harbourview.

**Next step:** Step 12.

**If something goes wrong:** _"Only an owner can remove an owner."_ (when an admin tries);
_"An organization must keep at least one active owner."_

### Step 12 — Training hours are removed (nothing to do)

Learners used to type in their training hours. Hours typed in by hand could be wrong or faked,
so this feature was **removed**: there is no hours page, hours report, hours export or hours
audit any more. Courses are now completed like this:

- a **normal course** completes **automatically** when the learner has finished all its
  materials (read each file and pressed **Mark as done**, watched each video to the end);
- a **practical course** is marked complete by the learner's **trainer** (see
  [[04-COORDINATOR-USER-GUIDE]] Steps 20–21).

Hour entries made before the change stay in the database for the record (nothing was deleted),
but the app cannot read or change them.

**How to verify:** open `/org/harbourview-test/audit/hours` → _page not found_ (404).

**Next step:** Step 13.

### Step 13 — Understand programs, cohorts, certificates, reports and exports

**Where to go:** **Programs**, **Cohorts**, **Certificates**, **Reports**.

**What to do:** look around after the coordinator has built the training
([[04-COORDINATOR-USER-GUIDE]]). As owner you can do every coordinator action yourself (same
buttons). Then open **Reports → My exports** (`/org/harbourview-test/reports/exports`).

**Expected result on My exports:** two tables: **My exports** (your own, with a **Download**
link when ready) and **All exports in this organization** (columns Requested by, Report, Status,
Requested, Completed, Expires, Rows, Size) — the second table is for owners and admins only.

**How to verify (requester-only downloads):** the organization table has **no download
column**: you can see that Chloe Coordinator requested an export, but you cannot download it.
Only the requester can.

**Next step:** Step 14.

### Step 14 — Organization deletion limitation

**What to know:** there is **no button to delete** the organization anywhere. To stop an
organization, ask the platform admin to **suspend** it ([[01-PLATFORM-ADMIN-USER-GUIDE]] Step 7).

**Next step:** done. Continue with [[README#5. End-to-end test order (all roles together)|the end-to-end order]].

---

## E. Feature-by-feature testing checklist

### E1. Joining

- [ ] Pending invitation visible to OW only after signing in with the invited verified email.
- [ ] **Accept** → lands on the org dashboard with "Your role: owner".
- [ ] (Alternative) `/orgs/new` creates an organization; the creator is owner.

### E2. Settings

- [ ] Save name, email, phone → "Settings saved."
- [ ] Save again unchanged → "No changes."
- [ ] Negative: phone `12` → phone message.
- [ ] Negative: email `abc` → email message.
- [ ] Negative: empty name → browser requires it / "Please enter a name."

### E3. Invitations

- [ ] Invite owner, admin, coordinator, assessor, learner(s) → success message each.
- [ ] Staff page invite list offers Owner/Admin/Coordinator/Assessor only (no Learner).
- [ ] Negative: invite the same email twice → "There is already an open invitation…".
- [ ] Negative: invite an existing member's email → "That person is already a member…".
- [ ] Revoke an invitation → "Invitation revoked." and the person sees nothing.

### E4. Roles and removal

- [ ] Change a learner to coordinator and back → "Role updated."; their menu changes.
- [ ] Change an owner to admin and back.
- [ ] Your own row has no dropdown/Remove.
- [ ] Remove a member → "Member removed."; they get 404 on the org.

### E5. Training hours removed

- [ ] No hours item in the menu; `/org/harbourview-test/audit/hours` shows page not found.
- [ ] Reports have no Training hours tab.

### E6. Training areas (as owner)

- [ ] Programs, Cohorts, Certificates, Reports open (see [[04-COORDINATOR-USER-GUIDE]] for actions).
- [ ] My exports shows "All exports in this organization".
- [ ] The organization table has no download links (only the requester can download).

### E7. Limitations

- [ ] Confirm there is no "delete organization" anywhere.
- [ ] Confirm there is no "leave organization".

---

## F. Restrictions and security

| Attempt                                                        | Expected                                                                              |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Change/remove your own membership                              | No controls; server message _"You cannot change or remove your own membership here."_ |
| Open `/org/other-org-test/dashboard` (L2's other organization) | **404**                                                                               |
| Download an export requested by someone else                   | Not offered; a direct link is refused                                                 |
| Open learner pages `/org/harbourview-test/my-training`         | **Access denied** (owners do not have `records:view-own`)                             |
| Log, review or report training hours                           | Not possible for anyone (feature removed)                                             |
| Delete organization                                            | No page                                                                               |

Information visible to owners: everything in their organization (members with emails, training
records, audit), but **never** another organization's data.

Safe negative tests only with (TEST) organizations and accounts.

---

## G. Troubleshooting

| Problem                                   | What to do                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Invitation not visible to the invitee     | Same exact email, verified, not expired (14 days), not revoked. Ask them to reload `/dashboard`. |
| Menu item missing                         | The menu follows the role. Check **Your role:** under the organization name.                     |
| Access denied                             | That page needs another role (e.g. learner pages).                                               |
| Organization suspended                    | Ask the platform admin to reactivate.                                                            |
| "Something went wrong. Please try again." | Check the `npm run dev` terminal and that the database is running.                               |
| Pages fail with database errors           | Run `npm run db:migrate` (README §3.1).                                                          |

---

## H. Final completion checklist

- [ ] Signed in as OW and accepted the owner invitation.
- [ ] Explored the Overview cards and menu.
- [ ] Saved settings; tested invalid phone/email.
- [ ] Invited O2 (owner), AD, CO, AS, LE, L2; revoked X.
- [ ] Everyone accepted; lists correct.
- [ ] Changed roles (learner ↔ coordinator, owner ↔ admin).
- [ ] Confirmed admins cannot manage owners.
- [ ] Removed O2; O2 gets 404.
- [ ] Hours audit address shows page not found (feature removed).
- [ ] Opened Programs, Cohorts, Certificates, Reports.
- [ ] Saw "All exports in this organization"; could not download others' exports.
- [ ] Confirmed no delete-organization and no leave-organization feature.
- [ ] Confirmed 404 on another organization.
