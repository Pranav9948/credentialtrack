# Stage 13.6 – Event status and replay UI: implementation plan and status

| Item           | Value                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status         | ✅ **Implemented and verified:** Gates 0, 1, 1.5, 2, 3, 4 and 5. Summary: [implementation report](stage-13.6-implementation-report.md)                         |
| Date           | Plan 2026-12-15; status updated 2026-12-17                                                                                                                     |
| Commits        | `8c9e932` (0055, 0056), `56bb847` (Gate 0 fix, test lock), `79adc33` (tests). Local only, not pushed or deployed. Gates 2 to 4: `c05538f`, Gate 5: `ba2fd41`   |
| Based on       | Plan: commit `80437b6` plus the Stage 13.2–13.5 work, which was not yet committed then; design revision 3.6                                                    |
| Next migration | `0058` (Gates 4 and 5 needed none)                                                                                                                             |
| Databases      | **Test:** 58 migrations (0000–0057). **Isolated browser-test copy:** 58. **Development:** 48 (0000–0047), unchanged. **Production:** not migrated by this work |
| How checked    | The plan was written by reading the code. The gaps marked "by reading" were later proven on real PostgreSQL in Gate 1                                          |

**What exists today.** Owners and Admins have an event list and a detail page, and can replay a failed event
from the detail page. Nothing is deployed, and the development database does not have the needed tables, so the
pages and the replay work only on a database with migrations 0048–0057. The results are in
[Section 13](#13-results-of-the-completed-gates), the open items in
[Section 13.7](#137-outstanding-items), [Section 13.8](#138-gate-4--event-replay) and
[Section 13.9](#139-gate-5--clean-up-command-and-final-checks).

**Markers:** ✅ exists and was verified in the code · 🆕 proposed · ⚠️ gap or risk

## 0. The bug that blocked enrollment events (fixed in Gate 0)

✅ **Fixed.** Before Gate 0, a real `enrollment.requested` webhook could never succeed. Two parts of the
code disagreed about the shape of the stored payload (the rest of this section is the original finding):

| Part                                  | What it does                                                       | Where                                                                  |
| ------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Webhook intake (13.3) **stores**      | the whole envelope: `{"type": "...", "data": {"cohortId": "..."}}` | `webhooks/registry.ts` (`payload: parsed.data`)                        |
| Event processor (13.2/13.5) **reads** | `cohortId` and `learnerId` at the top level                        | 0054, `processor_run_enrollment` (`payload ->> 'cohortId'`), also 0049 |

The processor finds no `cohortId`, so the event becomes `failed` with `invalid_payload`. A replay
fails in the same way. `ping` is not affected.

**Why the tests did not catch it.** The intake tests expect the full envelope
(`tests/db/webhook-ingest.test.ts`). The processor tests insert the flat shape directly
(`tests/db/event-processor.test.ts`). No test sends a webhook and then processes it.

**A second, smaller mismatch.** Intake accepts IDs in capital letters; the processor accepts only
lower-case IDs. Such an event is accepted with 202 and then fails.

**The fix (Gate 0, done):** store only the `data` part, with IDs in lower case. The column comment in
`schema.ts` ("the validated event data, ids only") already describes this. It needs no migration.
Nothing is deployed, so there are no production events to repair.

## 1. Existing architecture (verified)

### 1.1 What can be reused

| Capability                     | Status | Details                                                                                                                                          |
| ------------------------------ | :----: | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Event and attempt tables       |   ✅   | `inbound_events`, `inbound_event_attempts` (0049), both in `schema.ts`                                                                           |
| Read access for the web app    |   ✅   | `SELECT` is granted to the app role. Row-level security (RLS) allows only the current organization and only active Owners and Admins             |
| No write access                |   ✅   | The app role has no `INSERT`, `UPDATE` or `DELETE` on these tables                                                                               |
| Web replay function            |   ✅   | `app.integration_admin_replay(org, event)`: checks Owner/Admin and the current organization, then calls `integration_replay_core`                |
| API replay function            |   ✅   | `app.api_replay_event` uses the same core. It belongs to 13.7                                                                                    |
| Processor and idempotency      |   ✅   | `processor_process_event`; unique open enrollment per learner and cohort; a succeeded event cannot be replayed                                   |
| Audit entries                  |   ✅   | `integration.event_replayed` (with actor and replay number) and `integration.event_dead_lettered`. An index on the target exists                 |
| Permission                     |   ✅   | `integrations:manage` = Owner and Admin                                                                                                          |
| Server Action pattern          |   ✅   | `run()` and `authorize()` in `integrations/actions.ts`                                                                                           |
| Filters, tables and paging     |   ✅   | `ReportTable`, `FilterForm`, `SelectFilter`, `ActiveFilters`, `InvalidFilters`, `Pagination`, `EmptyReport`; `parseRegisterQuery` as the example |
| Forms, badges, loading, errors |   ✅   | `ActionForm`, `Badge`, `SectionCard`, `OrgPageSkeleton`, `orNotFound`, `error.tsx`                                                               |

### 1.2 The replay rules in the database

The last two rows were gaps when the plan was written; 0055 closed them.

| Rule                                         | Today | Notes                                                                       |
| -------------------------------------------- | :---: | --------------------------------------------------------------------------- |
| Only Owner/Admin of the current organization |  ✅   | `integration_admin_check`; a suspended organization is refused too          |
| Only `failed` or `dead_lettered` events      |  ✅   | `event_not_replayable`                                                      |
| Payload still stored                         |  ✅   | `event_payload_purged` (payloads are deleted 30 days after the final state) |
| At most 100 replays                          |  ✅   | `event_replay_limit`                                                        |
| Audited in the same transaction              |  ✅   | One entry per replay                                                        |
| Two replays at the same time                 |  ✅   | The event row is locked: the second one sees `pending` and is refused       |
| Integration is active                        |  ✅   | Since 0055 checked under a lock on the integration (gap G2)                 |
| Acting member, scope and event type allowed  |  ✅   | Since 0055 checked at replay time, not only by the processor (gap G3)       |

### 1.3 Gaps

| #      | Gap                                                                                                                                                                                                                                                                                                                         | Needs                 | State                                                |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---------------------------------------------------- |
| **G1** | Intake and processor disagree about the payload (section 0)                                                                                                                                                                                                                                                                 | TypeScript fix        | ✅ Gate 0                                            |
| **G2** | **Replay and archive at the same moment.** Replay reads "active" while an archive is not finished yet. Both succeed, and the event stays `pending` under an archived integration. It is never processed, cannot be replayed, and its payload is never deleted, because clean-up only looks at finished events. (By reading) | Migration 0055        | ✅ Gate 1 (0055)                                     |
| **G3** | An invalid acting member is only noticed by the processor. A replay then retries for hours and dead-letters again                                                                                                                                                                                                           | Migration 0055        | ✅ Gate 1 (0055)                                     |
| **G4** | Replay refusals are code words such as `event_not_replayable`. `errors.ts` does not know them, so a user would only see "That change is not allowed."                                                                                                                                                                       | Service code          | ✅ Gate 4                                            |
| **G5** | There is no service, page or action for events                                                                                                                                                                                                                                                                              | New code              | ✅ service (Gate 2), pages (Gate 3), action (Gate 4) |
| **G6** | The design promises an index on `(organization_id, received_at)`. The real index has `integration_id` in the middle, so it does not help a list of all integrations sorted by date                                                                                                                                          | Migration 0055        | ✅ Gate 1 (0055)                                     |
| **G7** | `processor_retention_cleanup` exists, but no program calls it. The design puts this in 13.6                                                                                                                                                                                                                                 | Decision D4           | ✅ Gate 5 (local command)                            |
| **G8** | **Clean-up and replay at the same moment.** The clean-up chooses rows first and does not check their status again after waiting for a lock. It could delete the payload of an event that was just replayed. (By reading)                                                                                                    | Migration 0055, if D4 | ✅ Gate 1 (0055)                                     |
| **G9** | Found during Gate 1: an event stays `retrying` for ever when its worker crashed and its integration was then archived                                                                                                                                                                                                       | Migration 0056        | ✅ Gate 1.5 (0056)                                   |

## 2. Proposed UI and user workflow

| Page            | Address                                         | Content                                           |
| --------------- | ----------------------------------------------- | ------------------------------------------------- |
| 🆕 Event list   | `/org/{slug}/settings/integrations/events`      | Filters, table, paging                            |
| 🆕 Event detail | `/org/{slug}/settings/integrations/events/{id}` | Status, attempts, history, replay                 |
| Existing pages  | Integrations list and integration detail        | 🆕 a link "View events" (filtered on detail page) |

The fixed address `events` wins over the existing `[integrationId]` page, and integration IDs are
UUIDs, so the two cannot be confused.

**Typical use:**

1. An Admin opens **Settings → Integrations → View events** and filters by status **Failed**.
2. They open an event and read the plain-language reason, for example "The cohort was not found."
3. They fix the cause, for example by reassigning the integration.
4. They press **Replay event** and confirm.
5. The status becomes **Waiting**. The processor handles the event on its next run.
6. They reload the page to see the result.

The page never says "done" after a replay. It says: "The event was put back in the queue."

## 3. Event list and detail design

✅ Built in Gate 3; the **Replay** part of Section 3.5 in Gate 4. Three details differ from the first
design: the integration name is shown under the event instead of in its own column, the reason is shown
under the status, and the cohort link is in "What was asked" instead of "Result".

### 3.1 List columns

| Column          | Source                                                                     |
| --------------- | -------------------------------------------------------------------------- |
| Event           | Event type and the first 8 characters of the ID; links to the detail       |
| Integration     | Integration name                                                           |
| Received        | `received_at` (UTC, like the other integration pages)                      |
| Status          | Badge with text, never colour alone                                        |
| Attempts        | "2 of 6", plus "replayed 1×" when it applies                               |
| Last processing | Finish time of the newest attempt, or its start time if still running      |
| Next retry      | `next_attempt_at`, **only** for Waiting and Retrying (old value otherwise) |
| Reason          | Plain-language text for `last_error_code`                                  |

### 3.2 Status labels

| Database        | Label      | Tone    | Meaning                                    |
| --------------- | ---------- | ------- | ------------------------------------------ |
| `pending`       | Waiting    | info    | In the queue                               |
| `processing`    | Processing | info    | Being handled now                          |
| `retrying`      | Retrying   | warning | Failed for now; tried again automatically  |
| `succeeded`     | Succeeded  | success | Finished                                   |
| `failed`        | Failed     | danger  | Permanent error; not retried automatically |
| `dead_lettered` | Gave up    | danger  | All automatic attempts were used           |

A Waiting or Retrying event of a disabled integration also shows: "Paused: the integration is
disabled."

### 3.3 Filters

| Parameter          | Values                                                     |
| ------------------ | ---------------------------------------------------------- |
| `status`           | All, one status, or **Needs attention** (Failed + Gave up) |
| `integration`      | One integration of this organization, archived ones too    |
| `type`             | `ping`, `enrollment.requested`                             |
| `from`, `to`       | Received date, UTC, both days included                     |
| `page`, `pageSize` | 25 (default), 50 or 100                                    |

Filters are a plain GET form, so every view has its own address. An invalid value is ignored and
reported, as in the certificate register.

### 3.4 Loading, empty and error states

- **Loading:** `OrgPageSkeleton`.
- **No events at all:** "No events yet. Events appear here when a connected system sends a webhook."
- **No match:** "No events match these filters.", with a link to clear them.
- **Error:** `error.tsx` with "Try again" and no technical details.
- **Unknown event or another organization's event:** the normal "not found" page.

### 3.5 Detail page

| Section         | Content                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Summary         | Full event ID, integration, type, delivery ID, status, received and completed times, attempts, replay count, next retry, reason                 |
| What was asked  | For enrollment events: the learner and the cohort (section 7.2)                                                                                 |
| Result          | "Enrollment created" or "The learner was already enrolled", with a link to the cohort. For ping: "Connection works"                             |
| Attempt history | Grouped: "Original", "Replay 1", … Each attempt shows start, finish, outcome and reason. The newest 60 are shown, with a note if there are more |
| Audit           | Replays (who and when) and dead letters. A former member is shown as "A former member"; an automatic entry as "System"                          |
| Replay          | The button, or the reason why replay is not possible                                                                                            |

## 4. Replay workflow

✅ **Built in Gate 4, with approved changes.** This section and Section 6.3 keep the first sketch. The final
design is in the [Gate 4 document](stage-13.6-gate-4-proposal.md), Sections 4 to 6. The main differences: the
replay number and the user's access are checked **after** the database function, in the same transaction; the
service has its own file; and the messages are more complete.

### 4.1 Steps

1. The Server Action `replayEventAction` calls `run()`, which checks `integrations:manage` again.
2. The service checks that the event ID is a UUID, and that the rate limit is not reached
   (30 replays per user in 10 minutes, per server process).
3. In **one transaction** it reads the event's current replay number. If it differs from the number
   the page showed, it stops: "This event was replayed after you opened the page."
4. It calls `app.integration_admin_replay`. PostgreSQL makes the final decision, changes the status
   to `pending` and writes the audit entry in the same transaction.
5. The page shows the new status. **No handler runs in the web app.** The existing processor claims
   the event later.

### 4.2 Repeated clicks and concurrent requests

| Situation                                      | What happens                                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Double click                                   | The button is disabled while the request runs; the database refuses a second one                         |
| Two admins at the same moment                  | The row lock lets one through. The other sees "already waiting or finished". One audit entry             |
| An old page, after the event failed again      | The replay number does not match: refused, with the advice to reload                                     |
| Replay while the integration is being archived | One waits for the other (0055): the replay is refused, or the archive also fails the replayed event      |
| Replay of work that was already done           | Not possible for a succeeded event. If the learner is already enrolled, the result is "already enrolled" |

### 4.3 Messages

| Database answer          | Message to the user                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------- |
| `event_not_replayable`   | This event is already waiting or finished. Reload the page to see its status.                |
| `event_payload_purged`   | The details of this event were deleted after 30 days, so it cannot be replayed.              |
| `event_replay_limit`     | This event was already replayed 100 times.                                                   |
| `integration_inactive`   | The integration is disabled or archived. Only events of active integrations can be replayed. |
| `acting_member_invalid`  | The member this integration acts for no longer has access. Change the acting member first.   |
| `scope_not_allowed`      | The integration no longer has the permission for this event.                                 |
| `event_type_not_allowed` | The integration no longer accepts this type of event.                                        |
| `event_not_found`        | Event not found.                                                                             |

The SQLSTATEs are `42501` for the integration, scope, event type and acting member, `23514` for the
status, payload and limit, and `P0002` for an unknown event. The service compares the database text with
this fixed list. Any other text becomes a general
message. Raw database text is never shown.

## 5. Authorization and tenant isolation

| Layer         | Check                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------- |
| Page          | `requireOrgPermission(slug, "integrations:manage")` before any data is read                       |
| Server Action | `checkOrgPermission` through `run()`; the result is inspected                                     |
| Service       | Takes the organization ID only from the checked membership. Every query has `organization_id = …` |
| PostgreSQL    | RLS: current organization, and active Owner/Admin. Replay checks the same again                   |

- The browser sends only the slug, the event ID and the replay number. An organization ID is never
  accepted from the browser.
- Another organization's event ID gives the same "not found" as an unknown ID.
- An integration filter that names another organization's integration is ignored and reported.
- Names of learners and cohorts are looked up **only inside the current organization**. If the sender
  named someone else's ID, the page shows "Not found in this organization" and nothing more.
- The browser cannot call database functions. Only the Server Action can, as the restricted app role.

## 6. Database and service changes

### 6.1 Functions

| Function                                                  | Change                                                          |
| --------------------------------------------------------- | --------------------------------------------------------------- |
| `app.integration_admin_replay`                            | Reused unchanged                                                |
| `app.integration_replay_core`                             | ✅ Modified in 0055, same signature, so the grants stay (below) |
| `app.integration_guard`                                   | Reused by the replay core                                       |
| `app.processor_process_event`, `app.processor_fail_event` | Reused unchanged                                                |
| `app.processor_claim_events`                              | ✅ Modified in 0056, same signature (Section 13.3)              |
| `app.processor_retention_cleanup`                         | ✅ Modified in 0055, same signature                             |

No new function, role, table or grant is needed. Migration 0057 (Gate 2) changes one read policy
(Section 13.5).

### 6.2 Migration 0055 (implemented as planned)

**a) `integration_replay_core` (G2, G3).** New order of steps:

1. Read the event's integration ID and type (they never change). Not found: `event_not_found`.
2. Call the existing `integration_guard`. It **locks the integration** and checks that the
   integration and the organization are active, the scope is allowed and the acting member is valid.
   Then check that the event type is still allowed.
3. Lock the event and make the existing checks: status, payload, replay limit.
4. Update the event and write the audit entry, as today.

The integration is locked before the event, in the same order as `integration_archive`. This avoids
a deadlock between the two. The API replay (13.7) uses the same core and gets the same protection.

One effect: `integration_inactive` will be raised with SQLSTATE `42501` instead of `23514`. No
existing test or code depends on the old value.

**b) Index (G6):** `(organization_id, received_at, id)` on `inbound_events`. The existing indexes stay.

**c) Clean-up (G8, D4 approved):** the clean-up repeats its status and date conditions on the rows it changes.

