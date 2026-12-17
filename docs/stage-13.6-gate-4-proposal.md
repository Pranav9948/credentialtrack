# Stage 13.6 Gate 4 – Event replay: proposal

| Item      | Value                                                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status    | ✅ **Implemented and verified**; T1–T29 passed. Approved on 2026-12-15 with G1–G7 as recommended. Committed locally in `c05538f`, not pushed or deployed. Results: [Section 12](#12-implementation-results) |
| Date      | Proposal 2026-12-15; results added 2026-12-16                                                                                                                                                               |
| Based on  | Commit `79adc33`, the uncommitted work of Gates 2 and 3, migrations 0000–0057, [13.6 plan](stage-13.6-implementation-plan.md)                                                                               |
| Migration | **None needed** (Section 9)                                                                                                                                                                                 |
| Method    | Reading the code, SQL and tests. **No test was run and no database was used** for this proposal. "Tested" means: a test exists in the repository                                                            |

**How to read this document.** Sections 1–11 are the approved proposal, unchanged. They describe the state **before**
the work: "proposed", "does not exist" and "nothing is implemented" are meant at that time. Section 12 has the results.

**Markers:** ✅ exists today, verified in the code · 🆕 proposed, does not exist yet · ⚠️ gap or risk

## 1. Summary

An Owner or Admin opens a failed event, presses **Replay event** and confirms. The event goes back in
the queue, and the existing processor handles it like a new one.

- ✅ PostgreSQL already has all the replay rules, the locks and the audit entry. It can be reused unmodified.
- 🆕 Missing are one service function, one Server Action, one button with a dialog, and tests.
- ⚠️ The review found two small timing gaps around the database function. Both can be closed in
  TypeScript, **inside the same transaction**, without a migration (Sections 4.4 and 4.5).

### 1.1 Corrections to the older plan

The [13.6 plan](stage-13.6-implementation-plan.md), Sections 4 and 5, has a first sketch. Compared with the
actual code, this proposal changes the following:

| #   | The plan or design says                                                     | What the code shows                                                                                                | 🆕 Proposal                                               |
| --- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| 1   | Read the replay number **before** the replay and compare it                 | The event is not locked yet at that moment. It can be replayed and fail again in between, and the check would pass | Compare **after** the replay, while the event is locked   |
| 2   | Use the integrations `ActionForm` for the confirmation                      | It uses the browser's plain `window.confirm` box. A shared, accessible `ConfirmDialog` already exists              | Use `ConfirmDialog`                                       |
| 3   | Put `replayEvent` in `events.ts`                                            | That file promises that nothing in it changes data or locks a row                                                  | A separate file, so the promise stays true                |
| 4   | Messages say "Reload the page"                                              | `run()` already refreshes the page after a known error                                                             | Say that the page shows the current status                |
| 5   | "The details were deleted after 30 days"                                    | The clean-up is not scheduled yet (13.8), so the age alone decides nothing                                         | "The details of this event were deleted" without a number |
| 6   | The message table has 8 code words                                          | Five more refusals are possible (Section 5.3)                                                                      | Complete table                                            |
| 7   | Design, API table: replay is "naturally idempotent (pending stays pending)" | The SQL **refuses** a waiting event with `event_not_replayable`                                                    | No effect on Gate 4. Correct the design text before 13.7  |

## 2. Current findings (verified)

### 2.1 The database functions

| Object                                                    | Current version                                                  | What it does                                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `app.integration_admin_replay`                            | [0049](../drizzle/0049_inbound_events.sql)                       | The web entry. Calls the admin check, then the core with the signed-in user and the source `web`         |
| `app.integration_admin_check`                             | [0048](../drizzle/0048_integrations.sql)                         | Refuses unless the organization is the current one and the user is an active Owner or Admin in it        |
| `app.has_org_role`                                        | [0006](../drizzle/0006_suspension_and_admin_least_privilege.sql) | Active membership, right role, active organization                                                       |
| `app.integration_replay_core`                             | [0055](../drizzle/0055_event_replay_safety.sql)                  | All replay rules, locks, the status change and the audit entry. **No login role may call it directly**   |
| `app.integration_guard`                                   | [0048](../drizzle/0048_integrations.sql)                         | Locks the integration (`FOR SHARE`); checks integration, organization, permission (scope), acting member |
| `app.processor_claim_events`                              | [0056](../drizzle/0056_event_archive_recovery.sql)               | Claims due events; ends expired claims and waiting events of archived integrations                       |
| `app.processor_process_event`, `app.processor_fail_event` | [0054](../drizzle/0054_event_processor_lease.sql)                | Finish or fail a claimed event; need the right claim token and a claim that has not expired              |
| `app.processor_retention_cleanup`                         | [0055](../drizzle/0055_event_replay_safety.sql)                  | Deletes payloads 30 days, and events 180 days, after the final status                                    |

Only the web role (`credentialtrack_app`) may call `integration_admin_replay`. The web role can **read**
events but cannot change them directly.

### 2.2 What the replay core does, in order

1. Finds the event by organization **and** event ID. Nothing found: `event_not_found`.
2. Decides which integration permission the event type needs (`ping`: none; `enrollment.requested`: `enrollments.write`).
3. **Lock 1: the integration.** Checks that it and the organization are active, that the permission and event type
   are still allowed, and that the acting member is still valid.
4. **Lock 2: the event.** Checks status, payload and the limit of 100 replays on the newest saved version.
5. Sets the status to `pending`, attempts to 0, the replay number +1, "next attempt" to now, and clears
   the last error, result and completion time.
6. Writes one audit entry, `integration.event_replayed`, with the user, source and replay number.

Every refusal is an error, so the whole transaction is undone. The attempt history is never deleted.

### 2.3 Status changes

```text
pending ──> processing ──> succeeded                  (final, never replayed)
   ^            ├────────> failed          ──┐
   │            ├────────> retrying ──> processing …
   │            └────────> dead_lettered   ──┤
   └──────────────── replay ─────────────────┘
pending / retrying ── integration archived ──> failed
```

A replay starts where the processor has finished, and the processor only claims `pending` and `retrying` events.
The two never compete for an event in the same status.

### 2.4 The web application

| Part                                                                                                        | State | Notes                                                                                      |
| ----------------------------------------------------------------------------------------------------------- | :---: | ------------------------------------------------------------------------------------------ |
| [events.ts](../src/server/integrations/events.ts) (Gate 2)                                                  |  ✅   | `getEvent` already returns status, replay number, integration status and data-deleted time |
| [Event detail page](../src/app/org/%5Bslug%5D/settings/integrations/events/%5BeventId%5D/page.tsx) (Gate 3) |  ✅   | Read-only. Replays already appear under "Attempt history" and "Audit"                      |
| [actions.ts](../src/app/org/%5Bslug%5D/settings/integrations/actions.ts): `run()`                           |  ✅   | Permission check, safe error text, page refresh. Reusable unmodified                       |
| [ConfirmDialog](../src/components/confirm-dialog.tsx)                                                       |  ✅   | Focus handling, Escape, disabled while sending. Used by members, courses and others        |
| [rate-limit.ts](../src/server/rate-limit.ts)                                                                |  ✅   | In memory, per server process                                                              |
| Any call to a replay function in `src/`                                                                     |  ❌   | None                                                                                       |
| Replay code words in [errors.ts](../src/server/errors.ts)                                                   |  ❌   | A user would see a general text such as "That change is not allowed."                      |

### 2.5 What tests already cover

[event-replay.test.ts](../tests/db/event-replay.test.ts) covers the **SQL functions** on real PostgreSQL: Owner and Admin, refused
roles, other organizations, all configuration refusals, archive and replay in both orders, two and eight replays at
once, rollback, the retention clean-up, and processing after a replay.
[event-archive-recovery.test.ts](../tests/db/event-archive-recovery.test.ts) covers crashes and archives.

Not covered, because the code does not exist: the service, the action, the messages and the button.

## 3. Eligibility matrix

✅ All rules in this table exist in PostgreSQL today. The column "Page" is 🆕.

| Event or situation                              | Replay? | Reason                                                                                            | 🆕 Page                         |
| ----------------------------------------------- | :-----: | ------------------------------------------------------------------------------------------------- | ------------------------------- |
| `failed`                                        | **Yes** | Permanent error. Useful after the cause was fixed, for example the learner was added              | Button                          |
| `dead_lettered` ("Gave up")                     | **Yes** | All automatic attempts were used. A replay gives a new series of attempts                         | Button                          |
| `succeeded`                                     |   No    | The work is done. `event_not_replayable`                                                          | No button; short text           |
| `pending`                                       |   No    | Already in the queue. `event_not_replayable`                                                      | No button; short text           |
| `retrying`                                      |   No    | The processor tries again by itself. `event_not_replayable`                                       | No button; short text           |
| `processing`                                    |   No    | A worker has it now. If that worker crashed, the next processor run recovers the event            | No button; short text           |
| Failed, integration **archived**                |   No    | An archive is final. `integration_inactive`. It stays like this for ever                          | No button; reason               |
| Failed, integration **disabled**                | Not now | `integration_inactive`. Possible again after the integration is enabled                           | No button; reason               |
| Failed, **payload deleted**                     |   No    | There is nothing left to process. `event_payload_purged`                                          | No button; reason               |
| Failed, older than 30 days, payload still there | **Yes** | The rule looks at the payload, not the age. Happens because the clean-up is not scheduled yet     | Button                          |
| Event deleted (after 180 days)                  |   No    | `event_not_found`                                                                                 | "Page not found"                |
| **Organization suspended**                      |   No    | The page, the action and the database each refuse. Waiting events stay waiting until reactivation | Page is not reachable           |
| Integration no longer has the permission        | Not now | `scope_not_allowed`. Possible after the permission is added again                                 | Button; the refusal explains it |
| Event type no longer accepted                   | Not now | `event_type_not_allowed`                                                                          | Button; the refusal explains it |
| Acting member no longer valid                   | Not now | `acting_member_invalid`. Rare: a database trigger normally prevents it                            | Button; the refusal explains it |
| Replayed 100 times                              |   No    | `event_replay_limit`                                                                              | No button; reason               |
| Event of another organization, or invented ID   |   No    | `event_not_found`. Both look the same, so nothing is revealed                                     | "Page not found"                |

**Replay is safe for work that was already done.** If the learner is enrolled already, the processor answers
`already_enrolled` and creates nothing (✅ tested).

**A replay can fail again.** If the cause still exists, the event ends as failed or dead-lettered once more.
The dialog says so.

## 4. Security, authorization and concurrency

### 4.1 Who may replay

Active **Owners and Admins** of the event's organization, through the existing permission `integrations:manage`. No new
permission is proposed.

| Step | Where                             | Check                                                                                                    |        State         |
| ---- | --------------------------------- | -------------------------------------------------------------------------------------------------------- | :------------------: |
| 1    | Page                              | `requireOrgPermission`: only Owners and Admins see the page                                              |          ✅          |
| 2    | Server Action, on **every** click | `run()` → `checkOrgPermission`: session, organization, membership and role, read again from the database | ✅ used by 🆕 action |
| 3    | Transaction, before the change    | `integration_admin_check`                                                                                |          ✅          |
| 4    | Transaction, after the change     | `has_org_role` once more, before the commit (Section 4.5)                                                |          🆕          |

### 4.2 What the browser sends

| Value          | Trusted? | How it is used                                                                                                    |
| -------------- | :------: | ----------------------------------------------------------------------------------------------------------------- |
| Address (slug) |    No    | Only to look up the organization. Membership is then checked for the signed-in user                               |
| Event ID       |    No    | Must be a UUID. Always searched together with the organization of step 2                                          |
| Replay number  |    No    | Must be a whole number from 0 to 100. Only protects against an old page; a false value gives no additional rights |

The organization ID, user ID and role come **only** from the session and the database. They are never read from the
form. Any such field sent by a manipulated browser is ignored.

### 4.3 Other organizations and refused attempts

- The service passes the organization ID that the server found. The database compares it with the transaction's current
  organization, searches the event by both IDs, and compares the integration's organization again.
- A refused attempt changes nothing and writes no audit entry. The user gets a short text. An event of another
  organization gives exactly the same answer as an invented ID.
- ✅ The existing pattern does not log refusals. No change is proposed (decision G6).

### 4.4 Gap 1: an old page ⚠️

Example: the page shows "replayed 0×". Meanwhile another admin replays the event and it fails again. The first
admin clicks. The status is `failed`, so the database allows a replay that this admin did not knowingly ask for.

It creates no double enrollment, but it is an unwanted extra replay. The plan's check **before** the replay leaves a short gap,
because the event is not locked yet.

🆕 **Solution:** call the replay first, then read the replay number in the same transaction. The event is locked by us at this
point, so the number is exact. It must be "shown number + 1". If not, throw an error: PostgreSQL undoes the replay **and** its
audit entry. Nobody else ever sees them.

### 4.5 Gap 2: access that ends while the replay waits ⚠️

`integration_admin_check` runs first. Afterwards the function may wait for a lock, for example while another admin changes the
integration. The wait ends after at most 10 seconds (the web application's statement timeout). If the user is removed
during this wait, the replay would still go through.

🆕 **Solution:** the same query that reads the replay number also asks `has_org_role` again. It sees the newest saved
membership. If access has ended, everything is undone.

A gap of milliseconds remains between this last check and the commit. The result is then the same as a click just before the
removal. Closing it completely would need a lock on the membership and so a migration. This is not worth it.

### 4.6 Transaction, locks and other work

✅ **The core can be reused unmodified.** 🆕 The service uses one transaction:

```text
BEGIN (read committed)
  set the user and organization                     existing withDbContext
  app.integration_admin_replay(organization, event) locks integration, then event; changes; audits
  read: still Owner/Admin? replay number = shown + 1?
COMMIT, or ROLLBACK of everything
```

It must stay **read committed** (the default, but set explicitly). After waiting for a lock, this level sees the newest version. The
`repeatable read` level of Gate 2 would give an error instead.

| At the same moment             | Result                                                                                                                                     | State            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| Two replays                    | The second waits for the event, then sees `pending` and is refused. One change, one audit entry                                            | ✅ tested in SQL |
| First replay is rolled back    | The waiting second one succeeds                                                                                                            | ✅ tested in SQL |
| Replay and processor claim     | The claim skips locked events. After the commit, the next run takes the event                                                              | ✅ by design     |
| Late answer from an old worker | Refused: a finished event has no claim token, and a new claim gets a new one                                                               | ✅ tested in SQL |
| Archive first                  | The replay waits and is then refused                                                                                                       | ✅ tested in SQL |
| Replay first                   | The archive waits and then ends the event as failed                                                                                        | ✅ tested in SQL |
| Replay, archive and processor  | Same lock order (integration, then event) for replay and archive. No deadlock in the test. If one happened, PostgreSQL would undo one side | ✅ tested in SQL |
| Retention clean-up             | Either the replay wins and the payload stays, or the clean-up wins and the replay is refused                                               | ✅ tested in SQL |
| Old page                       | Refused and undone                                                                                                                         | 🆕 Section 4.4   |

**Idempotency.** The same click sent twice has one effect: the second is refused because of the status or the replay number.

**Failure.** All changes are in one PostgreSQL transaction, with no call to AWS or any other service. Nothing can be half done.

**One uncertain case ⚠️.** If the connection is lost exactly during the commit, the server cannot know whether the replay was saved.
🆕 The message must say this instead of "nothing was changed". A second click is safe because of the replay number.

**Audit.** ✅ Written by the core in the same transaction. No additional audit code is needed.

## 5. Backend plan (🆕)

### 5.1 Service

New file `src/server/integrations/event-replay.ts`, server only:

```ts
replayEvent(caller, { eventId, shownReplayNo }): Promise<void>
```

1. Check the input: UUID, and a whole number from 0 to 100. Otherwise refuse without a database call.
2. Rate limit: 30 replays per user in 10 minutes, per server process. Refused attempts count too.
3. Open the transaction of Section 4.6 with the existing `withDbContext`.
4. Turn every failure into a safe text (Section 5.3).

It calls **only** `app.integration_admin_replay` to make a change. It never selects the payload, claim token, result or error code, and
returns nothing except success.

### 5.2 Server Action

`replayEventAction(slug, eventId, shownReplayNo, previousState, formData)` in `actions.ts`, using `run()` unmodified. The page
binds the first three values, as the other actions do. They count as browser input and are checked again.

### 5.3 Messages

Code words are compared exactly and together with their SQLSTATE. Anything unknown gives the general text. **Raw database text is never shown.**

| SQLSTATE | Code word or cause                              | Text for the user                                                                            |
| -------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| –        | Success                                         | The event was put back in the queue.                                                         |
| –        | Invalid event ID                                | Event not found.                                                                             |
| –        | Invalid replay number                           | The request is invalid.                                                                      |
| –        | Rate limit                                      | Too many replays in a short time. Please wait a few minutes.                                 |
| –        | Replay number differs (Section 4.4)             | This event was replayed after you opened the page. Check its current status first.           |
| –        | Access ended (Section 4.5)                      | Only owners and admins can replay events.                                                    |
| `P0002`  | `event_not_found`                               | Event not found.                                                                             |
| `23514`  | `event_not_replayable`                          | This event is already waiting or finished. The page shows its current status.                |
| `23514`  | `event_payload_purged`                          | The details of this event were deleted, so it cannot be replayed.                            |
| `23514`  | `event_replay_limit`                            | This event was already replayed 100 times and cannot be replayed again.                      |
| `42501`  | `integration_inactive`, `integration_not_found` | The integration is disabled or archived. Only events of active integrations can be replayed. |
| `42501`  | `organization_inactive`                         | This organization is suspended.                                                              |
| `42501`  | `scope_not_allowed`                             | The integration no longer has the permission for this event.                                 |
| `42501`  | `event_type_not_allowed`                        | The integration no longer accepts this type of event.                                        |
| `42501`  | `acting_member_invalid`                         | The member this integration acts for no longer has access. Choose another member first.      |
| `42501`  | Any other, including the admin check            | Only owners and admins can replay events.                                                    |
| `57014`  | Waited too long for a lock                      | The event is being changed right now. Nothing was replayed. Please try again.                |
| `40P01`  | Deadlock                                        | The data was changed at the same time by someone else. Please try again. (existing text)     |
| –        | Connection lost                                 | We could not confirm whether the event was replayed. Check its status before you try again.  |
| Other    | `unknown_event_type`, `replay_mismatch`, …      | Something went wrong. Please try again. (existing text)                                      |

## 6. UI plan (🆕)

**Where.** A "Replay" card on the **event detail page**, below "Summary". Not in the list: the user should read the reason first. No bulk replay.

**What the card shows**

| Situation                       | Content                                                                       |
| ------------------------------- | ----------------------------------------------------------------------------- |
| Replay is possible              | Short explanation and the button **Replay event**                             |
| Failed, but not possible        | The reason, **no** button. A disabled button alone would not explain anything |
| Waiting, processing or retrying | "This event is already being handled."                                        |
| Succeeded                       | "This event is finished and cannot be replayed."                              |

The page knows the status, payload deletion, limit and integration status from Gate 2. These decide the button through a small pure
function in `event-format.ts`. Permission, event type and acting member are checked only on the click. This way the rules are not
copied into TypeScript. **The button is only a help; PostgreSQL decides.**

**Dialog.** The existing `ConfirmDialog`:

> **Replay this event?**
> The event goes back in the queue and is tried again. If the cause was not fixed, it will fail again. A learner who is
> already enrolled is not enrolled twice. The replay is recorded with your name.
> Cancel · Replay event

**Loading and repeated clicks.** While sending, both buttons are disabled and the text is "Replaying…". A second submit is also blocked
before React shows the pending state, as in the member forms. The server protects itself anyway.

**After the click**

- The dialog closes and a message appears under the button, announced to screen readers.
- `run()` refreshes the page: the status becomes "Waiting" and the audit entry appears.
- ⚠️ After success the button disappears. The **card itself must stay**, otherwise the success message would disappear with it.
- ⚠️ If the event fails again later, the old success message must not stay next to "Failed". It is shown only while no
  replay is possible.
- The message never says "done". The processor does the work later. There is no automatic refresh.

**List page.** Opened through a link, it should load the new status. ⚠️ With the browser's Back button, Next.js may show
the kept old page. This is **not verified** and is part of the browser test (T27).

## 7. Testing plan

"New" tests do not exist yet. Database tests use real PostgreSQL with saved data and several connections. Waiting is
proven with `pg_blocking_pids`, as in the existing tests.

### 7.1 Service on real PostgreSQL – new file `tests/db/event-replay-service.test.ts`

| #   | Test                                                                                                                    | Expected                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| T1  | Owner and Admin replay a failed event                                                                                   | Waiting, replay number +1, history kept                                                       |
| T2  | The same for a dead-lettered event                                                                                      | As T1                                                                                         |
| T3  | Coordinator, Assessor, Learner, stranger                                                                                | Refused; event and audit unchanged                                                            |
| T4  | Membership suspended, removed or changed to another role after the page check                                           | Refused                                                                                       |
| T5  | **Access ends while the replay waits** for the integration lock                                                         | Refused and undone (Section 4.5)                                                              |
| T6  | Organization suspended                                                                                                  | Refused                                                                                       |
| T7  | Event of another organization; a user who manages two organizations                                                     | "Event not found"; same answer as for an invented ID                                          |
| T8  | Succeeded, pending, processing, retrying                                                                                | Refused with the right text                                                                   |
| T9  | Integration archived; disabled; enabled again                                                                           | Refused; refused; allowed                                                                     |
| T10 | Payload deleted; older than 30 days with payload                                                                        | Refused; allowed                                                                              |
| T11 | 99 and 100 replays                                                                                                      | Allowed; refused                                                                              |
| T12 | Permission, event type or acting member no longer valid                                                                 | The right text each time                                                                      |
| T13 | Two service calls at once; eight at once                                                                                | Exactly one success and one audit entry                                                       |
| T14 | **Old page:** replayed and failed again, then a click with the old number. Also when the change happens during the wait | Refused; replay number and audit exactly as before                                            |
| T15 | Archive and replay in both orders through the service                                                                   | As Section 4.6                                                                                |
| T16 | Processor running during and after the replay                                                                           | Event handled once, one enrollment; an already enrolled learner gives `already_enrolled`      |
| T17 | Lock held longer than the timeout                                                                                       | "Being changed right now"; nothing changed                                                    |
| T18 | Error after the database function, before the commit                                                                    | Status, number and audit unchanged                                                            |
| T19 | Audit entry                                                                                                             | Exactly one, with the right user, organization, source `web` and number; none after a refusal |

### 7.2 Without a database

| #   | File                                                                             | Test                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| T20 | 🆕 `tests/integrations/event-replay.test.ts`                                     | Every row of Section 5.3; unknown errors with secret-looking text are never shown; invalid input makes no database call; rate limit; connection lost |
| T21 | [integration-actions.test.ts](../tests/integrations/integration-actions.test.ts) | Permission refused: service not called; signed out: sign-in; additional form fields (`organizationId`, `role`) are ignored                           |
| T22 | [event-format.test.ts](../tests/integrations/event-format.test.ts)               | Button or reason for every status and situation of Section 3                                                                                         |
| T23 | [guard-coverage.test.ts](../tests/authz/guard-coverage.test.ts) (no change)      | Automatically checks that the new action starts with the permission check                                                                            |

**Redaction** is tested in T19, T20 and in the browser: payload, claim token, code words and raw database text must not be in the
answer, the log or the page.

### 7.3 Browser – isolated database `credentialtrack_stage136_browser`, synthetic data

| #   | Test                                                                                             |
| --- | ------------------------------------------------------------------------------------------------ |
| T24 | Owner and Admin: button, dialog, Cancel, Escape, confirm, loading, message, new status and audit |
| T25 | Coordinator and Learner: access denied. No button for the situations in Section 3                |
| T26 | Double click; two tabs; an old tab                                                               |
| T27 | List after a replay: through the link **and** with the Back button                               |
| T28 | Processor run after the replay, then reload: final status                                        |
| T29 | Keyboard only, phone width, dark mode; no secret in the page source                              |

Finally: the complete test suite, TypeScript, ESLint, Prettier and the migration check. Existing tests must pass without changing their
expectations.

## 8. Proposed file changes

| File                                                                            | Change                                        |
| ------------------------------------------------------------------------------- | --------------------------------------------- |
| 🆕 `src/server/integrations/event-replay.ts`                                    | Service, input checks, rate limit, messages   |
| `src/app/org/[slug]/settings/integrations/actions.ts`                           | `replayEventAction`                           |
| 🆕 `src/app/org/[slug]/settings/integrations/events/[eventId]/replay-event.tsx` | Button, dialog, message (runs in the browser) |
| `src/app/org/[slug]/settings/integrations/events/[eventId]/page.tsx`            | Shows the Replay card                         |
| `src/app/org/[slug]/settings/integrations/events/event-format.ts`               | Button or reason                              |
| 🆕 `tests/db/event-replay-service.test.ts`                                      | T1–T19                                        |
| 🆕 `tests/integrations/event-replay.test.ts`                                    | T20                                           |
| `tests/integrations/integration-actions.test.ts`, `event-format.test.ts`        | T21, T22                                      |
| Documentation                                                                   | Results, after the work is reviewed           |

**Not changed:** `events.ts`, `errors.ts`, permissions, all SQL, the processor, AWS and hosting files, `package.json`. No new package.

## 9. Migration requirements

**None.** The existing functions, grants and row-level security are sufficient. Both gaps are closed inside the transaction.

**Alternative, not recommended:** a migration 0058 that gives `integration_admin_replay` the expected replay number as a third parameter. This
would save one query. It would also need a new function signature, new grants and changes to the role tests, for the same result.

Replay needs migrations 0048–0056. The **development database has only 0000–0047**, so replay cannot work there until you
approve migrating it. That is a separate decision and not part of Gate 4.

## 10. Risks and open questions

### 10.1 Risks

| Risk                                                                                                           | Handling                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| No processor runs automatically before 13.8, so a replayed event stays "Waiting"                               | Known limit. The message says "in the queue", never "done"                                                                                 |
| A replay restarts the 30 and 180 days of retention                                                             | Existing rule: the time counts from the new final status. At most 100 replays                                                              |
| The rate limit counts per server process                                                                       | Only limits bursts. The limit of 100 per event is in PostgreSQL                                                                            |
| Access ends in the milliseconds before the commit                                                              | Accepted (Section 4.5)                                                                                                                     |
| Back button shows an old list                                                                                  | T27. If it happens, report it and propose a fix. An old page cannot cause a wrong replay                                                   |
| T28 needs the processor on the isolated database. Database logins are shared by all databases in the container | First check what exists. Do not create or change a login without asking. Alternative: a temporary test script, like the existing tests use |
| Real password sign-in was not tested in Gate 3                                                                 | Still open; not solved by Gate 4                                                                                                           |

### 10.2 Decisions for you

| #      | Question                                                                      | Recommendation                                                                             |
| ------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **G1** | Check replay number and access **after** the replay, in the same transaction? | **Yes.** Closes both gaps without a migration                                              |
| **G2** | Service in its own file instead of `events.ts`?                               | **Yes.** `events.ts` stays read-only                                                       |
| **G3** | In-page `ConfirmDialog` instead of the browser's confirm box?                 | **Yes.** Same look as the member pages, and more accessible                                |
| **G4** | Limit of 30 replays per user in 10 minutes?                                   | **Yes**, as in the older plan                                                              |
| **G5** | Show reasons only for what the page already knows; the rest on the click?     | **Yes.** Does not copy the database rules                                                  |
| **G6** | Keep refused attempts out of the audit log?                                   | **Yes**, as everywhere else in the application. Security logging would be a separate topic |
| **G7** | Browser test only on the isolated database?                                   | **Yes.** Development and production stay unchanged                                         |

## 11. Recommended implementation sequence

Only after your approval:

1. Service with T20, then the database tests T1–T19. **Stop and report** if an existing SQL function behaves differently from this document.
2. Server Action with T21 and T23.
3. Card, dialog and T22.
4. Browser tests T24–T29 on the isolated database.
5. Complete test suite and the other checks.
6. Report and stop. Documentation, commit and Gate 5 each wait for their own approval.

**Gate 4 is complete when** every test above has really been run and passes, a failed event was replayed from the page and then
finished by the processor, and no SQL, hosting file or other database was changed.

**Not part of Gate 4:** clean-up command and final checks (Gate 5), replay through the external API (13.7), schedules and AWS (13.8),
bulk replay, changing a payload, and automatic refresh.

## 12. Implementation results

Implemented and verified on 2026-12-15. Gate 5 and the later steps are **not started**.

### 12.1 What was built

| File                                                                                     | Content                                     |
| ---------------------------------------------------------------------------------------- | ------------------------------------------- |
| `src/server/integrations/event-replay.ts` (new)                                          | Service, input checks, rate limit, messages |
| `events/[eventId]/replay-event.tsx` (new)                                                | Button, `ConfirmDialog`, message            |
| `integrations/actions.ts`                                                                | `replayEventAction`                         |
| `events/[eventId]/page.tsx`, `events/event-format.ts`                                    | Replay card; button or reason               |
| `tests/db/event-replay-service.test.ts`, `tests/integrations/event-replay.test.ts` (new) | T1–T20                                      |
| `integration-actions.test.ts`, `event-format.test.ts`                                    | T21, T22                                    |

No SQL, migration, role, grant, package or hosting file was changed. The SQL functions behaved as Sections 2 to 4 describe.

### 12.2 Test results

| Tests                                           | Result                            |
| ----------------------------------------------- | --------------------------------- |
| T1–T19, service on real PostgreSQL              | **29 tests passed**               |
| T20, messages, input and rate limit             | **46 tests passed**               |
| T21–T23, action, button rules, permission guard | Passed                            |
| T24–T29, browser                                | **74 checks passed**              |
| Full suite, one worker                          | **169 files, 3,211 tests passed** |
| TypeScript, Prettier, migration check           | Passed                            |
| ESLint                                          | 0 errors, 2 existing warnings     |

**Full suite.** The first two runs, with more workers, did not pass. Test processes crashed in different files each time,
and Windows sometimes could not start a new process, with about 1 GB of memory left. The files of the first run passed when run
alone. The complete run with one worker then passed.

### 12.3 Transaction, access and concurrency

| Topic                        | What was proven                                                                                                                                                                                                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **One transaction**          | The service opens one READ COMMITTED transaction. Before the commit, other connections still see the old event and no audit entry                                                                                                                                                                                      |
| **Fresh access check** (4.5) | The role is read again by a new statement after the database function, so it sees the newest saved membership. Tested with a member who was disabled, changed to another role or removed **while the replay waited**: refused and undone. A control test showed that the database function alone would have allowed it |
| **Old page** (4.4)           | The replay number must be exactly "shown number + 1". Tested for an event that was replayed and failed again, also when this happened during the wait: refused, and no audit entry stays                                                                                                                               |
| **Both checks are needed**   | When either check was removed for a trial, its tests failed. The file was then restored                                                                                                                                                                                                                                |
| **Simultaneous replays**     | With 2 and with 8 at once, all really waiting, exactly one succeeded and wrote one audit entry                                                                                                                                                                                                                         |
| **Archive and processor**    | Archive and replay in both orders, and a processor run during an open replay, end as described in 4.6                                                                                                                                                                                                                  |
| **Lock timeout**             | A lock held longer than 10 seconds: refused, nothing changed                                                                                                                                                                                                                                                           |
| **Rollback**                 | An error after the database function undoes the event change and the audit entry                                                                                                                                                                                                                                       |
| **Unclear commit**           | The connection was really ended just before and just after the commit. The first replay was not saved, the second was. The user gets the same message both times: the result could not be confirmed. Trying again is safe                                                                                              |

**How an unclear commit is recognised.** After a failed commit, the database library sends a rollback on the broken connection,
and that error hides the first one. The service therefore remembers that it has reached the commit. Any failure after
that point counts as "not confirmed".

### 12.4 Browser and processor

The checks ran against a production build, with the isolated database and synthetic events.

- **From the page to the result (T28):** the Owner replayed a failed event, the processor finished it, and the learner was
  enrolled **exactly once**. A second event for the same learner gave "already enrolled".
- **How the processor ran:** its database role cannot log in, so the normal local command cannot connect. The real processor
  code ran over a local connection that switched to this role for its own session only, as the database tests do. No
  login, password or setting was changed.
- **List after a replay (T27):** the new status appears through the link and with the Back button. The risk in 10.1 did not occur.
- **Escape and focus:** an early run reported four failures. The test had clicked by script. With real mouse input, Escape does
  not interrupt a running replay and the focus goes to the right place. The application code did not need a change.

### 12.5 Databases

| Database              | State                                                                                                                                              |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Development           | 48 migrations. Compared before and after: nothing changed. The read-only comparison and one run of the permission check `db:check` connected to it |
| Isolated browser copy | 58 migrations. New synthetic events; the test learner is now enrolled in two cohorts. Kept                                                         |
| Test                  | 58 migrations. No test data left                                                                                                                   |
| Production            | Not accessed                                                                                                                                       |

### 12.6 Outstanding limitations

1. **Real password sign-in was not tested.** The browser checks used locally created sessions.
2. **Development still has 48 migrations.** Replay needs 0048–0056 and the event pages 0048–0057. Applying them needs a separate approval.
3. **No processor runs automatically yet** (13.8). A replayed event stays "Waiting" until the processor is started.
4. **The rate limit counts per server process.** The limit of 100 replays per event holds everywhere.
5. **A gap of milliseconds** remains between the last access check and the commit, as accepted in Section 4.5.
6. **The preview build skipped its own type check** to save memory. The separate TypeScript check passed.
7. The design document still calls the API replay "naturally idempotent". Correct this before 13.7 (Section 1.1, number 7).
