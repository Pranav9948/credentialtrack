# Migration 0059 (AI assistant): explanation

**Status 2026-12-17: approved for and applied to `credentialtrack_test` only.** SQL: [0059_assistant.sql](../drizzle/0059_assistant.sql), identical to the reviewed
[draft](stage-14-migration-0059-draft.sql). All 26 database tests pass ([results](stage-14-test-plan.md)). No other database has it. Each further database needs its own approval.

## 1. Decisions

| Decision        | In the database                                                                                       | Outside the database                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1** Search   | Full-text search in one function. pgvector can replace its body later                                 | –                                                                                                                                                           |
| **A2** Approval | One approval per material by Owner, Admin or Coordinator. Off by default; only Owner and Admin switch | Page for staff (14.4)                                                                                                                                       |
| **A3** Packages | None needed. No extension                                                                             | `unpdf` and the Bedrock client checked: no known weaknesses found                                                                                           |
| **A4** Bedrock  | Only approved text can be found. Approving needs a confirmation, kept in the audit log                | [Privacy screening](stage-14-question-privacy.md) of every question. Bedrock gets a new sentence, never the original; titles are not sent. Built and tested |
| **A5** Limits   | 20 per person in all organizations together, 500 per organization, UTC day, under locks               | Page shows the reset in local time (14.6)                                                                                                                   |
| **A6** Log      | No field for text. Function deletes rows older than 90 days                                           | Daily run and alarm (14.3, 14.7)                                                                                                                            |

## 2. Tables

**`assistant_settings`** – the switch. `organization_id` (key), `enabled` (default false), `updated_at`. No row means off.

**`assistant_materials`** – one row is one approval, and also the job for the worker: `queued` → `reading` → `ready` or `failed`. Who and when, state, tries, worker token, error code, number of pieces.

**`assistant_chunks`** – the text in pieces: organization, material, position, page, content, and `search`, which PostgreSQL calculates from the content.

**`assistant_requests`** – log and daily count. All fields: `id`, `organization_id`, `user_id`, `asked_at`, `result`, `reason`, `source_count`, `duration_ms`, `input_tokens`, `output_tokens`, `model`.
**There is no field for a question, an answer, a quote, a title or source text.**

**`materials`** (existing) gets one unique rule on (organization, id). A foreign key needs it. Nothing else changes.

### Foreign keys (6)

| From                                           | To                    | When the target is deleted                           |
| ---------------------------------------------- | --------------------- | ---------------------------------------------------- |
| `assistant_settings.organization_id`           | `organizations`       | Deleted too                                          |
| `assistant_materials` (organization, material) | `materials`           | Deleted too. Can never point to another organization |
| `assistant_materials.approved_by_user_id`      | `users`               | Becomes empty                                        |
| `assistant_chunks` (organization, material)    | `assistant_materials` | Deleted too: no approval, no text                    |
| `assistant_requests.organization_id`           | `organizations`       | Deleted too                                          |
| `assistant_requests.user_id`                   | `users`               | Becomes empty; still counts for the organization     |

### Indexes (7, besides the keys)

| Index                                 | For                         |
| ------------------------------------- | --------------------------- |
| `assistant_chunks_position_key`       | No piece twice (unique)     |
| `assistant_chunks_search_idx`         | Full-text search (GIN)      |
| `assistant_materials_approved_by_idx` | Foreign key to the approver |
| `assistant_materials_open_idx`        | Open jobs only              |
| `assistant_requests_day_idx`          | Count for the organization  |
| `assistant_requests_user_idx`         | Count for the person        |
| `assistant_requests_asked_at_idx`     | Deletion by age             |

### Check rules (9)

| Rule                                                          | Content                                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `assistant_chunks_position`, `_page`, `_content`              | 1 to 2,000 pieces; page 1 to 5,000 or empty; 1 to 2,000 characters                      |
| `assistant_materials_attempts`, `_failure_code`, `_lifecycle` | At most 3 tries; 8 known codes; each state has exactly its own fields                   |
| `assistant_requests_result`                                   | 4 results and 13 fixed reason codes. "Answered" needs a source                          |
| `assistant_requests_numbers`, `_model`                        | No negative numbers, at most 20 sources; model name of at most 80 characters, no spaces |