### 6.3 New service

`src/server/integrations/events.ts`. The first three functions exist (Gate 2). `replayEvent` was built in
Gate 4 in its own file, `event-replay.ts`, so that `events.ts` stays read-only:

| Function                                      | Purpose                                                                                                                 |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `parseEventQuery(raw)`                        | Pure. Validates the filters and reports ignored values                                                                  |
| `listEvents(caller, query)`                   | One page of events                                                                                                      |
| `getEvent(caller, eventId)`                   | Event, attempts, audit entries and names. "Why replay is not possible" is decided by the page from this answer (Gate 4) |
| `replayEvent(caller, eventId, shownReplayNo)` | ✅ Gate 4 (decision E2), in `event-replay.ts`                                                                           |

Reads use the existing Drizzle and RLS pattern with an explicit list of columns. Both functions use one
read-only snapshot, so status and history always match, and check the role again inside it.

## 7. Security

### 7.1 Never selected, so never shown

`claim_token`, `lease_expires_at`, `payload_sha256`, `signing_secret_id`, the full `payload`, and
anything from the secrets tables. The queries do not read these columns. Hiding them only in the page
would not be enough.

⚠️ The app role may read every column of `inbound_events`, including `payload` and `claim_token`. The
protection is therefore the column list in our own code, plus a test. The claim token alone is not
useful to the app role, because it cannot call the processor functions.

