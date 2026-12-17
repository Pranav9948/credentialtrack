# Stage 13.6 Gate 2 – Event list and detail service: design and result

| Item      | Value                                                                                                                                                          |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status    | ✅ **Gate 2 complete** (implemented, tested and approved 2026-12-15). Committed locally in `c05538f`, not pushed or deployed. Gates 3 to 5 are complete too    |
| Date      | 2026-12-15                                                                                                                                                     |
| Based on  | Written on commit `79adc33`, migrations 0000–0056, [13.6 plan](stage-13.6-implementation-plan.md) (D1–D5)                                                      |
| Migration | `0057_event_list_policy`, needed for speed only (Section 7)                                                                                                    |
| Databases | **Test:** 58 migrations (0000–0057). **Isolated browser-test copy:** 58. **Development:** 48 (0000–0047), unchanged. **Production:** not migrated by this work |
| Decisions | E1 and E2 approved (Section 12). D6 was decided with Gate 3                                                                                                    |

**How to read this document.** Sections 1–6 and 8–11 are the approved plan and describe what was built.
Section 7 has the final SQL, which **differs from the first proposal**. Section 13 has the results and
limits **at the end of Gate 2**. The pages were added later, in Gate 3: see the
[13.6 plan](stage-13.6-implementation-plan.md), Section 13.6.

**Markers:** ✅ existed before Gate 2 · 🆕 added in Gate 2 · ⚠️ gap or risk found by the review

## 1. Summary

Gate 2 added one read-only service with two functions: **list events** and **get one event**. Owners and
Admins use it through the pages of Gate 3. The service itself has
no page, no button and no HTTP address of its own.

The tables, row-level security (RLS), permission and index already exist. Two findings from the review
shaped the plan. Both are solved:

1. ⚠️ **Filtering for a rare status was too slow.** The security rule on `inbound_events` checked the
   user's role again **for every row**. With 100,000 events a filter such as "Waiting" took about
   2.2 seconds; the target is 300 ms. Migration 0057 fixes this and keeps the same access (Section 7).
2. ⚠️ **With RLS alone, a user who just lost access would see "no events" instead of a refusal**, because
   RLS hides the rows silently. The service therefore asks PostgreSQL first whether the user is still an active Owner or
   Admin, and refuses clearly if not.

## 2. Scope

### 2.1 Included

| #   | Requirement                       | How                                                     |
| --- | --------------------------------- | ------------------------------------------------------- |
| 1   | List events                       | `listEvents` (Section 4.2)                              |
| 2   | Filters                           | Integration, type, status, received date (Section 4.1)  |
| 3   | Paging, newest 1,000              | Numbered pages of 25, 50 or 100 (Section 6.1)           |
| 4   | Event details                     | `getEvent` (Section 4.3)                                |
| 5   | Attempt history                   | Newest 60 attempts, grouped by replay                   |
| 6   | Safe error information            | Fixed list of texts (Section 4.4)                       |
| 7   | Organization and tenant isolation | Section 5                                               |
| 8   | Active Owner/Admin only           | Section 5                                               |
| 9   | Archived integrations             | Events stay visible; the integration status is returned |
| 10  | Consistent validation and errors  | Section 4.5                                             |

### 2.2 Not included

- Pages, links, badges and loading states (Gate 3).
- Replay: no service function, Server Action or button (Gate 4, decision E2).
- Clean-up command (Gate 5), external API (13.7), AWS and schedules (13.8).
- New packages, database roles, grants or tables.
- Any change to the development or production database.

## 3. What exists already

