# Stage 13.5 – Event processor implementation report

| Item      | Value                                                                                      |
| --------- | ------------------------------------------------------------------------------------------ |
| Status    | Implemented, approved and **committed locally** (2026-12-15). Not pushed, not deployed     |
| Date      | 2026-12-15                                                                                 |
| Commits   | `8c9e932` (0054), `79adc33` (worker and tests), `60ecccb` (test reliability, Section 7)    |
| Design    | [`stage-13-integrations-design.md`](stage-13-integrations-design.md) Sections 10, 11, 14.2 |
| Migration | `0054_event_processor_lease` – applied to the **test database only**                       |
| Packages  | none added                                                                                 |
| AWS       | nothing created, called or deployed                                                        |

> [!NOTE]
> This report describes the processor as it was at the end of Stage 13.5. Migration 0056 later changed
> `processor_claim_events` (Section 10). The other processor functions are still those of 0054, except
> `processor_retention_cleanup`, which 0055 changed.

## 1. What was built

| File                                            | Purpose                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| `drizzle/0054_event_processor_lease.sql`        | Lease check on the real clock, one atomic entry point, internal handlers, jitter, audit |
| `src/server/integrations/processor/classify.ts` | Turns an error into `claim_lost`, `retryable` or `permanent`, with a safe code          |
| `src/server/integrations/processor/handlers.ts` | The list of known event types (`ping`, `enrollment.requested`)                          |
| `src/server/integrations/processor/store.ts`    | The three database calls (claim, process, fail) and the processor-role check            |
| `src/server/integrations/processor/worker.ts`   | The worker loop: one event at a time, time budget, safe logs                            |
| `src/server/integrations/processor/local.ts`    | Options and safety checks of the local command                                          |
| `scripts/integrations/event-processor.mts`      | `npm run integrations:processor -- --once` or `--loop`                                  |

Also changed: the `package.json` script, `.env.example` (`INTEGRATIONS_PROCESSOR_DATABASE_URL`),
the design document (revision 3.6), and the existing role and cross-tenant tests, which now call
the new function. The 0054 snapshot has the same schema as 0053: this migration changes functions
only, so `schema.ts` did not change for this stage.

## 2. The lease problem and its fix

`now()` is the time a transaction **started**. The 0049 lease check used it, so a worker that began
before its lease expired, and was then delayed past the end of the lease, was still accepted.

| Check on the same expired lease                | Result                        |
| ---------------------------------------------- | ----------------------------- |
| 0049 – `lease_expires_at <= now()`             | **accepted**                  |
| 0054 – `lease_expires_at <= clock_timestamp()` | **refused** (`claim_invalid`) |

This was run on the test database in transactions that were rolled back.

The fix has two parts:

1. `processor_claimed_event` locks the event row first, then compares the lease with
   `clock_timestamp()`, together with the claim token and the `processing` status.
2. `processor_process_event` makes that check **once**, runs the handler and completes the event in
   the same call. The lock is held until the commit, so a lease that ends during the work does not
   undo it, and no other worker can take the event over meanwhile.

A takeover was already refused by the changed claim token. The gap was an expired lease that nobody
had reclaimed yet.

### Lease concurrency tests (real PostgreSQL, separate connections)

| #   | Situation                                                         | Result                                                                                               |
| --- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 1   | Worker waits for the row lock and gets it after its lease expired | **Passed** – refused; event unchanged, no enrollment, no audit entry                                 |
| 2   | Another worker takes the event over while the first one waits     | **Passed** – first worker refused for process and fail; new claim untouched; exactly one enrollment  |
| 3   | Worker gets the lock in time and the lease expires while it works | **Passed** – work commits; the other worker's claim skips the event; one enrollment, one audit entry |

In test 2 the second worker can only take the event once the lease has expired, so the order is:
A begins, the lease expires, B reclaims and holds the lock, A waits for the lock, B commits, A is
refused. Test 1 covers a lease that expires **during** the wait.

## 3. The additional safeguards

| #   | Safeguard                                     | How it is met                                                                                                                                                                |
| --- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Drop with `RESTRICT`                          | All four drops use `RESTRICT`; PostgreSQL reported no dependencies                                                                                                           |
| 2   | New function for the processor role only      | Checked in the catalog and by calling it as the web, ingest, API and owner roles: refused                                                                                    |
| 3   | Internal handlers not callable by login roles | No grants; calls as web, ingest, API, processor and owner are refused                                                                                                        |
| 4   | Handler and completion in one transaction     | Test: rolling back after the call undoes both; nothing is visible before the commit                                                                                          |
| 5   | Exactly one event and one attempt updated     | `processor_process_event` and `processor_fail_event` check both row counts and raise `completion_mismatch`. The missing-attempt case is tested for `processor_process_event` |
| 6   | `integration_enroll_core` behaviour kept      | Compared with 0049: only the optional event ID in the audit entry was added. API callers pass no event ID, and the exact API audit test still passes                         |
| 7   | Stale-worker and lease tests kept             | All in `tests/db/event-processor.test.ts`                                                                                                                                    |
| 8   | Expired lease cannot overwrite a newer claim  | `processor_fail_event` uses the same check; lease test 2 proves it                                                                                                           |