### 7.2 Payload fields

| Field               | Show? | Reason                                                                                                      |
| ------------------- | :---: | ----------------------------------------------------------------------------------------------------------- |
| `cohortId`          |  Yes  | Shown as the cohort name. Admins can already see all cohorts                                                |
| `learnerId`         |  Yes  | Shown as the learner's name. Admins can already see all members                                             |
| `externalReference` |  No   | Free text from the sender. It must not contain personal data, but we cannot guarantee that. See decision D2 |
| Anything else       |  No   | The query picks the two fields by name; the raw JSON never leaves PostgreSQL                                |

After 30 days the payload is gone. The page then says "Details were deleted after 30 days."

### 7.3 Errors, audit details and logs

- Only `last_error_code` and the attempt error codes exist in the database; no messages or stack
  traces are stored. 🆕 A fixed list translates them into plain language. An unknown code shows "The
  event could not be processed."
- From audit entries, only the action, time, actor name and replay number are read, not the raw
  `details`.
- Logs contain IDs and codes only: no payload, delivery ID, learner or cohort.

## 8. Pagination and performance

- **Paging:** numbered pages with the existing `Pagination` component, newest first, with the ID as
  the tie-breaker.
- **Limited depth:** the count stops at 1,001. The list reaches the newest 1,000 matches and then says
  "Showing the newest 1,000. Use the filters to narrow the list." This keeps every page cheap.