| Need                         | Status | Reuse                                                                                                                         |
| ---------------------------- | :----: | ----------------------------------------------------------------------------------------------------------------------------- |
| Event and attempt tables     |   ✅   | `inbound_events`, `inbound_event_attempts` in `schema.ts`                                                                     |
| Read access                  |   ✅   | The web role has had `SELECT` with forced RLS since 0049. **Gate 2 adds no grant**                                            |
| Role check in PostgreSQL     |   ✅   | `app.has_org_role`: active membership, role, and active organization. The web role may already run it                         |
| Index for the list           |   ✅   | `(organization_id, received_at, id)` (0055); `(organization_id, integration_id, received_at)` (0049) for one integration      |
| Index for attempts and audit |   ✅   | The unique key on attempts; `audit_events_target_idx`                                                                         |
| Transaction with RLS context |   ✅   | `withDbContext`, also as a read-only snapshot                                                                                 |
| Lenient filter parsing       |   ✅   | The pattern of `parseRegisterQuery`, and its `isoDate`                                                                        |
| Safe errors                  |   ✅   | `integrationErrorFor` in `admin.ts`; `AppError` classes                                                                       |
| Permission                   |   ✅   | `integrations:manage` (Owner and Admin); `requireOrgPermission` for pages                                                     |
| API event functions          |   ✅   | `app.api_list_events` and `app.api_get_event` belong to the API role (13.7). **Not used here:** they work for one integration |
| List and detail service      |   🆕   | Was missing; added in `events.ts`                                                                                             |
| Texts for error codes        |   🆕   | Was missing; added in `event-reasons.ts`                                                                                      |
| Fast role check on events    |   🆕   | Was missing; added by 0057 (Section 7)                                                                                        |

## 4. Service design

All functions are server-only. They are called by server code with a caller that was **already checked**
for `integrations:manage`, like the other functions in `src/server/integrations/`.

### 4.1 `parseEventQuery(raw)`

Pure function. It returns `{ query, invalid }`. An invalid value is ignored and reported, as in the
certificate register.

| Parameter     | Allowed values                                                                                  | Default |
| ------------- | ----------------------------------------------------------------------------------------------- | ------- |
| `status`      | `all`, the six database values, `needs_attention` (= `failed` + `dead_lettered`)                | `all`   |
| `integration` | A UUID                                                                                          | none    |
| `type`        | `ping`, `enrollment.requested`                                                                  | none    |
| `from`, `to`  | Real dates `YYYY-MM-DD`, UTC, both days included. A range that ends before it starts is dropped | none    |
| `page`        | Whole number from 1                                                                             | 1       |
| `pageSize`    | 25, 50 or 100                                                                                   | 25      |

There is no organization parameter. An unknown parameter is ignored; a repeated one uses the first value.

### 4.2 `listEvents(caller, query)`

| Result field         | Content                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `items`              | One page of events, newest first                                                                              |
| `total`, `limited`   | Number of matches, at most 1,000; `limited` is true if there are more                                         |
| `page`, `pageSize`   | The page really shown. A page after the last one becomes the last one                                         |
| `integrationIgnored` | True if the integration filter is not one of this organization's integrations. The filter is then not applied |
| `integrations`       | Options for the filter: ID, name and status, archived ones too                                                |

Each item has: event ID, type, integration (ID, name, status), status, attempts, maximum attempts, replay
count, received time, last processing time, next retry and reason.

- **Next retry** is returned only for `pending` and `retrying`. For other states the column holds an old value.
- **Last processing** is the finish time of the newest attempt, or its start time if it is still running.

### 4.3 `getEvent(caller, eventId)`

An invalid, unknown or foreign ID gives the same answer: "Event not found."

| Part     | Content                                                                                                                             |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Event    | The list fields, plus delivery ID, completed time, and whether the details were deleted (and when)                                  |
| Request  | Enrollment events only: cohort (ID, name) and learner (ID, name). `null` if not found in this organization or already deleted       |
| Result   | One fixed word: `created`, `already_enrolled` or `pong`                                                                             |
| Attempts | Newest 60: replay number, attempt number, start, finish, outcome, reason. `moreAttempts` if there are more                          |
| Audit    | Newest 50 replays and dead letters: action, time, actor name, replay number, source (`web` or `api`). `moreAudit` if there are more |

- An audit entry without an actor is "System" for a dead letter and "A former member" for a replay. The
  service returns which case it is.
- A replay through the future API is recorded under the acting member's name. The source makes that visible.