## 4. Database permissions (verified in the test database)

| Function                                         | Web | Ingest | Processor | API |
| ------------------------------------------------ | :-: | :----: | :-------: | :-: |
| `processor_claim_events`                         |  –  |   –    |    ✅     |  –  |
| `processor_process_event`                        |  –  |   –    |    ✅     |  –  |
| `processor_fail_event`                           |  –  |   –    |    ✅     |  –  |
| `processor_retention_cleanup`                    |  –  |   –    |    ✅     |  –  |
| `processor_run_ping`, `processor_run_enrollment` |  –  |   –    |     –     |  –  |
| `processor_claimed_event`                        |  –  |   –    |     –     |  –  |
| `integration_enroll_core`                        |  –  |   –    |     –     |  –  |

- The processor role can execute exactly these **four** functions and can read no table.
- All functions are owned by `credentialtrack_rls`, with a fixed `search_path`.
- The three old functions (`processor_handle_ping`, `processor_handle_enrollment_requested`,
  `processor_complete_event`) no longer exist.
- The migration role `credentialtrack_owner` has no direct permission on the internal functions. As
  a member of `credentialtrack_rls` it can switch to that role. That is how migrations work, and it
  was already so before this stage.

## 5. Failure handling

| Class      | Examples                                                                                                              | What happens                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Claim lost | other token, lease expired, already finished                                                                          | The worker writes nothing                               |
| Retryable  | database or connection trouble, timeouts, integration or organization inactive, acting member invalid, unknown errors | Retry after 1 min, 5 min, 15 min, 1 h, 4 h (each ±20 %) |
| Permanent  | bad payload, unknown type, missing cohort or learner, business rule, scope removed, integration archived              | `failed` at once, no automatic retry                    |

`acting_member_invalid` cannot loop. The test makes it fail six times: the event becomes
`dead_lettered` with one audit entry and is not claimed again. After reassignment, a replay creates
exactly one enrollment. A succeeded event, a purged payload and a replay beyond 100 are refused.

Logs contain event IDs, event types, outcome words, error codes, SQLSTATEs, counts and durations.
A test checks every log line from the database tests for payloads, claim tokens, learner and cohort
IDs, PostgreSQL messages and the connection string.

## 6. Check results

| Check                                 | Result                                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------------------------- |
| Full Vitest suite (end of this stage) | **161 files, 3 004 tests passed**, three runs in a row (see section 7)                   |
| Processor tests                       | 68 passed: 20 on the real database, 48 unit tests                                        |
| TypeScript                            | passed                                                                                   |
| ESLint                                | 0 errors, 2 warnings (both in `src/server/training/progress.ts`, not from this stage)    |
| Prettier                              | passed, after formatting five Stage 13.5 files that failed the first check               |
| `db:check:migrations`                 | passed (history, drift, append-only)                                                     |
| Local command                         | refuses to start without settings; refuses a wrong database role without showing the URL |

**Note on the first full run.** It failed in one file: `tests/db/cross-tenant-api.test.ts` ran out
of its 10-second setup time while waiting for the report-export lock, so its 90 tests were skipped.
The other 2 914 tests passed. The final review found the cause, and it has since been fixed: see
section 7.

**Bugs found and fixed during testing.** The connection error `EPIPE` was mistaken for a PostgreSQL
error code, both when classifying errors and when deciding whether to reuse a connection.

## 7. Test reliability

The final review found three problems in the tests. None affected the application. All three are
fixed, in test files only, and so is the same deadlock risk in six more files.

### Completed fixes

| Test file                       | Cause                                                                                                                                                 | Fix                                                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `cross-tenant-api.test.ts`      | Eight files take turns on the report-export lock. Waits of up to 18 s were measured; this file allowed 10 s for the wait and its setup together.      | The wait is its own setup step with a 120 s limit. The real setup keeps the 10 s limit.                    |
| `event-processor.test.ts`       | A committed `ALTER TABLE` switched the membership guard off for every connection for a moment.                                                        | The guard is bypassed with `SET LOCAL session_replication_role = replica`, inside one transaction only.    |
| `certificate-documents.test.ts` | Its clean-up deadlocked with the certificate expiry job. The clean-up locks an organization, then its certificates; the job locks them the other way. | The file holds the existing expiry-job test lock (`acquireExpiryJobLock`) until its clean-up has finished. |

In `event-processor.test.ts` the membership change itself is committed on success, because the worker
reads it through its own connections; on failure the whole transaction rolls back. The test also
checks afterwards that the bypass has ended and the guard refuses the change again. Its organization
is deleted at the end.