- **Trade-off:** new events can move a row to the next page while someone is browsing.
- **Last processing:** one small lookup per visible row, using the existing unique index on attempts.
- ✅ **Measured in Gate 2:** the security rule called a role check for every row. With 100,000 synthetic events
  in the test database, a rare status took several seconds; the target is under 300 ms. Migration 0057 checks
  the role once per query, and every measured list call now takes at most 35 ms (Section 13.5). The database
  read function planned as a fallback was not needed.
- **No automatic refresh** in this stage. The user reloads the page.

## 9. Test plan

| Area                | Tests                                                                                                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| End to end (Gate 0) | A signed webhook goes through intake and the real processor, and creates **one** enrollment; the same with capital-letter IDs                                                                                                     |
| Migration (Gate 1)  | Replay and archive in both orders, with two connections and no deadlock; invalid acting member, removed scope and removed event type are refused without any change; existing replay tests still pass; permission lists unchanged |
| Service             | Every filter alone and together; date limits; paging and the 1,000 limit; ignored values; names; purged payload; former members                                                                                                   |
| Replay              | Every refusal with its exact message; two replays at once give one success and one audit entry; an old replay number; the rate limit; after success, no second enrollment                                                         |
| Permissions         | Owner and Admin allowed; Coordinator, Assessor, Learner and non-member refused; suspended organization refused                                                                                                                    |
| Tenant isolation    | Another organization's event, integration filter, learner and cohort: no data, and no difference from an unknown ID                                                                                                               |
| Data exposure       | Put recognizable values in the payload, delivery ID and claim token; none appear in the results where they must not, or in the logs                                                                                               |
| UI                  | Labels exist for every status and every error code the processor can write; the replay button appears only when allowed                                                                                                           |
| Existing safety net | `guard-coverage.test.ts` checks the new Server Action automatically                                                                                                                                                               |

Test files that commit events must hold `acquireProcessorQueueLock`, so that no other test file
processes their events. No test may switch off triggers with `ALTER TABLE`.

## 10. Implementation gates

Each gate ends with a report and waits for approval. Each gate also runs: the full test suite,
TypeScript, ESLint, Prettier and the migration check.

### Gate 0 – Fix the payload mismatch (small) – ✅ completed

|                    |                                                                                                                                                                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files              | `src/server/integrations/webhooks/registry.ts`; `tests/db/webhook-ingest.test.ts`, `tests/integrations/webhook-ingest.test.ts`, `tests/integrations/webhook-signature.test.ts` if needed; 🆕 `tests/db/webhook-to-enrollment.test.ts`; corrections in the 13.3 and 13.5 reports |
| Backend            | Intake stores only `data`, with lower-case IDs                                                                                                                                                                                                                                  |
| Frontend, database | None                                                                                                                                                                                                                                                                            |
| Security           | Strict validation, signature and body hash stay the same                                                                                                                                                                                                                        |
| Accepted when      | A real signed webhook creates exactly one enrollment, and the new test fails without the fix                                                                                                                                                                                    |

### Gate 1 – Migration 0055 – ✅ completed

|                   |                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files             | 🆕 `drizzle/0055_*.sql` with snapshot and journal entry; `src/server/db/schema.ts` (index only); 🆕 `tests/db/event-replay.test.ts`; `tests/db/schema-integrity.test.ts` only if it lists indexes |
| Backend, frontend | None                                                                                                                                                                                              |
| Database          | Section 6.2. Applied to the **test database only**                                                                                                                                                |
| Security          | Same owner, fixed search path, no new grants                                                                                                                                                      |
| Accepted when     | The archive race is reproduced on the old function and gone on the new one; no deadlock; all existing replay tests pass                                                                           |