### 4.4 Safe error texts

A fixed list translates the stored codes. The database stores only codes, never error messages.

| Codes                                                                                                   | Text                                                                          |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `cohort_not_found`                                                                                      | The cohort was not found.                                                     |
| `learner_not_found`                                                                                     | The learner was not found, or is not an active learner.                       |
| `business_rule`                                                                                         | A training rule did not allow this, for example because the cohort is closed. |
| `invalid_payload`, `invalid_input`, `data_invalid`                                                      | The event data was not valid.                                                 |
| `scope_not_allowed`                                                                                     | The integration does not have the permission for this event.                  |
| `event_type_not_allowed`                                                                                | The integration does not accept this type of event.                           |
| `integration_inactive`, `integration_not_found`                                                         | The integration was not active.                                               |
| `organization_inactive`                                                                                 | The organization was not active.                                              |
| `acting_member_invalid`                                                                                 | The member this integration acts for no longer has access.                    |
| `integration_archived`                                                                                  | The integration was archived.                                                 |
| `lease_expired`                                                                                         | Processing stopped unexpectedly.                                              |
| `db_serialization`, `db_deadlock`, `db_conflict`, `lock_timeout`, `statement_timeout`, `db_unavailable` | A temporary technical problem stopped the processing.                         |
| `internal`, `unknown_event_type`, `wrong_handler`, **any other code**                                   | The event could not be processed.                                             |

The raw code is **not** part of the result. An unknown code therefore can never reach a page.

### 4.5 Errors of the service itself

| Situation                                                         | Result                                                                  |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Not an active Owner/Admin any more, or the organization suspended | `ForbiddenError`: "Only owners and admins can view integration events." |
| Invalid, unknown or foreign event ID                              | `NotFoundError`: "Event not found."                                     |
| Invalid filter                                                    | No error: ignored and reported                                          |
| Query took too long                                               | Existing text: "The request took too long. Please try again."           |
| Database not reachable                                            | `UnavailableError`, as in the certificate register                      |
| Anything else                                                     | Existing general message                                                |

## 5. Permissions and tenant isolation

Four independent layers:

| Layer               | Check                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Page (Gate 3)       | `requireOrgPermission(slug, "integrations:manage")` before any service call                                               |
| Service input       | The organization ID comes only from the checked caller. Filters and event ID are the only browser values                  |
| Service transaction | 🆕 First statement: `app.has_org_role(organization, owner/admin)`. False means `ForbiddenError`, and nothing else is read |
| PostgreSQL          | RLS on every table, plus an explicit `organization_id = …` in **every** query and on both sides of every join             |

- **Why a second check?** The page check and the query are two separate moments. An Admin who is removed
  between them gets a clear refusal, not an empty list.
- **Integration filter:** compared with the list of this organization's integrations. A foreign ID and an
  invented ID give exactly the same answer.
- **Names:** the sender chooses the cohort and learner ID, so they may belong to someone else. Both are
  looked up only inside the current organization: the learner through this organization's memberships.

### 5.1 Data that is never selected

`claim_token`, `lease_expires_at`, `payload_sha256`, `signing_secret_id`, the full `payload`, the raw
`result_ref`, the raw audit `details`, e-mail addresses, and every column of the secrets and API client
tables. From the payload only `cohortId` and `learnerId` are read, by name. `externalReference` is not
returned (decision D2).

⚠️ The web role is technically allowed to read all columns of `inbound_events`. This has been so since 0049.
The protection is our explicit column list plus a test that searches the results for hidden values.

**Logs:** the service logs nothing on success. An error is logged with IDs and codes only, never with a
delivery ID, learner, cohort or filter value.

## 6. Query strategy

Each function uses **one read-only snapshot** (`REPEATABLE READ`, read only). Status, attempts and audit
therefore always belong together. The queries take no row locks, so they never wait for an archive, a replay
or the processor, and never hold them up.

### 6.1 List

