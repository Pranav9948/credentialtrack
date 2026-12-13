# 03 — Admin User Guide

Back to [[README]] · Previous: [[02-OWNER-USER-GUIDE]] · Next: [[04-COORDINATOR-USER-GUIDE]]

## Table of contents

- [A. Role introduction](#a-role-introduction)
- [B. Login and first-time setup](#b-login-and-first-time-setup)
- [C. Navigation guide](#c-navigation-guide)
- [D. Complete workflow in the correct order](#d-complete-workflow-in-the-correct-order)
- [E. Feature-by-feature testing checklist](#e-feature-by-feature-testing-checklist)
- [F. Restrictions and security](#f-restrictions-and-security)
- [G. Troubleshooting](#g-troubleshooting)
- [H. Final completion checklist](#h-final-completion-checklist)

Test account: **AD — Adam Admin (TEST)**. Invited as **Admin** by OW ([[02-OWNER-USER-GUIDE]] Step 6).

---

## A. Role introduction

**Who:** the office manager / administrator of a training provider.

**Responsibility:** keeping people and organization details in order, and (if needed) helping
run the training.

**Can do:**

- organization **settings** (name, contact email, contact phone);
- **invite** people as **Admin, Coordinator, Assessor or Learner**; **revoke** their open
  invitations;
- **change roles** and **remove** members who are **not owners**;
- every training feature of a coordinator (see [[04-COORDINATOR-USER-GUIDE]]);
- see **All exports in this organization** on My exports (details only).

**Cannot do (differences from Owner):**

| Action                                   |            Owner             |             Admin              |
| ---------------------------------------- | :--------------------------: | :----------------------------: |
| Invite someone as **Owner**              |              ✅              | ❌ (Owner is not in the list)  |
| Change an owner's role / remove an owner |              ✅              | ❌ (no controls on owner rows) |
| Revoke an **owner** invitation           |              ✅              |  ❌ (no Revoke button on it)   |
| Delete the organization                  | permission only, **no page** |               ❌               |

Also cannot: change or remove themselves, download other people's exports, use learner pages.

**Works with:** owners (above), coordinators, assessors, learners.

**Finished workflow looks like:** settings checked, a role change tested, owner restrictions
confirmed, reports and exports understood.

---

## B. Login and first-time setup

1. Create the AD account; set the name `Adam Admin (TEST)` at **Profile** (`/profile`).
2. http://localhost:3000 → **Sign in** → **Dashboard**.
3. **Pending invitations** → _Harbourview Clinical Training (TEST) · Invited as Admin_ →
   **Accept** → you land on `/org/harbourview-test/dashboard`, **Your role: admin**.
4. Later, open the organization from **Dashboard** (**Open Harbourview Clinical Training
   (TEST)**) or top bar **Organizations**.
5. Access denied → `/access/forbidden` (_"Your role in this organization does not allow
   this…"_). Not a member → 404. Suspended → `/access/suspended`.

General sign-in details: [[02-OWNER-USER-GUIDE#B. Login and first-time setup]].

---

## C. Navigation guide

Admin has the **same menu as Owner**: Overview, Programs, Cohorts, Certificates, Reports, Staff,
All members, Settings. Table with URLs and code paths:
[[02-OWNER-USER-GUIDE#C. Navigation guide]].

What looks different for an admin:

| Page             | Difference                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| Staff            | Owner rows show only a role label (no dropdown, no Remove). Invite roles: Admin, Coordinator, Assessor. |
| All members      | Same as Staff; invite roles: Admin, Coordinator, Assessor, Learner.                                     |
| Open invitations | Owner invitations have no **Revoke** button.                                                            |

---

## D. Complete workflow in the correct order

### Step 1 — Sign in and accept the invitation

**Where to go:** http://localhost:3000 → **Sign in** → `/dashboard`.

**What to do:** **Accept** the Harbourview invitation.

**Expected result:** `/org/harbourview-test/dashboard`, **Your role: admin**.

**How to verify:** the menu includes **Staff**, **All members** and **Settings**.

**Next step:** Step 2.

**If something goes wrong:** no invitation → wrong/unverified email or it expired; see
[[02-OWNER-USER-GUIDE#G. Troubleshooting]].

### Step 2 — Open the organization overview

**Where to go:** **Overview**.

**What to do:** check the cards are the same as for the owner.

**Next step:** Step 3.

### Step 3 — Configure organization settings

**Where to go:** **Settings** (`/org/harbourview-test/settings`).

**What to do:** change **Contact phone** to `+61 2 5550 9999` → **Save settings**; then set it back to
`+61 2 5550 1234` → **Save settings**.

**What information is required:** Organization name (required, max 100), Contact email
(optional), Contact phone (optional, 6–30 characters, at least 6 digits).

**Expected result:** _"Settings saved."_

**How to verify:** reload.

**Next step:** Step 4.

**If something goes wrong:** _"Please check the highlighted fields."_ (field messages as in
[[02-OWNER-USER-GUIDE]] Step 4); _"Only owners and admins can change settings."_ if your role
changed.

### Step 4 — Invite a member

**Where to go:** **All members** → **Invite someone**.

**What to do:** open the **Role** list and confirm **Owner is missing**. Invite
`you+ct-unused@yourmail.com` as **Assessor** → **Invite**.

**Expected result:** _"Invitation saved for you+ct-unused@…. They can accept it after signing in
with that verified email."_

**How to verify:** it appears in **Open invitations** with a **Revoke** button.

**Next step:** Step 5.

### Step 5 — Manage staff and invitations

**Where to go:** **Staff** (`/org/harbourview-test/staff`).

**What to do:**

1. Look at the **Staff** list: OW appears with "owner · active" and **no controls**.
2. Under **Open staff invitations**, click **Revoke** on `you+ct-unused@…`.

**Expected result:** _"Invitation revoked."_

**How to verify:** the invitation is gone from both Staff and All members.

**Next step:** Step 6.

### Step 6 — Change roles where permitted

**Where to go:** **All members** → row of **Lena Learner Two (TEST)** (before she is enrolled) or
any non-owner.

**What to do:** change to **Assessor** → **Save** → back to **Learner** → **Save**.

**Expected result:** _"Role updated."_

**How to verify:** the dropdown list never offers **Owner**.

**Next step:** Step 7.

**If something goes wrong:** _"Only an owner can grant, change or remove the owner role."_

### Step 7 — Remove members (non-owners only)

**Where to go:** **All members**.

**What to do:** to test safely, invite `you+ct-unused@yourmail.com` as **Learner** again, sign in
with that address in another window and **Accept** (this needs a real inbox for that address),
then **Remove** that member (confirm _"Remove this member from the organization?"_).
If you do not want an extra account, just confirm that **owner rows have no Remove button**.

**Expected result:** _"Member removed."_

**How to verify:** the person's next visit to the organization shows 404.

**Next step:** Step 8.

### Step 8 — Training hours are removed (nothing to do)

Learners no longer type in training hours, and there is no hours page, report, export or audit
any more. A normal course completes automatically from its materials; a practical course is
marked complete by the learner's trainer (see [[04-COORDINATOR-USER-GUIDE]] Steps 20–21). Old
hour entries stay in the database for the record, but the app cannot read or change them.

**How to verify:** open `/org/harbourview-test/audit/hours` → _page not found_ (404).

**Next step:** Step 9.

### Step 9 — Understand coordinator operations

**What to do:** read [[04-COORDINATOR-USER-GUIDE]] sections A and D. As admin you see the same
buttons on Programs, Cohorts, learner progress, Certificates and Reports and can do any of
those steps.

**Next step:** Step 10.

### Step 10 — Review reports and exports

**Where to go:** **Reports** (`/org/harbourview-test/reports`) → **Export CSV** on the
Completion tab → you are taken to **My exports**.

**Expected result:** your export appears in **My exports** (Waiting to start / Being created /
**Download CSV**). Below, **All exports in this organization** lists everyone's exports without
download links.

**How to verify:** download your own CSV; confirm you cannot download Chloe's export.

**Next step:** done.

---

## E. Feature-by-feature testing checklist

### E1. Joining and navigation

- [ ] Accept admin invitation → "Your role: admin".
- [ ] Menu identical to owner's.

### E2. Settings

- [ ] Save a change → "Settings saved."
- [ ] Negative: invalid phone → field message.

### E3. Invitations

- [ ] Role list has no "Owner" (All members and Staff).
- [ ] Invite assessor → success.
- [ ] Revoke it → "Invitation revoked."
- [ ] Owner invitations (if any open) show no Revoke button.

### E4. Roles and removal

- [ ] Change a non-owner's role and back.
- [ ] Owner rows have no dropdown/Remove.
- [ ] Your own row has no controls.
- [ ] (Optional) Remove a non-owner → "Member removed."

### E5. Training hours removed

- [ ] No hours item in the menu; `/org/harbourview-test/audit/hours` shows page not found.

### E6. Reports and exports

- [ ] Export CSV → My exports → Download.
- [ ] "All exports in this organization" visible; no download links there.

---

## F. Restrictions and security

| Attempt                              | Expected                                                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Invite an owner                      | Option not offered; server: _"Only an owner can invite another owner."_                                                     |
| Change/remove an owner               | No controls; server: _"Only an owner can grant, change or remove the owner role."_ / _"Only an owner can remove an owner."_ |
| Revoke an owner invitation           | No button; server: _"Only an owner can revoke an owner invitation."_                                                        |
| Change yourself                      | No controls                                                                                                                 |
| Open `/org/other-org-test/dashboard` | 404                                                                                                                         |
| Learner pages (`/my-training` etc.)  | Access denied                                                                                                               |
| Delete organization                  | No page                                                                                                                     |

---

## G. Troubleshooting

Same as [[02-OWNER-USER-GUIDE#G. Troubleshooting]], plus:

| Problem                                      | Reason                                                                                  |
| -------------------------------------------- | --------------------------------------------------------------------------------------- |
| "Owner" missing from the role list           | By design: only owners grant the owner role.                                            |
| No controls on an owner's row                | By design.                                                                              |
| Export shows "Waiting to start." for a while | Open/refresh My exports (it processes waiting exports) or run `npm run exports:worker`. |

---

## H. Final completion checklist

- [ ] Accepted the admin invitation.
- [ ] Saved settings.
- [ ] Confirmed no Owner option when inviting.
- [ ] Invited and revoked an invitation.
- [ ] Changed a non-owner's role.
- [ ] Confirmed owner rows cannot be changed or removed.
- [ ] Hours audit address shows page not found (feature removed).
- [ ] Created and downloaded own CSV export; saw the organization export list.
- [ ] Confirmed 404 on another organization and Access denied on learner pages.