### Gate 1.5 – Migration 0056, archive recovery – ✅ completed

This gate was not in the original plan. It fixes gap G9, which was found while testing Gate 1.

|                   |                                                                                                                       |
| ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| Files             | `drizzle/0056_event_archive_recovery.sql` with snapshot and journal entry; `tests/db/event-archive-recovery.test.ts`  |
| Backend, frontend | None                                                                                                                  |
| Database          | One function replaced (Section 13.3). Applied to the **test database only**                                           |
| Security          | Same owner, fixed search path, no new grants                                                                          |
| Accepted when     | The stuck event is reproduced on the old function and gone on the new one; a late worker changes nothing; no deadlock |

### Gate 2 – Service – ✅ completed

Design and results: [Gate 2 document](stage-13.6-gate-2-proposal.md) and Section 13.5.

|               |                                                                                                                                                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files         | 🆕 `src/server/integrations/events.ts`; 🆕 `src/server/integrations/event-reasons.ts`; 🆕 `drizzle/0057_event_list_policy.sql` with snapshot and journal entry; 🆕 `tests/integrations/event-query.test.ts`; 🆕 `tests/db/integration-events.test.ts` |
| Backend       | Section 6.3, without `replayEvent`                                                                                                                                                                                                                    |
| Frontend      | None                                                                                                                                                                                                                                                  |
| Database      | One read policy changed (0057). Applied to the **test database only**                                                                                                                                                                                 |
| Security      | Explicit columns, organization filter in every query, fixed message list                                                                                                                                                                              |
| Accepted when | Permission, isolation and exposure tests pass, and the performance target is measured and met                                                                                                                                                         |

### Gate 3 – List and detail pages (read-only) – ✅ completed

Results: Section 13.6. The browser checks used an isolated copy of the development database (decision D6).

|               |                                                                                                                                                                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Files         | In `src/app/org/[slug]/settings/integrations/`: 🆕 `events/page.tsx`, `events/error.tsx`, `events/event-format.ts`, `events/event-ui.tsx`, `events/[eventId]/page.tsx`, `events/[eventId]/error.tsx`; small links in `page.tsx` and `[integrationId]/page.tsx`; 🆕 `tests/integrations/event-format.test.ts` |
| Backend       | None                                                                                                                                                                                                                                                                                                         |
| Frontend      | Section 3                                                                                                                                                                                                                                                                                                    |
| Database      | None                                                                                                                                                                                                                                                                                                         |
| Security      | `requireOrgPermission` first on both pages                                                                                                                                                                                                                                                                   |
| Accepted when | Every state in section 3.4 works on phone and desktop, in light and dark mode, and with the keyboard                                                                                                                                                                                                         |

### Gate 4 – Replay – ✅ implemented and verified

Design, decisions G1–G7 and full results: [Gate 4 document](stage-13.6-gate-4-proposal.md). Summary: Section 13.8.
The table is the first plan. Approved changes: the service is in 🆕 `event-replay.ts`, the dialog is the existing
`ConfirmDialog`, and the new database tests are in 🆕 `tests/db/event-replay-service.test.ts`.

|               |                                                                                                                                                                                                                                                                  |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files         | `src/server/integrations/events.ts` (🆕 `replayEvent` and the messages of Section 4.3); `integrations/actions.ts` (🆕 `replayEventAction`); `events/[eventId]/page.tsx`; `tests/integrations/integration-actions.test.ts`; `tests/db/integration-events.test.ts` |
| Backend       | `replayEvent` (moved from Gate 2 by decision E2) and the Server Action, using `run()`                                                                                                                                                                            |
| Frontend      | The replay button with confirmation, using `ActionForm`                                                                                                                                                                                                          |
| Database      | None                                                                                                                                                                                                                                                             |
| Security      | Sections 4 and 5                                                                                                                                                                                                                                                 |
| Accepted when | Every case in section 4.2 is proven by a test, and a failed event is replayed from the page and then finished by the local processor                                                                                                                             |

### Gate 5 – Clean-up command and final checks – ✅ implemented and verified

Results: Section 13.9 and the [implementation report](stage-13.6-implementation-report.md). The table is the first plan. One
addition: the database tests are in 🆕 `tests/db/retention-cleanup.test.ts`.

|                    |                                                                                                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Files              | `processor/store.ts`, `processor/local.ts`, `scripts/integrations/event-processor.mts` (🆕 `--cleanup`), `tests/integrations/processor-worker.test.ts`; 🆕 `docs/stage-13.6-implementation-report.md`; the 13.6 parts of the design document |
| Backend            | One call to the existing clean-up function. The hourly schedule belongs to 13.8                                                                                                                                                              |
| Frontend, database | None (the database part was done in Gate 1)                                                                                                                                                                                                  |
| Security           | Processor role only; counts are the only output                                                                                                                                                                                              |
| Accepted when      | The clean-up keeps an event that is replayed at the same moment; three full test runs in a row pass                                                                                                                                          |

## 11. Acceptance criteria for Stage 13.6

For the whole stage. Numbers 1 to 6 are proven by the tests of Gates 0 to 4. Number 4 was proven with the
processor started by hand. The checks of number 7 passed in Gate 5 (Section 13.9).

1. Owners and Admins can find any event of their organization with the filters, and understand why it
   failed.
2. Nobody else can see or replay events, including members of other organizations.
3. An eligible event can be replayed. A repeated or simultaneous replay has exactly one effect and one
   audit entry.
4. Replayed events are handled only by the existing processor, and never enroll a learner twice.
5. No secret, token, raw payload or technical error appears on a page or in a log.
6. A real webhook works from intake to enrollment.
7. All checks pass. There is no commit, deployment, package or AWS change without approval.

## 12. Risks and decisions

### 12.1 Decisions

