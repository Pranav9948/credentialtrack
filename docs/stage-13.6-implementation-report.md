# Stage 13.6 – Event status, replay and clean-up: implementation report

| Item        | Value                                                                                                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status      | ✅ **Implemented and verified** (Gates 0 to 5). Gates 2 to 4 are in commit `c05538f`, Gate 5 in `ba2fd41`. Nothing is pushed or deployed                               |
| Date        | 2026-12-17                                                                                                                                                             |
| Commits     | `8c9e932` (0055, 0056), `56bb847` (Gate 0), `79adc33` (tests). Local only                                                                                              |
| Migrations  | 0055, 0056 and 0057. Gates 4 and 5 needed none. Next: `0058`                                                                                                           |
| Packages    | None added                                                                                                                                                             |
| AWS         | Nothing created, called or deployed                                                                                                                                    |
| More detail | [Plan](stage-13.6-implementation-plan.md), [Gate 2](stage-13.6-gate-2-proposal.md), [Gate 4](stage-13.6-gate-4-proposal.md), [design](stage-13-integrations-design.md) |

## 1. What the stage delivers

Owners and Admins can find the events of their organization, see in plain language why one failed, and replay it. Old event data
can be removed with one command.

| Gate | Result                                                                                                |
| ---- | ----------------------------------------------------------------------------------------------------- |
| 0    | Webhook intake stores the shape the processor reads. Before, no real enrollment webhook could succeed |
| 1    | Replay and archive, and replay and clean-up, are safe at the same moment (0055)                       |
| 1.5  | Events of an archived integration can no longer stay "Retrying" for ever (0056)                       |
| 2    | Read-only event service; the role check runs once per query (0057)                                    |
| 3    | Event list and detail pages                                                                           |
| 4    | Replay from the detail page                                                                           |
| 5    | Clean-up command and final checks (this report)                                                       |

## 2. Gate 5: the clean-up command

```text
npm run integrations:processor -- --cleanup
```

| File                                          | Change                                                                                |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| `src/server/integrations/processor/store.ts`  | 🆕 `cleanup()`: one call of the existing SQL function; checks and returns four counts |
| `src/server/integrations/processor/local.ts`  | 🆕 `--cleanup` option and the counts-only report                                      |
| `scripts/integrations/event-processor.mts`    | Runs the clean-up instead of the event processor                                      |
| `tests/integrations/processor-worker.test.ts` | 12 new tests without a database                                                       |
| `tests/db/retention-cleanup.test.ts` (new)    | 8 tests on real PostgreSQL                                                            |

**Rules**

- It is a mode of its own. Together with `--once`, `--loop` or any other option it is refused, and nothing runs.
- It makes **exactly one** database call. It never repeats the call by itself, also not after an error.
- Every connection is checked first. Any database role except the processor role is refused.
- It refuses production (`NODE_ENV=production`) and databases that are not on this computer, like the other modes.
- The event worker cannot call the clean-up: it gets only the three queue functions.

**Exit codes:** 0 finished, 1 failed or not confirmed, 2 wrong option, setting or database role.

### What one call removes

It works on **all organizations** and cannot be undone. The SQL function decides what is old enough; it was not changed.

| Count in the output      | What is removed                                                                          | Limit per call |
| ------------------------ | ---------------------------------------------------------------------------------------- | -------------- |
| `payloadsPurged`         | Payloads, 30 days after the event finished                                               | 5,000          |
| `eventsDeleted`          | Events, 180 days after they finished, with their attempts                                | 5,000          |
| `idempotencyKeysDeleted` | Expired idempotency keys of the external API                                             | None           |
| `secretsRetired`         | Encrypted signing secrets whose overlap time has ended. The row stays, marked as revoked | None           |

- **One call may not be enough.** If payloads or events reach 5,000, the command says that the limit was reached, that more
  records may be waiting, and which count it was. Then start it again.
- **An event can be in two counts.** If it is older than 180 days and still has its payload, the same call can first purge and then
  delete it.
- **Attempts are not counted.** They are deleted together with their event.
- A missing or invalid count is reported as an error, never as zero.

**Output.** Only the counts above, or an error code. Never a payload, secret, idempotency key, ID or database message.

```json
{
  "level": "info",
  "msg": "Retention clean-up finished",
  "payloadsPurged": 4,
  "eventsDeleted": 1,
  "idempotencyKeysDeleted": 2,
  "secretsRetired": 1
}
```

This is the output of the command test (the time is left out).

## 3. Gate 5: what was tested

All data was synthetic, in the local test database `credentialtrack_test`.

| Test                                                          | Result                                                                                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two organizations with due and younger data                   | 8 payloads, 2 events, 4 keys and 2 secrets removed. Everything younger stayed, also a third organization's active overlap. A second call removed nothing |
| The SQL function returns exactly the four reported categories | Yes                                                                                                                                                      |
| 5,001 old payloads and 5,001 expired keys                     | First call: 5,000 payloads and 5,001 keys, with the warning. Second call: the last payload                                                               |
| The same 5,001 events, now 200 days old                       | First call: 5,000 events. Second call: the last one                                                                                                      |
| **Replay at the same moment**, event of 40 and of 200 days    | The clean-up really waits. The replayed event stays, with its payload. Another old event is still removed                                                |
| The wait ends in a timeout                                    | Nothing at all is removed                                                                                                                                |
| The real command in its own process                           | One line of output, exit code 0, exact counts (example above)                                                                                            |
| The web role; `--cleanup` with `--once` or `--loop`           | Refused, exit code 2, nothing removed, no password in the output                                                                                         |