1. Role check.
2. Read this organization's integrations (filter options, and the check of the integration filter).
3. Read the IDs of the newest matches, **at most 1,001**, ordered by `received_at` and `id`, newest first.
   This one scan gives the total, the "more than 1,000" flag and the page. Counting separately would scan
   twice.
4. Read the display columns for the IDs of this page only (at most 100), with one small lookup per row for
   the newest attempt.

An empty result stops after step 3. All values are query parameters.

### 6.2 Detail

1. Role check.
2. The event by organization and ID, joined to its integration. Not found: stop.
3. Attempts, newest first, limit 61. The 61st only says that there are more.
4. Audit entries for this event and the two actions, limit 51.
5. Cohort and learner name, if the payload is still there and the IDs are valid.

## 7. Migration 0057

**A migration was not needed for correct or safe results. It was needed for the speed target.**

### 7.1 The problem

The old rule was:

```sql
organization_id = app.current_org_id()
AND app.has_org_role(organization_id, ARRAY['owner', 'admin']::public.member_role[])
```

It called `app.has_org_role` for every row, about 0.02 ms each in the first measurement. PostgreSQL must apply
the security rule before a filter such as the status, so an index on the status would not have helped.
"Needs attention" is the most useful filter, and it was one of the slowest.

The first measurement used 100,000 synthetic events in temporary tables. Reading up to 1,001 matches took
2,239 ms for "failed or dead-lettered" and 2,152 ms for a status without a match. The final measurement on
the real table is in Section 13.3.

### 7.2 The SQL that was applied

One statement in `drizzle/0057_event_list_policy.sql`:

```sql
ALTER POLICY inbound_events_select ON public.inbound_events
  USING (organization_id = app.current_org_id()
         AND organization_id = (
               SELECT app.current_org_id()
                WHERE app.has_org_role(app.current_org_id(),
                                       ARRAY['owner', 'admin']::public.member_role[])));
```

### 7.3 Why the first proposal was rejected

The first version of this document proposed this text. It was **never applied**:

```sql
-- REJECTED
organization_id = app.current_org_id()
AND (SELECT app.has_org_role(app.current_org_id(), ARRAY['owner', 'admin']::public.member_role[]))
```

It reads the organization setting in two separate places: once for the role (one time per query) and again
for the rows. The setting `app.org_id` can change **while a query runs**, if the query itself calls
`set_config`. The role result of the first organization is then combined with the rows of the second one.

This was proven in a rolled-back transaction. The user was an Admin of organization A and only a Learner in
organization B. Each organization had 20 events, and the query switched from A to B after its first row:

| Rule                    | Events of A shown | Events of B shown |
| ----------------------- | ----------------: | ----------------: |
| Old rule                |                 1 |                 0 |
| **Rejected proposal**   |                 1 |            **20** |
| **Applied rule (0057)** |                20 |                 0 |

These numbers are for a full table scan. With an index scan, none of the rules showed events of B, so the
problem also depended on the query plan.

The application never runs such a query, and only code that already controls the SQL could. A security rule
must still not allow it. A test now fails if the rejected text is used.

### 7.4 Why the applied rule is safe

- **Role and organization belong together.** The sub-select returns the organization **for which the role was
  checked**, or nothing. A row must belong to exactly that organization. If the role check fails, the result
  is `NULL`, the comparison is never true, and no row is visible.
- **One check per query.** The sub-select is _scalar_ (one value) and does not use any column of the event
  row. PostgreSQL therefore runs it once, as an "InitPlan". `EXPLAIN ANALYZE` and a call counter confirm one
  call instead of one per row.
- **`STABLE` makes this valid.** `app.has_org_role` is marked `STABLE`: within one statement it reads one
  snapshot of the memberships, so the same question has the same answer. If someone made it `VOLATILE`, this
  reasoning would no longer hold. A test checks the marking.
- **Same execution context.** The function is still `SECURITY DEFINER`, owned by `credentialtrack_rls`, with a
  fixed search path. It still reads the current user from `app.user_id`. The web role could already run it.
- **The old organization condition stays** as the first line.
- **Nothing else changed:** policy name, command (`SELECT`), role (`credentialtrack_app`), enabled and forced
  RLS, grants, functions, tables and indexes.