**Six more files now hold the expiry-job lock**, because they also commit certificates that the job
can pick up: `reports`, `reports-dashboard`, `reports-api`, `evidence-pack`, `certificate-register`
and `certificate-api` (`.test.ts`, in `tests/db`). No deadlock had been seen in these six; the risk
was the same.

**Lock order.** `evidence-pack.test.ts` is the only file that holds two of these locks. It takes the
report-export lock first and the expiry-job lock second, and releases them in reverse. No file that
holds the expiry-job lock ever waits for the report-export lock, so they cannot form a circle.

### Final verification (2026-12-15)

| Run                                          | Result                                 |
| -------------------------------------------- | -------------------------------------- |
| Seven certificate files, one at a time       | all passed (167 tests)                 |
| Seven certificate files together             | 7 files, 167 tests passed, 29.0 s      |
| The same with the two files that run the job | 9 files, 222 tests passed, 28.7 s      |
| Integration and report-export tests together | 31 files, 678 tests passed, 41.0 s     |
| Full suite, run 1                            | 161 files, 3 004 tests passed, 104.9 s |
| Full suite, run 2                            | 161 files, 3 004 tests passed, 101.7 s |
| Full suite, run 3                            | 161 files, 3 004 tests passed, 97.8 s  |

The database was sampled during all the runs above except the one-at-a-time runs. There were no
deadlocks. Certificates that the job could pick up never existed in two files at once, and never
without the lock being held. The longest wait for the expiry-job lock was 16.1 s, of 120 s allowed.

### Remaining risks

- **`integration-roles.test.ts` (not changed)** still runs `ALTER TABLE memberships DISABLE TRIGGER`
  and `ENABLE TRIGGER`. This happens inside a transaction that is rolled back, so other tests never see
  the guard switched off. It does lock the `memberships` table until the rollback, so other tests may
  have to wait, and a deadlock is possible in theory. Neither was seen in the runs above.
- **The locks work by convention.** A new test file that commits certificates expiring within 90 days
  (or already expired) must take the expiry-job lock itself. Nothing enforces this.
- **The lock waits have limits.** More files on the same lock, or a much slower machine, make the waits
  longer. Three report-export files allow 60 s for the wait and their setup together.

## 8. Limitations

1. **The local command has not processed an event end to end.** Its refusals were tested, and the
   same worker and store code ran against the real test database. A full local run needs 0054 on the
   development database and a local password for the processor role. Neither was done.
2. **Development is behind.** The development database has 48 migrations (up to 0047); 0048–0056 are
   only on the test database.
3. **0054 and the worker belong together.** 0054 removes the old functions. No deployed code uses
   them, because integrations are not deployed.
4. **An event takes up to a few hours to dead-letter** (about 5 h 20 min of waiting, ±20 %).
   Nothing alerts anyone yet; monitoring is Stage 16.
5. **Some test-reliability risks remain.** The known causes of random failures are fixed; see
   section 7 for what is left.

**Found after this stage (2026-12-15).** The tests above inserted events by hand, so they did not show
that webhook intake (13.3) stored a different payload shape. Real enrollment webhooks would have failed.
Fixed in intake in Stage 13.6 Gate 0, with a test of the complete flow
(`tests/db/webhook-to-enrollment.test.ts`). The processor did not change in
Gate 0.

Not part of this stage: event screens, replay buttons and the clean-up command (13.6, Gates 2–5, not
started), the external API (13.7), and the Lambda, its schedules and its permissions (13.8). **No
schedule exists yet:** events are processed only when someone runs the local command.

## 9. Boundaries (during Stage 13.5)

- Test database only; the development database was only read, to count its migrations.
- No AWS commands, deployments, packages, commits or pushes.
- The Option B files are unchanged: `origin-migration.ts`, `app-stack.ts`, `infra.ts`,
  `stack.test.ts` and `DEPLOYMENT.md`. This stage did not edit the two hosting guides.

## 10. Later corrections to the processor (2026-12-15)

Stage 13.6 found that an event could stay `retrying` for ever after its integration was archived: the
worker crashed (or recorded a failure at the same moment as the archive), and the expired-lease step
put the event back to `retrying` without looking at the integration. Only events of active integrations
are claimed, so nobody ever finished it and its payload was never purged.

**Migration 0056** changed one function, `processor_claim_events`:

- Each run, before it claims anything, ends the waiting events of archived integrations as `failed` with the code
  `integration_archived`.
- The lost attempt stays recorded as `lease_expired`. On the last attempt, an archived integration's
  event becomes `failed`, not `dead_lettered`.
- The expired-lease step skips an integration that someone is changing at that moment, instead of
  waiting for it. Before, one open change could hold up every organization's queue.

`processor_process_event` and `processor_fail_event` are unchanged, and so are all permissions in
Section 4. Details and tests:
[13.6 plan](stage-13.6-implementation-plan.md), Section 13.