D1–D5 were approved on 2026-12-15 as planning decisions, and E1 and E2 with Gate 2 (see the
[Gate 2 document](stage-13.6-gate-2-proposal.md), Section 12). D6 was decided with Gate 3.

| #      | Question                                                                                                | Recommendation                                                                                                                                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1** | Fix the payload mismatch first, as Gate 0?                                                              | **Yes.** It changes approved 13.3 code, but without it replaying enrollment events is pointless                                                                                                                                     |
| **D2** | Show `externalReference`? The design says Admins may see the payload                                    | **No.** Show only learner and cohort. The delivery ID is enough to find the event in the sending system                                                                                                                             |
| **D3** | Approve migration 0055 (replay safety and the index)?                                                   | **Yes.** The archive race and the acting-member check cannot be solved safely in TypeScript                                                                                                                                         |
| **D4** | Include the clean-up command (Gate 5)? Your request does not mention it, but the design puts it in 13.6 | **Yes**, as a small last gate. Otherwise payloads are kept forever until 13.8                                                                                                                                                       |
| **D5** | Limit the list to the newest 1,000 matches?                                                             | **Yes.** It is simple and fast, and the filters reach everything else                                                                                                                                                               |
| **D6** | Which database is used for the browser checks?                                                          | ✅ **Decided 2026-12-15: option A.** A separate local copy of the development database was migrated and used. The real development database stays at 48 migrations. Migrating it later needs a separate approval and a backup first |

### 12.2 Risks

- **Nothing processes events in production yet.** The processor is deployed in 13.8. Until then a
  replayed event stays Waiting unless someone runs the local command, which needs a login for the processor
  role. That role has no login today.
- **A replay restarts the retention periods.** The 30 and 180 days count from the new final state.
- **`business_rule` is one code for several causes**, such as a closed cohort or an archived program.
  The page can only say "A training rule did not allow this." More detail would need a processor change.
- **The rate limit is per server process**, like the existing ones. The limit of 100 replays per event
  holds everywhere.
- **The retention periods are still a proposal** and need a legal check before production.
- **An event can stay Retrying for a moment after an archive**, until the next processor run ends it.
- **A member can lose access just after the replay check.** The processor checks again before it does any
  work, so nothing is enrolled for an invalid member.
- **Hosting:** the private load balancer change (Option B) is written locally and not deployed. It does not
  affect this stage.

### 12.3 Not part of 13.6

The external API (13.7), AWS resources and schedules (13.8), alerts (Stage 16), bulk replay, export of
events, automatic refresh, and editing a payload before a replay.

## 13. Results of the completed gates

The database tests ran on real PostgreSQL, in the test database. The full suite passed twice in a row at the
end of Gates 0 to 2, once at the end of Gate 3 and of Gate 4 (with one worker, see Section 13.8), and three times at the end of Gate 5 (one worker, see
Section 13.9). After each gate TypeScript, ESLint
(0 errors; 2 older warnings in `src/server/training/progress.ts`), Prettier and the migration check also passed.

| Gate | New test file                                                                                     | Tests   | Full suite                                               |
| ---- | ------------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------- |
| 0    | `tests/db/webhook-to-enrollment.test.ts`                                                          | 7       | 162 files, 3,012 tests                                   |
| 1    | `tests/db/event-replay.test.ts`                                                                   | 22      | 163 files, 3,034 tests                                   |
| 1.5  | `tests/db/event-archive-recovery.test.ts`                                                         | 19      | 164 files, 3,053 tests                                   |
| 2    | `tests/integrations/event-query.test.ts`, `tests/db/integration-events.test.ts`                   | 26 + 32 | 166 files, 3,111 tests                                   |
| 3    | `tests/integrations/event-format.test.ts`                                                         | 11      | 167 files, 3,124 tests (one run)                         |
| 4    | `tests/integrations/event-replay.test.ts`, `tests/db/event-replay-service.test.ts`                | 46 + 29 | 169 files, 3,211 tests                                   |
| 5    | `tests/db/retention-cleanup.test.ts`; more tests in `tests/integrations/processor-worker.test.ts` | 8 + 12  | **170 files, 3,231 tests** (latest, three complete runs) |

### 13.1 Gate 0 – webhook to enrollment

- Intake stores the complete validated `data` object, with ids in lower case. No migration.
- Without the fix 5 of the 7 new tests failed.
- Corrections were added to the 13.3 and 13.5 reports.

### 13.2 Gate 1 – replay safety (migration 0055)