## 3. Row security

On **and forced** for all four tables. Five policies:

| Policy                              | Role                  | Allows                    | Condition                                                                                               |
| ----------------------------------- | --------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------- |
| `assistant_materials_select`        | `credentialtrack_app` | Read                      | Organization of the row = organization of the session, **and** active Owner, Admin or Coordinator there |
| `rls_helper_all` on all four tables | `credentialtrack_rls` | What the role was granted | None. This role runs the functions, as for the existing tables                                          |

The app's role has no right at all on `assistant_settings`, `assistant_chunks` and `assistant_requests`. On `assistant_materials` it may read, except the worker's token. It can write nothing
directly. Because the helper role sees every organization, **each function checks the organization itself**.

### The two database roles

These roles come from [bootstrap.mts](../scripts/db/bootstrap.mts), not from this migration.

| Point                                                        | Set and checked by the bootstrap                                       | Tested on a real database                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `credentialtrack_rls` cannot log in                          | `NOLOGIN`; stops otherwise                                             | [rls-helper-role.test.ts](../tests/db/rls-helper-role.test.ts)   |
| It has no `BYPASSRLS` or other special right                 | Removed if found; stops otherwise                                      | Same file                                                        |
| `credentialtrack_app` cannot use it                          | `NOINHERIT`, and must not be a member of **any** role; stops otherwise | Same file: no member, and `SET ROLE` is refused for a real login |
| Only the migration owner may switch to `credentialtrack_rls` | `SET` without `INHERIT`                                                | –                                                                |

**Preflight.** 0059 starts with a check that only reads. It stops the whole migration if one of these points is wrong, for **both** roles:

1. A role is missing.
2. A role is superuser, can bypass row security, replicate, create roles or databases, or inherits; or `credentialtrack_rls` can log in.
3. A role is a member of any other role, also without `INHERIT` or `SET`.
4. PostgreSQL itself says that a role can become another role (`pg_has_role`).

So `credentialtrack_rls` cannot use `SET ROLE` to become another role, and `credentialtrack_app` can neither inherit nor become `credentialtrack_rls`. On the test database every point
was also read separately before the migration: all correct. The preflight was also tried with 19 wrong role settings, always undone: it stopped each time. Production was not checked.

## 4. Functions (16)

All belong to the helper role, have a fixed search path, and the right to call them was taken from everybody first. The app may call 12.

| Function                      | Who                       | What and which check                                                                                             |
| ----------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `assistant_set_enabled`       | **Owner, Admin**          | Switch on or off; audit entry                                                                                    |
| `assistant_approve_material`  | Owner, Admin, Coordinator | Available PDF, Word or PowerPoint file, with confirmation; audit entry                                           |
| `assistant_withdraw_material` | Owner, Admin, Coordinator | Takes the approval back and deletes the text; audit entry                                                        |
| `assistant_usage`             | Owner, Admin              | Totals of 30 days, without persons                                                                               |
| `assistant_status`            | Active member             | On or off, own questions left                                                                                    |
| `assistant_start_question`    | Active member             | Switch and limits; counts the question                                                                           |
| `assistant_search`            | Active member             | Gets sorted words, never the question. Own, counted, unfinished question of the last 5 minutes; at most 8 pieces |
| `assistant_finish_question`   | Active member             | Result of the own question, once                                                                                 |
| `claim_assistant_material`    | Worker                    | Takes one job; two workers never get the same one                                                                |
| `complete_assistant_material` | Worker                    | Saves the text; needs the token of the job                                                                       |
| `fail_assistant_material`     | Worker                    | Reports a problem; needs the token of the job                                                                    |
| `purge_assistant_requests`    | Worker                    | Deletes old log rows                                                                                             |
| `assistant_limits`            | Internal                  | 20, 500 and the start of the UTC day                                                                             |
| `assistant_is_on`             | Internal                  | Organization of the session, active member, switched on                                                          |
| `assistant_audit`             | Internal                  | Writes an audit entry                                                                                            |
| `assistant_mark_failed`       | Internal                  | Saves a final failure                                                                                            |