**How the command connected.** The processor role has no login, and this was not changed. The tests switch to the role for their own
connection only. The real store and the real command ran this way; a normal login as this role was **not** tested.

**Only the test database.** The test file stops if the connected database has another name. The command test checks the name
again before it starts the process.

## 4. Final checks

| Check                                              | Result                                                                                                     |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Full suite, one worker, **three consecutive runs** | ✅ **170 files, 3,231 tests passed**, each time. None failed or was skipped                                |
| TypeScript, Prettier                               | ✅ Passed                                                                                                  |
| ESLint                                             | ✅ 0 errors; the 2 older warnings in `src/server/training/progress.ts`                                     |
| Migration check (history, drift, append-only)      | ✅ Passed                                                                                                  |
| Production build with type check                   | ✅ Passed, in a temporary copy whose `src` was identical. Only difference: 2 build workers, to save memory |

### The three consecutive runs (2026-12-17)

| Run | Start    | End      | Exit code | Test files | Passed | Failed | Skipped |
| --- | -------- | -------- | --------- | ---------- | ------ | ------ | ------- |
| 1   | 13:07:43 | 13:12:36 | 0         | 170        | 3,231  | 0      | 0       |
| 2   | 13:12:36 | 13:16:55 | 0         | 170        | 3,231  | 0      | 0       |
| 3   | 13:16:55 | 13:21:42 | 0         | 170        | 3,231  | 0      | 0       |

Each run started directly after the one before. The database was healthy before and after every run and was not restarted in
between. At least 1.4 GB of memory was free. No file in the repository changed during the runs.

### Earlier full-suite attempts

These do **not** count as the three consecutive runs: an interrupted attempt lies between numbers 5 and 6.

| #   | Time         | Result                                     | Cause                                                                                                    |
| --- | ------------ | ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| 1   | 12-16, 00:15 | ✅ Passed                                  | –                                                                                                        |
| 2   | 12-16, 00:19 | ❌ 13 files did not finish; no test failed | Out of memory: test processes crashed or could not start                                                 |
| 3   | 12-16, 00:24 | ❌ 3,230 passed, 1 failed                  | The same: a separate process started by an older test crashed. 71 MB were left at the lowest point       |
| 4   | 12-16, 00:36 | ✅ Passed                                  | More memory was free: about 4.7 GB                                                                       |
| 5   | 12-16, 00:41 | ✅ Passed                                  | –                                                                                                        |
| –   | 12-16, 00:45 | Cut off, no result                         | Docker and the database were shut down at 00:47:46. Two files in progress at that moment reported errors |
| 6   | 12-17, 12:58 | ✅ Passed                                  | Same code as runs 4 and 5                                                                                |

No source or test file changed between attempt 1 and the three consecutive runs.

## 5. Databases

| Database              | State after Gate 5                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Test                  | 58 migrations. Clean-up tested here only. No test data left                                                              |
| Isolated browser copy | 58 migrations. All data and structure identical before and after. No clean-up was run                                    |
| Development           | 48 migrations. All data and structure identical before and after. No clean-up was run; the function does not exist there |
| Production            | Not accessed                                                                                                             |

Roles, logins, role memberships and role settings are also identical. The comparisons only read data.

## 6. Limitations

1. **Nothing runs automatically.** The processor and the hourly clean-up are scheduled in 13.8. Until then old data stays stored.
2. **The local command cannot log in**, because the processor role has no login. Enabling it changes a role shared by all databases
   in the container and needs an approval.
3. **The retention periods are a proposal** and need a legal check before production.
4. **More than 5,000 due events** need more than one call. 13.8 must decide how the schedule handles this.
5. **A signing secret that has expired still counts** towards the limit of two until a clean-up runs. It no longer verifies webhooks,
   but an Admin may have to revoke it by hand before the next rotation.
6. **The development database has 48 migrations**, so events, replay and clean-up cannot be used there.
7. **The full suite needs free memory** on the development computer: runs with about 0.5 to 0.7 GB left crashed.
8. From earlier gates: real password sign-in was not tested; the replay rate limit counts per server process; 17 older error pages, the
   double data loading and the unstable development server are still open (plan, Sections 13.7 and 13.8).

## 7. Open for Stage 13.7: API replay is not idempotent

The design (Section 16.3) calls the API replay "naturally idempotent (pending stays pending)". **This is not correct.** Gate 5 did not
change it.

- A repeated request for a waiting event is **refused** (`event_not_replayable`). It does not get the first answer again.
- If the event was processed and failed again in the meantime, a late retry starts a **second** replay.
- The replay-number check of Gate 4 protects only the web page, not the API.

13.7 must decide how a client can repeat a request safely, for example with an `Idempotency-Key`, and then correct the design.
