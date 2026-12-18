# Stage 14.5: the answer engine of the AI assistant

Built and tested on 2026-12-18, on this computer only, against the test database `credentialtrack_test`. The model is a fake test model; Amazon Bedrock was not called. Nothing is committed, pushed or deployed. **Waits for review before Stage 14.6.**

## What it does

One question from one person in one organization:

1. **Input check.** Input that is not text, is empty or is far too long (over 600 characters) is turned away before it is counted.
2. **No model configured** (`ASSISTANT_MODEL` empty, the default): the answer is "unavailable" and nothing is counted. Wrong settings are logged by error type only.
3. **Counting** (`app.assistant_start_question`): checks the on/off switch, the membership and both daily limits, then records the question. This step runs in its own short READ COMMITTED transaction, and that transaction is committed **before** the model is asked. So the question stays counted whatever happens later, and the limit locks are never held while the model works.
4. **Fixed rules on the question:** privacy screening, medical advice, patient details, certificates. A refused question is counted, and the model is never asked.
5. **Search** (`app.assistant_search`), with sorted search words only, never the sentence. The database returns only pieces of approved material that has been read and is available, and that this person may open (staff: every program; learners: only their own enrolments). The app checks every row a second time: a join to `materials` with the organization filter written out, and the read rules of `materials` applied again.
6. **Nothing found:** "not found", and the model is not asked.
7. **Second privacy step:** the question is rebuilt from grammar words plus words copied from the approved text. Only this rebuilt sentence and the approved text, named S1, S2 and so on, go to the model. Titles, IDs, names and the original question are never sent.
8. **The answer is checked:** every statement needs an exact quote from its own source, and every number in a statement must appear in its quote. One wrong statement rejects the whole answer, and the person sees "not found". Then come the fixed rules on the answer (no certificate claims, no medical advice).
9. **Sources come from the database rows**, never from the model: material ID, the current title and the page.
10. **Saving the result** (`app.assistant_finish_question`): codes and numbers only.

## Files

| File                                                                      | What                                                                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [src/server/assistant/ask.ts](../src/server/assistant/ask.ts)             | **New.** Database question store, `askAssistant()`, `getAssistantStatus()` (questions left, UTC reset) |
| [tests/db/assistant-engine.test.ts](../tests/db/assistant-engine.test.ts) | **New.** 50 tests on the real test database                                                            |

Already in place from earlier work and used unchanged: `answer.ts`, `model.ts`, `test-model.ts`, `quotes.ts`, `privacy.ts`, `rules.ts`, `config.ts`, `bedrock-model.ts`. Migration 0059 is unchanged (checksum `6ac793a8…681e`). There is no new migration and no new package.

## Tests (all on `credentialtrack_test`, synthetic data, fake model)

| Area                  | What is shown                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Off by default        | No settings row means off. Switched off: "disabled", nothing counted, model not asked. No model configured: "unavailable", nothing counted                                                                                                                                                                                                                                       |
| Source accuracy       | The quotes stand in the approved text. The source shows the right material, the current title (also after a rename) and the page. An invented source, an invented quote, a changed number, or one bad statement among good ones each reject the whole answer                                                                                                                     |
| Unauthorized material | A learner gets nothing from a program they are not enrolled in, a learner without an enrolment or with a withdrawn one gets nothing, and archived material, material whose reading failed, and material of an archived course are never used, not even for staff. A withdrawn approval takes effect at once                                                                      |
| Tenant isolation      | A person in two organizations sees only the material of the organization they ask in. A forged actor (an organization the person is not a member of) is refused by the database. A question ID cannot be searched or finished by another person or organization. Query inspection proves that the app's own organization filter is present                                       |
| Unsupported questions | Diagnosis, treatment, certificate and person questions, and markup, are refused, counted, and never sent. The whole sensitive test set (about 60 questions) is refused or not found, and the model is never asked                                                                                                                                                                |
| Privacy screening     | The model gets the rebuilt sentence. Filler words ("hello", "please", "me") are left out and listed. No text is saved in the database. The log table has only code, number and ID columns                                                                                                                                                                                        |
| Rate limits           | 20 per person, and refused questions count too. The person limit is global, so questions in another organization count. Only the UTC day counts. 500 per organization. **30 questions at once from one person in two organizations: exactly 20 start. 12 at once with 3 left for the organization: exactly 3 start**                                                             |
| Logging               | Every engine test checks that no log line holds the question, the answer, the source text or a title. Errors are logged by type only, even a made-up error name                                                                                                                                                                                                                  |
| Failure handling      | Model error, timeout, reply in the wrong form, model refusal, a real database error in the search, a result that cannot be saved (the answer is still shown and the question stays counted), the database not reachable, and a held limit lock (ends after 5 s as "unavailable", nothing counted). The question is counted before the model works, and no lock is held meanwhile |

## Results

| Check                                   | Result                                                              |
| --------------------------------------- | ------------------------------------------------------------------- |
| New engine tests                        | 50 of 50                                                            |
| All assistant test files (run twice)    | 10 files, 348 of 348 both times                                     |
| Full suite, one worker                  | **189 files, 3,837 passed, 0 failed, 0 skipped**                    |
| Deliberate code breaks                  | 25 of 26 caught, all undone (see below)                             |
| TypeScript, formatting, migration check | Pass                                                                |
| Lint                                    | 0 errors, the 2 older warnings in `src/server/training/progress.ts` |
| Production build                        | Pass (temporary `cpus: 4`, config restored and checked)             |
| Database security fingerprint           | 12 of 12 unchanged                                                  |
| Leftover test data                      | None                                                                |

### Deliberate code breaks

Caught: the app's organization filter (removed, or present but useless), the wrong transaction kind, limit results treated as "ok", user and organization limits mixed up, a failed save ignored, an empty question counted, counting without a model, the original question sent to the model, titles sent to the model, question rules / privacy screen / quote check / answer rules skipped, model and search error text logged, the question logged, the timeout saved under the wrong code, the timeout ignored, a model refusal hidden, sources taken from the wrong piece, numbers not checked, quotes accepted from another source, certificate claims allowed in answers, and the test model allowed in production.

Not caught, on purpose: "take the title from the search function instead of the materials table". Both read the current title from the same table, so the result is identical. It is not a gap.

## Limits

- The test model only repeats sentences. It checks the app, never the quality of real answers. Real Bedrock answers need the Stage 14.9 check on AWS.
- Privacy screening lowers the risk but **does not guarantee privacy**. Keyword rules and the rebuilt sentence can miss things. It refuses when it is unsure.
- PostgreSQL itself may write query parameters (the sorted search words) into its own server log when a statement fails, depending on the database log settings. The app's logs never hold them. Stage 16 should check the database log settings on AWS.
- A question refused by the input check (empty, not text, over 600 characters) is not counted, because it never reaches the counting step. Every question that is counted stays counted.
- There is no page yet (Stage 14.6). The route of 14.6 must check the organization first (`requireOrgPermission(slug, "org:view")`). The database checks the membership again.
- The "rejected" status of materials is still deferred, as you decided.