⚠️ **One deliberate difference.** The user and the organization now count **as they were when the query
started**. In the example above the applied rule shows all 20 events of A, which the user may see, instead of
stopping after the switch. It never shows another organization's events.

### 7.5 Alternatives that were not chosen

| Option                                                  | Assessment                                                                                                 |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A database read function, like the certificate register | Also fast. But it bypasses the table policy, needs a new grant and new allow-list tests, and is more code  |
| No migration                                            | Correct, but slow for large organizations, or only usable with a forced date range that hides old failures |

## 8. Files

| File                                       | Change                                                             |
| ------------------------------------------ | ------------------------------------------------------------------ |
| `src/server/integrations/events.ts`        | 🆕 `parseEventQuery`, `listEvents`, `getEvent`, result types       |
| `src/server/integrations/event-reasons.ts` | 🆕 Fixed list of codes and texts (pure, no database)               |
| `tests/integrations/event-query.test.ts`   | 🆕 Filter parsing and error texts                                  |
| `tests/db/integration-events.test.ts`      | 🆕 Service tests on real PostgreSQL                                |
| `drizzle/0057_event_list_policy.sql`       | 🆕 The statement in Section 7.2                                    |
| `drizzle/meta/0057_snapshot.json`          | 🆕 Created by the Drizzle tool; the tables are the same as in 0056 |
| `drizzle/meta/_journal.json`               | One entry added                                                    |

**No existing source or test file changed**, apart from the migration journal. `schema.ts` did not change,
because policies are not described there.

## 9. Test plan

The database tests go through the service with the real web role, so RLS is active. Fixtures are written by
the admin connection and removed at the end. The file holds `acquireProcessorQueueLock`, because it commits
events that the processor could otherwise claim.

| Area                 | Tests                                                                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner and Admin      | Both can list and open events                                                                                                                                                                                                   |
| Other roles          | Coordinator, Assessor, Learner and a stranger get `ForbiddenError` from both functions                                                                                                                                          |
| Inactive access      | Disabled Admin; Admin changed to Assessor; suspended organization: refused, **not** an empty list. Access removed after the page check: refused                                                                                 |
| Tenant isolation     | Two real organizations. A foreign event, integration filter, cohort and learner give the same result as an invented ID. The same user with roles in both organizations sees only the current one                                |
| Filters              | Each alone, and combined. `needs_attention`. First and last moment of a day in UTC. Each wrong value is ignored and reported                                                                                                    |
| Paging               | Order with equal times, no gap or duplicate between pages, last page, page too far, exactly 1,000 and 1,001 matches                                                                                                             |
| Empty results        | No events, no match, no integrations, an event without attempts                                                                                                                                                                 |
| Detail and history   | Every status; several replays; more than 60 attempts; running attempt; next retry only when waiting; audit by a member, a former member, the system and the API                                                                 |
| Payload              | Names found; not found in this organization; deleted payload; unexpected payload shape                                                                                                                                          |
| Redaction            | Recognizable values in delivery ID, `externalReference`, claim token, hash and audit details. They appear in no result where they must not, and in no log, also when an error happens                                           |
| Error texts          | Every code that `classify.ts`, 0054 and 0056 can write has a text. An unknown code gives the general text                                                                                                                       |
| Archived integration | Events stay visible; `integration_archived` is explained; an event that is still `retrying` before the next processor run is shown correctly                                                                                    |
| Concurrency          | During an open archive, replay or processor transaction both functions answer at once with the old state, and after the commit with the new one. Status and attempts always match within one answer                             |
| Migration 0057       | Who can read what is the same with the old and the new rule (Section 13.2). Policy name, command, role, grants and forced RLS. One role check per query. No context: nothing visible. Switching the organization inside a query |
| Speed                | Measured once with the real service (Section 13.3), **not** part of the test suite, because times differ between computers                                                                                                      |

**Existing tests that can be reused**

