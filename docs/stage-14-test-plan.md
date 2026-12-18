# Stage 14: test plan for migration 0059 and the privacy screening

**Status 2026-12-18.** Part 1 and Part 2 pass. Full suite with 0059: **3,676 passed, 0 failed, 0 skipped**. Production build: passed with 4 workers, out of memory with the normal setting. (Stage 14.2 numbers. The latest results of all of Stage 14 are in the [Stage 14.8 verification report](stage-14.8-verification-report.md).)

## Part 1: without a database (done)

[privacy.test.ts](../tests/assistant/privacy.test.ts) and [answering.test.ts](../tests/assistant/answering.test.ts)

| Requirement                        | Test                                                                                                                                | Result |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Refusal of sensitive questions     | 58 [realistic questions](../tests/assistant/sensitive-questions.ts) and 23 tricks (hidden characters, other alphabets, dates, keys) | ✅     |
| Original question not sent         | The request to Bedrock holds the new sentence only; 20,000 random mixes                                                             | ✅     |
| No question or answer text in logs | A marker word in the question, then every step fails once. It must not appear in log, console or saved result                       | ✅     |
| Shared logger                      | Failed query without a database code: parameters are hidden                                                                         | ✅     |

## Part 2: with the test database (27 of 27 passed)

[assistant.test.ts](../tests/db/assistant.test.ts): 27 tests, two organizations, all data invented.

| Requirement                          | Test                                                                                                                                         |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Two organizations, separate material | Each person finds only the own material. All functions are called with the ids of the other organization, under both sessions                |
| Unapproved and archived material     | Not approved, not confirmed, approval taken back, archived material, course and program                                                      |
| Learners                             | Enrolled, not enrolled, other program, enrollment withdrawn                                                                                  |
| Coordinators                         | May approve; switching on **and** off is refused. Owner and Admin can, with audit entry                                                      |
| Global limit of 20                   | 12 + 7 + 1 questions in two organizations, then refused in both                                                                              |
| Simultaneous questions               | 60 at once by one person in two organizations: exactly 20. 50 at once by five persons with 3 left: exactly 3                                 |
| Waiting and old data                 | A blocked question ends after 5 seconds; a transaction with an old view is refused                                                           |
| UTC day                              | A question one microsecond before midnight does not count for today                                                                          |
| Sensitive questions, whole path      | All 58: never sent. Then the whole log and audit log of the organization are searched for words of the questions, the answer and the text    |
| Log fields                           | Exact list of fields; free text is refused                                                                                                   |
| Roles                                | Attributes and memberships; a real login of the app tries `SET ROLE`                                                                         |
| Functions                            | Exact list of 16; who may call them; worker functions refused for Owner, Admin, Coordinator and learner; internal ones refused for everybody |
| Tables                               | Row security forced; direct reading and writing refused                                                                                      |
| 90 days                              | Batches of 2; exactly 90 days stays                                                                                                          |
| PostgreSQL server log                | Settings do not log statements or parameters                                                                                                 |

## Results of Stage 14.2

Only on `credentialtrack_test`. The model was a test double; real AI was off.

| Run | Passed | Failed | Cause and correction                                                        |
| --- | ------ | ------ | --------------------------------------------------------------------------- |
| 1   | 9      | 17     | Test data: course position up to 1,000,000, allowed is 9,999. Now below 900 |
| 2   | 25     | 1      | Test data: withdrawn enrollment without date, reason and note. Added        |
| 3   | 25     | 1      | Test data: the reason "other" does not exist. Now "staff"                   |
| 4   | **26** | **0**  | –                                                                           |

No SQL and no expected result was changed.

**Existing tests** (roles, schema, materials, row security, and the assistant tests without a database): 238 passed, 2 failed. Both failures are in
[schema-integrity.test.ts](../tests/db/schema-integrity.test.ts): its two fixed lists did not contain the four new tables. Corrected after your approval; all 7 tests of the file pass.

## Security removed on purpose

Only on `credentialtrack_test`. 68 breaks were made inside a transaction that was undone. 5 needed real simultaneous connections: there the original function was saved and put back.
Role attributes and memberships belong to the whole server, so they were only ever changed inside the undone transaction.

| Group                                        | Breaks | Caught by a test |
| -------------------------------------------- | ------ | ---------------- |
| Row security and policies                    | 14     | 13               |
| Grants, owner and search path of functions   | 10     | 10               |
| Roles and memberships                        | 7      | 7                |
| Checks inside the functions                  | 34     | 32               |
| Rules of the log table                       | 3      | 3                |
| Locks, waiting time, old data (simultaneous) | 5      | 5                |
| **Total**                                    | **73** | **70**           |

Also, the preflight was run alone against 19 wrong role settings. It stopped each time, and passed with the correct roles.

### The three breaks that no test caught

| Break: "organization of the row or call = organization of the session" removed | In                                  |
| ------------------------------------------------------------------------------ | ----------------------------------- |
| Reading approvals                                                              | Policy `assistant_materials_select` |
| Asking and searching                                                           | `assistant_is_on`                   |
| Switching on and off                                                           | `assistant_set_enabled`             |

**Why no test failed:** there are two checks in a row, the organization of the session and the role in that organization. In the tests, the person is never a staff member of the other
organization. So the second check still refused, and the missing first check was not noticed.

**Why the original SQL is right:** tried directly with one person who is owner of both organizations, in a session of A, with the ids of B.

| Action                              | Original SQL    | Organization check removed |
| ----------------------------------- | --------------- | -------------------------- |
| Read approvals of B                 | 0 rows          | 1 row                      |
| Start a question in B               | "disabled"      | accepted                   |
| Switch the assistant of B off       | refused (42501) | accepted                   |
| Approve or withdraw a material of B | refused (42501) | accepted                   |
| Status or usage of B                | 0 rows          | 1 row                      |

The session check works in each case. Only a person who belongs to both organizations could ever notice the difference, and that person has the role in both. **Closed on 2026-12-18:** a new test uses such a person. With it, all three breaks are caught.

## Corrected on 2026-12-18 (tests only)

1. New test: one person owns both organizations and works in the session of A. Reading approvals, asking, and switching on or off in B give nothing or are refused.
2. The test with 50 questions at once now starts with 3 questions left instead of 10. Before, that was the same as the number of connections. So it can no longer pass easily by luck when the lock is missing.
3. The staged migration test now expects the stage that ends after 0058.