**The four worker functions refuse to run inside the session of a person.** The app sets this session for every request. Limit: code inside the app could start a
database session without a person. A separate database role would prevent that. It would add little, because the same code could also name itself any other person.

## 5. Security requirements

| Requirement                                           | Result of the review                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No text or material of another organization           | ✅ Every function for persons compares the organization with the session. Keys contain the organization                                                                                                                                                                                        |
| No unapproved or archived content for learners        | ✅ The search starts from finished approvals and checks material, program, course, module and the learner's enrollment at that moment. A file cannot be swapped after the approval                                                                                                             |
| Coordinators cannot switch the assistant on           | ✅ They can approve materials only                                                                                                                                                                                                                                                             |
| Only Owner and Admin switch on or off                 | ✅ One function can change the switch, and it accepts only these two roles                                                                                                                                                                                                                     |
| Users cannot go around row security through functions | ✅ for people who use the app. ⚠️ **Not for somebody who takes over the app server or its database password:** they could act as any person or as the worker. That is already so for the whole application. A separate database role for the worker would reduce it and needs its own approval |
| No question, answer or source text in the log         | ✅ No such field; codes from a fixed list                                                                                                                                                                                                                                                      |

Good to know: if an archived material is made available again, its approval counts again. Archiving or switching off hides the stored text; taking back the approval deletes it.

## 6. Daily limits

1. The function locks the **organization**, then the **person**. Other questions of the same organization or person wait, each lock at most 5 seconds.
2. Then it counts, in a new step that sees everything saved while it waited. The count for the person covers all organizations.
3. Below both limits it saves the new question in the **same** transaction. The locks end when that is saved.

So question 21 and question 501 are refused, however many arrive together. The order of the locks is always the same, so questions cannot block each other for ever. A transaction mode with an old
view of the data is refused. Every started question counts, also a refused one. The app must finish this step before it calls the model (14.5).

**The day is the UTC day (approved).** In Sydney it starts at 10:00, or 11:00 in summer time. Around the reset a person can ask 20 and 20 in one Sydney day.

## 7. Deletion after 90 days

`purge_assistant_requests(batch)` deletes rows older than 90 days, oldest first. A batch is 1 to 10,000 rows; other numbers are refused. Rows are chosen once and then deleted, so a call never deletes
more than its batch. Two calls at the same time skip each other's rows. It returns the number of deleted rows, so the worker can repeat until nothing is left (14.3; today it runs one batch of 5,000).

**It does not run by itself.** Until the worker runs on a schedule, nothing is deleted. With one run a day a row can live up to 91 days. Backups keep deleted rows until they expire.

## 8. Migration 0058 comes first

**Confirmed: 0058 (reminders) is the prerequisite.** Migrations run in a fixed order and 0059 was generated on top of it. 0059 uses no table, type or function of 0058. 0058 is committed locally
(`5a0fd0b`), not pushed, and applied to the test database only. The development database is at 0047 and would first need 0048 to 0058.

## 9. Going back

| Situation                         | What to do                                                                                                                                 | Lost for ever                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| Problem with the assistant        | Switch it off, or leave the setting `ASSISTANT_MODEL` empty                                                                                | Nothing                                 |
| An older app version must run     | Possible: it does not know the new tables                                                                                                  | Nothing                                 |
| The migration fails while running | PostgreSQL undoes it completely: one transaction                                                                                           | Nothing                                 |
| Remove everything                 | Backup first. Then a **new** migration: functions, then the tables (pieces before approvals), then the unique rule. Needs its own approval | Approvals, switches and the request log |

There is no automatic "undo". After a full removal the text can be made again from the files, but every material must be approved again. Files, materials and audit entries stay. 0059 itself deletes
and changes no existing row. While it runs, `materials` is locked for a short time.

## 10. Next

Open points of the tests: [test plan](stage-14-test-plan.md). If a test finds a mistake in the SQL, you see the correction first.