| Test                                                                                    | Use                                                            |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `integration-fixture.ts` (`Session.createOrg`)                                          | Two complete organizations                                     |
| `event-replay.test.ts`, `event-archive-recovery.test.ts`                                | Patterns for committed events, roles, and waiting connections  |
| `integrations-admin.test.ts`                                                            | Pattern for calling a service with the real web role           |
| `certificate-register.test.ts`                                                          | Pattern for lenient filters                                    |
| `captureLogs`                                                                           | Log checks                                                     |
| `rls-helper-role`, `schema-integrity`, `integration-roles`, `cross-tenant-integrations` | Run unchanged: they prove that roles and grants did not change |

`guard-coverage.test.ts` checks Server Actions and routes. Gate 2 adds neither, so it becomes relevant in
Gate 4.

## 10. Risks and edge cases

| Risk                                                            | Answer                                                                                                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Changing a security rule (0057)                                 | Compared with the old rule before it was applied (Section 13.2). The old rule can be restored with one statement in a new migration |
| A later code change selects a hidden column                     | The redaction test searches complete results                                                                                        |
| New events arrive while someone is paging                       | A row can move to the next page. Accepted in the 13.6 plan                                                                          |
| More than 1,000 matches                                         | Only the newest 1,000 can be reached; filters narrow the list (D5)                                                                  |
| A crashed event still shows `processing`                        | Correct until the next processor run. No schedule exists yet (13.8)                                                                 |
| An archived integration has a `retrying` event for a short time | The next processor run ends it (0056). The integration status is returned, so the page can explain it                               |
| Events stored before the Gate 0 fix have the old shape          | Cohort and learner are shown as not available; no error. This can only exist in test data                                           |
| The sender puts personal data into the delivery ID              | Letters, digits and `. _ : -` only, at most 100 characters. Shown only on the detail page, never logged                             |
| The measurement used one computer and test data                 | Repeated with the real service. Other computers will give other times                                                               |
| D6: the development database is behind                          | Gate 2 did not need it. Gate 3 used an isolated copy with all 58 migrations                                                         |

## 11. Implementation order and acceptance

### 11.1 Order

1. Migration 0057 on the test database only, after comparing the old and the new rule.
2. `event-reasons.ts` and `parseEventQuery`, with the pure tests.
3. `listEvents`, with access, isolation, filter and paging tests.
4. `getEvent`, with history, payload and redaction tests.
5. Concurrency tests and the speed measurement.
6. All checks, then a report. Stop for review.

### 11.2 Acceptance criteria

All ten were met on 2026-12-15 (Section 13).

1. Active Owners and Admins can list, filter and open events of their own organization only.
2. Everyone else is refused with a clear error, also when access ends between the page check and the query.
3. A foreign ID cannot be told apart from an unknown one.
4. No hidden value of Section 5.1 appears in a result or a log.
5. Every known error code has a plain text; an unknown one gives the general text.
6. The list stops at 1,000 matches and says so.
7. With 100,000 events `listEvents` stays under 300 ms for every case in Section 13.3.
8. The functions never wait for an archive, a replay or the processor.
9. Two full test runs in a row pass, and TypeScript, ESLint, Prettier and the migration check pass.
10. No development or production migration, package, AWS change, commit or push.

## 12. Decisions

| #      | Question                                                           | Decision                                                                                                                           |
| ------ | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| **E1** | Create migration 0057 and apply it to the test database only?      | ✅ **Approved 2026-12-15** and done, with the corrected SQL of Section 7.2                                                         |
| **E2** | Move `replayEvent` and its refusal messages from Gate 2 to Gate 4? | ✅ **Approved 2026-12-15.** Gate 2 cannot change any data. The explanation "why replay is not possible" also belongs to Gate 4     |
| **D6** | May the development database get migrations 0048–0057?             | ✅ **Decided 2026-12-15: not now.** Gate 3 used a separate migrated copy (option A). Migrating the real one needs its own approval |

## 13. Results

### 13.1 Tests

All runs used the test database on 2026-12-15.

