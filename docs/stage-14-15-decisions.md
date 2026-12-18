# Decisions for Stages 14 and 15

Written 2026-12-17. **D4 was approved the same day and is built** ([report](stage-15-implementation-report.md)). Open: **D3**. After a "yes", the database change is written as a file, shown to
you and run on the **test database only**.

## D4 – Reminders (Stage 15). Approved and built

It is the smaller stage, needs no new package and no new AWS service account.

**What people will see in their list of messages**

| Reminder                               | Who gets it             | When                                               |
| -------------------------------------- | ----------------------- | -------------------------------------------------- |
| Certificate expires soon / has expired | The learner             | 90, 60 and 30 days before, and when it has expired |
| Cohort ends soon                       | Learners still enrolled | 14 days before the last day                        |

**Simplified on purpose**

- _Not_ "required training is not finished". That calculation lives in the app's code, not in the database. Writing it a second time would risk two
  different answers. The reminder goes to everyone whose enrollment is still active.
- Staff get no message per certificate. They already have the list of expiring certificates.
- **Days are counted in UTC.** The database has no time zone per organization; the earlier checklist assumed one. For an organization in Australia a
  reminder can therefore come some hours early or late. That does not matter for 14 to 90 days.

**Database change (migration 0058)**

| Change                                                  | Why                                                                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Two new message types                                   | `certificate_expiry`, `cohort_ending`                                                                                     |
| Two new columns in `notifications`: certificate, cohort | So that the message can open the right page, and disappears with it                                                       |
| One new column with a unique key                        | The same reminder can exist only once, also when two runs happen together                                                 |
| One new function                                        | Creates the messages for all organizations, in portions. It checks: active member, active organization, valid certificate |

No table is deleted and no existing message changes. Rights: only the app's existing database role may call the function, like the certificate
check today.

**One choice inside:** when it runs for the first time, certificates that expired long ago could create many old messages. Recommended: expired ones
only if they ended in the last 7 days.

## D3 – AI assistant (Stage 14). Recommended: yes, with full-text search

| Way to search                      | Good                                                      | Not so good                                                                        |
| ---------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **Full-text search** (recommended) | Already part of PostgreSQL. No new service, no extra cost | Finds words, not meanings: "hand washing" does not find "hygiene"                  |
| pgvector                           | Finds meanings                                            | New database image, a second AI model, every material must be converted, more time |

**First version:** PDF, Word and PowerPoint (the app does not accept plain text files, and Excel can wait). One question, one answer, with its sources. No
chat history. If nothing is found, it says so and does not ask the model.

**Database change (migration 0059)**

| New table                | Content                                                                | Protection                                                                                                                            |
| ------------------------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Text pieces of materials | Organization, material, page, text, search index                       | Row security. A learner finds only materials that the existing rule `app.learner_can_view_material` allows. Deleted with the material |
| Daily counter            | Organization, person, day, number of questions. **Never the question** | Row security. Counted in one step, so two requests at once cannot pass the limit                                                      |

**Two packages** (looked up in the public npm register today; nothing was installed)

| Package                           | For            | Licence    | Size unpacked | Notes                                                          |
| --------------------------------- | -------------- | ---------- | ------------- | -------------------------------------------------------------- |
| `unpdf` 3.1.0                     | Text from PDF  | MIT        | 2.5 MB        | No further packages. The alternative `pdfjs-dist` has 38 MB    |
| `@aws-sdk/client-bedrock-runtime` | Call the model | Apache-2.0 | 0.9 MB        | Same family as the AWS packages we use. Version to match those |

**Recommended limits:** 20 questions per person and day, answers of at most about 500 words. A cost limit for the AWS account is yours to set.

**What cannot be finished by the 20th without Bedrock access (D5):** judging real answers. Until then a test model proves the rules, rights and
limits, but not the quality of the answers.

> [!IMPORTANT]
> The text of the materials is sent to the model in Bedrock. Please confirm that your organization may do this with its training materials.

## Short answer is enough

- "D3 yes, full-text search, both packages, 20 questions a day"