| Part                          | Change                                                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration_replay_core`     | Reads the event's integration and type, locks the integration (`integration_guard`, `FOR SHARE`) and checks it, then locks the event and checks status, payload and limit |
| `processor_retention_cleanup` | Repeats the status and age conditions on the rows it changes                                                                                                              |
| `inbound_events_received_idx` | `(organization_id, received_at, id)` for the event list                                                                                                                   |

- **Races proven on the old functions and closed:** a replay during an open archive left the event waiting
  for ever; a clean-up that waited for a replay purged the payload of the replayed event.
- **Tested:** replay and archive in both orders; a replay with an open reassignment; eight replays at once
  (exactly one wins, and 100 is never passed); processor, replay and archive together without a deadlock;
  refusals for other roles, a disabled admin, a suspended organization, an invalid acting member, and
  other organizations. A refused replay leaves the event and the audit log unchanged.
- **Changed error code:** a replay for an inactive integration is now refused with `42501` (before:
  `23514`). The text `integration_inactive` is the same.
- **Test isolation:** `tests/db/webhook-ingest.test.ts` now holds the shared processor queue lock.

### 13.3 Gate 1.5 – archive recovery (migration 0056)

**Cause.** An archive ends the waiting events but leaves an event that a worker holds. If that worker had
crashed, the expired-lease step later put the event back to `retrying` without looking at the integration.
The same could happen when a worker recorded a failure at the same moment as the archive.

**Change.** Only `processor_claim_events` was replaced. Each run now works in three steps:

1. Expired leases are recorded (`lease_expired`) and the events are put back or dead-lettered. The event of
   an archived integration is never dead-lettered. An integration that is being changed at that moment is
   skipped until the next run.
2. **New:** waiting events of archived integrations are ended as `failed` / `integration_archived`, at most
   100 per run.
3. Due events of active integrations are claimed, as before.

| Situation                                 | Before                         | Now                               |
| ----------------------------------------- | ------------------------------ | --------------------------------- |
| Crash, integration active                 | back in the queue              | the same                          |
| Crash, integration archived               | `retrying` for ever            | `failed` (`integration_archived`) |
| Crash on the last attempt, archived       | `dead_lettered`                | `failed` (`integration_archived`) |
| Failure at the same moment as the archive | could stay `retrying` for ever | `failed` on the next run          |

- **Audit and history:** there is no extra audit entry per event, because the archive itself is audited. The
  attempt stays `lease_expired`. The payload is purged after 30 days and the event after 180, once the
  clean-up is scheduled.
- **A rejected first version:** it made `processor_fail_event` wait for the integration without a time limit
  of its own. An existing test caught this. That function is unchanged in the final version.
- **Tested:** a late worker can neither complete nor fail the event, before and after a takeover; repeated
  and parallel runs change nothing more; 12 organizations with archives, failures and claims at once gave no
  deadlock and no unfinished event; other organizations are not affected.

### 13.4 Permissions after 0055 and 0056

The owner (`credentialtrack_rls`), `SECURITY DEFINER`, the search path and the grants of all replaced
functions are unchanged. Nothing was dropped. No login role can call `integration_replay_core` or change an
event directly.

### 13.5 Gate 2 – event service (migration 0057)

- **Service:** `listEvents` and `getEvent`, read-only, with the role checked again inside the same transaction.
  Error codes become fixed texts. Claim tokens, secrets, raw codes and the full payload are never returned.
- **Policy:** `inbound_events_select` now checks the role once per query. The exact SQL and the reasoning are in
  the [Gate 2 document](stage-13.6-gate-2-proposal.md), Section 7.
- **The first SQL proposal was rejected before it was applied.** It read the organization setting in two
  places. If the setting changed while a query was running, the role in one organization could be combined
  with the events of another. The applied rule ties the two together.
- **Same access:** 56 combinations of user and organization gave the same result with the old and the new rule.
- **Speed, synthetic data in the local test database, 100,000 events:** "Needs attention" took 7,237 ms with the
  old rule and 18 ms with the new one. The slowest measured `listEvents` call took 35 ms.
- **Other work:** the reads never wait for an open archive, replay or claim, and do not hold them up (tested).
- **Limits at the end of Gate 2:** no page, no replay, no browser check. Not applied to the development or
  production database.

### 13.6 Gate 3 – list and detail pages

Approved on 2026-12-15. Committed locally on 2026-12-17, not pushed or deployed.

**What was built** (in `src/app/org/[slug]/settings/integrations/events/`):

| Part            | Content                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Event list      | Event, integration, received time, status with reason, attempts, last processing and next retry                           |
| Filters         | Status, "Needs attention", integration, event type, received dates and page size. Invalid values are ignored and reported |
| Pagination      | 25, 50 or 100 per page. A page number after the last page shows the last page                                             |
| Event detail    | Summary, learner and cohort, result, audit entries                                                                        |
| Attempt history | Grouped into "Original" and "Replay 1", "Replay 2", …, newest first                                                       |
| Links           | "View events" on the integrations page and on each integration                                                            |
| Shared files    | `event-format.ts` (texts), `event-ui.tsx` (parts), two `error.tsx` files                                                  |

The pages are read-only. They use the Gate 2 service and have no database access of their own. No
migration, package or Server Action was added.

**Code checks**

| Check                                     | Result                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| `tests/integrations/event-format.test.ts` | 11 new tests passed                                                    |
| Full suite, one run                       | **167 files, 3,124 tests passed**                                      |
| TypeScript, Prettier, migration check     | Passed                                                                 |
| ESLint                                    | 0 errors; the 2 existing warnings in `src/server/training/progress.ts` |

The suite grew by 13 tests: the 11 new ones, and 2 from an existing browser-safety scan that now also
covers the two new error pages.

**Isolated database.** `credentialtrack_stage136_browser` is a local copy of the development database.
Migrations 0048–0057 ran on it in one clean run. All 58 recorded hashes match the files, no existing row
changed, and the structure was the same as in the test database. The real development database was compared
before and after, and nothing had changed.

The **test** database has different recorded hashes for 0032, 0046 and 0053. These files were edited during
development, before their single commit, and the test database was updated to match. Nothing was repaired.
The development records match the files.

**Browser checks.** They ran in headless Chrome against a production build of the app, with the isolated
database and synthetic events. All checks passed on the final version. The scripts were temporary and are
not in the repository.

⚠️ **The browser tests used locally created sessions** for synthetic users, not a real sign-in. Separately,
two parts of the real sign-in were checked: the app redirects to Cognito, and the database lookup finds the
existing Owner and Admin. **Real password sign-in was not tested.**

| Area                               | Checked in the browser                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Owner and Admin                    | List, detail and the members page work                                                                                         |
| Filters, pages, attempt history    | Every status, combined filters, reset, dates, page sizes, first to last page                                                   |
| Coordinator and Learner            | "Access denied" for the list and the detail page                                                                               |
| Another organization               | Its pages, its events and an event ID under the wrong address all give the normal "not found" page. Its names are never shown  |
| Signed out, or role removed        | A signed-out visitor goes to sign-in. An Admin who was demoted while signed in was refused on the next page load               |
| Hidden data                        | No payload, claim token, payload hash, raw error code or e-mail address in the page source of the list and ten events          |
| Loading, empty and no-match states | Shown as designed in Section 3.4                                                                                               |
| Error states                       | General error page without technical details; "temporarily unavailable" after a lost database connection; "Try again" recovers |
| Responsive layout                  | No sideways scrolling at 360, 768, 1024 and 1440 px, in light and dark mode                                                    |
| Keyboard                           | Filters, events and paging can be reached with Tab                                                                             |
| Console and network                | No errors in normal use. React reports an error in the console during the forced error tests, as expected                      |

**Found and fixed during Gate 3.** "Try again" on the new error pages did not load the data again at first.
The pages had copied the older pattern with `reset()`. They now use `retry()`, which asks the server again.

### 13.7 Outstanding items

These items stay open. They are **not failures of Gate 3**: items 1 to 3 also affect pages outside it, and
item 4 needs a person with the password.

| #   | Item                                    | What is known                                                                                                                                                                                                                                                                                                                                       | Next step                                                                             |
| --- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 1   | **Development server instability**      | `npm run dev` was not stable on the development computer. The server stopped without an error message, once with the existing `.next` cache and once with a clean cache. With the existing cache, organization pages also reloaded again and again; with a clean cache they did not. The production build had neither problem. The cause is unknown | Find the cause in a separate task                                                     |
| 2   | **"Try again" on 17 older error pages** | They use `reset()`, the pattern that did not reload server data in the Gate 3 test. The older pages were found by reading the code and were not tested one by one                                                                                                                                                                                   | Change them to `retry()` in a separate, approved task                                 |
| 3   | **Data is loaded twice per request**    | In the production build, one page request ran the same queries twice. Seen on the event list and on three older pages (integrations, cohorts, programs). The event detail page showed the same sign. It looks like framework behaviour with the current settings, but this is not confirmed. The results shown are correct                          | Investigate before production, because it doubles the database reads of these pages   |
| 4   | **Real password sign-in**               | Not verified on the isolated database (see Section 13.6)                                                                                                                                                                                                                                                                                            | The owner of the account signs in once and opens the members page and the event pages |

Kept for now, on the development computer only: the isolated database, and the temporary preview folder with
the production build.

### 13.8 Gate 4 – event replay

Implemented and verified on 2026-12-15. Committed locally on 2026-12-17, not pushed or deployed. Details:
[Gate 4 document](stage-13.6-gate-4-proposal.md), Section 12.

**What was built.** A **Replay** card on the event detail page with the button, a confirmation dialog, or the
reason why a replay is not possible; a Server Action; and one service function. Only the existing function
`app.integration_admin_replay` changes data. No migration, SQL function, role or package was added or changed.

| Check                                 | Result                                                                 |
| ------------------------------------- | ---------------------------------------------------------------------- |
| T1–T29 of the Gate 4 document         | **All performed and passed**                                           |
| Service on real PostgreSQL (T1–T19)   | 29 tests passed                                                        |
| Messages, input and rate limit (T20)  | 46 tests passed                                                        |
| Browser, isolated database (T24–T29)  | 74 checks passed                                                       |
| Full suite, one worker                | **169 files, 3,211 tests passed**                                      |
| TypeScript, Prettier, migration check | Passed                                                                 |
| ESLint                                | 0 errors; the 2 existing warnings in `src/server/training/progress.ts` |

**Why one worker.** Two earlier runs with more workers did not pass: test processes crashed, in different files
each time, while the computer had only about 1 GB of memory left. The files of the first run passed when run
alone. With one worker the whole suite passed.

**Security and concurrency, proven by tests**

- One READ COMMITTED transaction. After the replay, a new statement checks the role and the replay number again.
- A user who loses access while the replay waits for a lock is refused, and everything is undone.
- An old page is refused if the event was replayed in the meantime.
- Of 2 or 8 replays at the same moment exactly one succeeds, with one audit entry.
- An error before the commit undoes the replay and its audit entry.
- If the connection is lost around the commit, the user is told that the result could not be confirmed.

**From the browser to the processor.** A failed event was replayed on the page. The real processor code then
finished it, and the learner was enrolled exactly once.

**Limitations after Gate 4**

| #   | Limitation                                                                                        | Next step                                             |
| --- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 1   | **Real password sign-in is still not tested.** The browser checks used locally created sessions   | Item 4 of Section 13.7                                |
| 2   | The development database still has 48 migrations, so events and replay cannot be used there       | Migrating it needs its own approval and a backup      |
| 3   | No processor runs automatically. A replayed event stays Waiting until the processor is started    | 13.8                                                  |
| 4   | The limit of 30 replays per user in 10 minutes counts per server process                          | Accepted (G4)                                         |
| 5   | A gap of milliseconds remains between the last access check and the commit                        | Accepted (Gate 4 document, Section 4.5)               |
| 6   | The preview build skipped its own type check to save memory. The separate TypeScript check passed | ✅ Done in Gate 5: a build with its type check passed |

### 13.9 Gate 5 – clean-up command and final checks

Implemented on 2026-12-16, verified on 2026-12-17. Committed locally on 2026-12-17, not pushed or deployed. Details:
[implementation report](stage-13.6-implementation-report.md).

`npm run integrations:processor -- --cleanup` makes **one** call to `app.processor_retention_cleanup`, as the
processor role, and prints four counts. It cannot be combined with another option. No SQL, migration, role, login or
package was changed.

| Acceptance criterion                                            | Result                                                                                                                                           |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The clean-up keeps an event that is replayed at the same moment | ✅ Tested through the real store, with events of 40 and 200 days                                                                                 |
| Three full test runs in a row pass                              | ✅ On 2026-12-17, three strictly consecutive, uninterrupted runs with one worker: **170 files, 3,231 tests passed** each, none failed or skipped |

TypeScript, Prettier, the migration check and a production build with its type check also passed. ESLint: 0 errors, the 2
older warnings.

**Final verification.** The test database stayed healthy and was not restarted during the three runs. Only the implementation
report changed during that verification. Production was not accessed, and nothing was deployed, committed or pushed. The
[implementation report](stage-13.6-implementation-report.md), Section 4, is the authoritative record, including earlier attempts.

**Limitations after Gate 5:** the clean-up has no schedule (13.8); the real command cannot log in, because the processor role
has no login; the retention periods still need a legal check; API replay is not idempotent (13.7).