| Run                                                     | Result                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------- |
| `tests/integrations/event-query.test.ts` (no database)  | 26 tests passed                                                 |
| `tests/db/integration-events.test.ts` (real PostgreSQL) | 32 tests passed                                                 |
| Both files together                                     | 58 tests, passed three times in a row                           |
| Related integration and permission tests                | 36 files, 856 tests passed                                      |
| **Full suite, two runs**                                | **166 files, 3,111 tests passed** each time                     |
| TypeScript, Prettier, migration check                   | Passed                                                          |
| ESLint                                                  | 0 errors; 2 older warnings in `src/server/training/progress.ts` |

**Deliberate faults.** Seven faults were put into the code one at a time, and then removed. The tests caught
six, including the rejected policy text. The seventh removed the organization filter from the learner lookup;
the result stayed correct, because RLS also blocks that access.

### 13.2 Same access as before

Before 0057 was applied, the old and the new rule were compared on the real table, in a transaction that was
rolled back: **56 combinations**, 14 kinds of user × 4 organization settings. **There was no difference.**

- **Users:** Owner, Admin, Coordinator, Assessor, Learner; disabled Owner and disabled Admin; a person without
  a membership; the Owner of another organization; an Admin who is also Owner of the other organization; an
  Admin who is a Learner there; the Owner of a suspended organization; a Platform Admin; no user.
- **Organization setting:** A, B, a suspended organization, none.
- Only active Owners and Admins of an active organization saw events, and only of the current one.

This comparison was a one-time script and is not in the repository. A smaller version with 40 combinations
is part of `integration-events.test.ts`. It compares the live rule with the old text in temporary tables.

### 13.3 Speed

⚠️ **These are measurements in the local test database with synthetic data**, on the development computer.
They are not production figures. One organization had 100,000 events and 100,000 attempts; all were deleted
afterwards. Query times are the median of three runs, call times the median of five.

| Filter (synthetic data) |       Matches | Query, old rule | Query, new rule | Whole `listEvents` call |
| ----------------------- | ------------: | --------------: | --------------: | ----------------------: |
| None                    | 1,000 (limit) |           74 ms |            1 ms |                   15 ms |
| Type `ping`             | 1,000 (limit) |           81 ms |            2 ms |                   17 ms |
| Failed, last 7 days     |             8 |          201 ms |            1 ms |                   13 ms |
| Failed, one integration |           200 |          967 ms |            7 ms |                   22 ms |
| Needs attention         |           200 |    **7,237 ms** |           18 ms |                   35 ms |
| Waiting (`pending`)     |             2 |    **5,051 ms** |           20 ms |                   29 ms |

The target was under 300 ms. The last page of 100 events took 21 ms and `getEvent` 15 ms (one run each). The
old rule was measured on the real table in a transaction that was rolled back. Its times are higher than in
the first measurement, which used temporary tables.

### 13.4 Migration state

At the end of Gate 2. Gate 3 later added an isolated copy of the development database with 58 migrations; the
three rows below did not change.

| Database    | Migrations                               | 0057                                        |
| ----------- | ---------------------------------------- | ------------------------------------------- |
| Test        | 58 (0000–0057)                           | Applied; the recorded hash equals the file  |
| Development | 48 (0000–0047)                           | **Not** applied. 0048–0057 are missing (D6) |
| Production  | Not checked and not changed by this work | Not applied by this work                    |

### 13.5 Limitations

At the end of Gate 2. The first point was solved in Gate 3.

- **No page exists**, so the service has not been used in a browser. This is Gate 3.
- **No replay.** The service cannot change data (Gate 4).
- **Newest 1,000 matches** only; filters narrow the list (D5).
- **Events change only when the processor runs.** It is a local command without a schedule until 13.8.
- **The web role may still read every column** of `inbound_events`, as since 0049. The explicit column list and
  the redaction test protect the hidden ones.
- **The attempts policy still checks the role per row.** At most 100 rows are read for a list page and 61 for
  a detail page, so this is not noticeable.
- Committed locally in `c05538f` on 2026-12-17.
