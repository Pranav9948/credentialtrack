# Stage 14 – AI training assistant: plan

Written 2026-12-17. A1 to A6 **approved** the same day as recommended. **14.1: design review finished, final SQL ready.** Built: parts of 14.3, 14.5 and 14.7 that need no database. **14.2, 14.3 and 14.4 accepted. 14.5 (answer engine) accepted ([report](stage-14.5-implementation-report.md)). 14.6 (learner page) accepted ([report](stage-14.6-implementation-report.md)). 14.7 (Bedrock and AWS code, simulated) accepted ([report](stage-14.7-implementation-report.md)); its CDK stack was not written (no infrastructure changes allowed). 14.8 final local check done, waiting for your review ([report](stage-14.8-verification-report.md)).** Migration 0059 is on the test database only ([explanation](stage-14-migration-0059.md), [results](stage-14-test-plan.md)). 🔒 = needs your approval first. ☁️ = needs real AWS.

**Goal:** a learner asks a question about the training material of their own courses. The assistant answers only from material that staff have
approved, names its sources, and says so clearly when it finds nothing.

## 1. How it works

1. Staff approve a material for the assistant.
2. A worker reads its text and saves it in short pieces, with the page number.
3. A learner asks. The **database** finds fitting pieces, only from approved materials this person may open.
4. Nothing found: the assistant says so. The model is not asked.
5. Otherwise the app checks every word of the question. Then it builds a new sentence from grammar words and words of the approved text. The model gets this sentence and the pieces, never the question, and must give an exact quote for every statement.
6. The app checks every quote against the pieces. A statement without a real quote is never shown.

## 2. Technologies

| You named            | Plan                                                                                                 |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| Amazon Bedrock       | Yes, for the answers. On this computer a test model without network replaces it                      |
| AWS Lambda           | Yes: a worker that reads the text of materials                                                       |
| Amazon S3            | Yes: the existing storage of materials. No new bucket                                                |
| PostgreSQL, pgvector | PostgreSQL yes. **Recommended: its full-text search first, pgvector later** (Section 5, A1)          |
| TypeScript           | Yes                                                                                                  |
| Secrets Manager      | Yes, for the existing database password. Bedrock needs no key: access comes from the role of the app |

## 3. Safety requirements

| Requirement                      | How it is enforced                                                                                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Only approved material           | Off until an Owner or Admin switches the assistant on, and each material needs its own approval. A changed or archived material is out at once                                                                                                 |
| No material of others            | The existing rule for opening a material decides, in the database. Not the app, not the model                                                                                                                                                  |
| Not found                        | A fixed sentence. The model is not asked                                                                                                                                                                                                       |
| No invented sources              | Each quote must stand word for word in a piece that was found. The link is made by the app, never by the model                                                                                                                                 |
| No diagnosis or treatment        | Checked before the model (fixed rules), by the model (instruction) and after it. Refused with a fixed text                                                                                                                                     |
| No patient data                  | Clear note on the page. [Privacy screening](stage-14-question-privacy.md): patterns, then every word must be known. The original question is never sent. Otherwise the question is refused before anything is sent. Questions are never stored |
| No unsupported credential claims | It never says who holds, gets or loses a certificate. It points to the pages "My certificates" and "My progress"                                                                                                                               |
| Orders hidden in a material      | Material is passed as data. The assistant has no tools and can change nothing                                                                                                                                                                  |
| Safe log                         | Saved: person, organization, time, result, number of sources, duration, size, model. **Never** question, answer or material text                                                                                                               |

> [!WARNING]
> No rule set catches everything. A quote proves that the text exists, not that it was understood correctly. Patient details in free text cannot always
> be recognized. Real answers must be judged by a person with medical training before learners use it.

## 4. Stages

| Stage    | Content                                                                                                                                                                                    | Finished when                                                                                | Approval            | Build time |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | ------------------- | ---------- |
| **14.1** | **Decisions and design.** Answers to Section 5; exact SQL of migration 0059 shown to you                                                                                                   | You have approved the SQL                                                                    | 🔒 A1–A6            | 10 min     |
| **14.2** | **Database.** Approval of materials, text pieces with search index, reading jobs, daily counter, request log. Row security on every table                                                  | Tests with two organizations pass: no foreign, unapproved or archived text is found          | 🔒 Migration (test) | 15 min     |
| **14.3** | **Reading text.** Worker for PDF, Word and PowerPoint with limits for size, pages and time. Deletes all log rows older than 90 days, repeated until none is left. Local command and Lambda | Good, broken, huge and empty files end in a clear state; an upload is never blocked          | 🔒 Package `unpdf`  | 20 min     |
| **14.4** | **Approval page for staff.** Switch for the organization, approval per material, state of the reading ("ready", "no text found", "failed")                                                 | Only the right roles can approve; everything is in the audit log                             | –                   | 10 min     |
| **14.5** | **Answer engine** with the test model: search, rules, check of quotes, daily limit, log. Titles of materials are not sent to the model; the count is saved before the model is called      | Refusal set passes; invented quotes are rejected; two requests at once cannot pass the limit | –                   | 20 min     |
| **14.6** | **Page for learners.** Question, answer, sources as links, clear note, all error texts, questions left and the reset in local time                                                         | Browser check: phone, dark mode, keyboard, screen reader names                               | –                   | 10 min     |
| **14.7** | **Bedrock and infrastructure code.** Adapter with time limit and cost limit; own small stack for the worker with daily schedule and alarm, checked offline                                 | Tests with a simulated Bedrock pass. In production the test model is refused                 | 🔒 Bedrock package  | 15 min     |
| **14.8** | **Final local check.** Whole path, security review, full suite, production build, guides, report                                                                                           | Everything green; report written. **Stage 14 is complete on this computer**                  | 🔒 Commit, push     | 20 min     |
| **14.9** | ☁️ **On AWS.** Deployment, then a fixed set of questions with the real model, judged by a person                                                                                           | The person signs off the answers. Only then is it switched on for learners                   | 🔒 AWS, costs, D5   | –          |

Together about **2 hours** of Claude's own working time for 14.1 to 14.8. Your reviews come on top.

Order: 14.1 → 14.2 → 14.3 and 14.5 → 14.4 and 14.6 → 14.7 → 14.8.

**Before 14.2:** the reminders (migration 0058) must be committed first. 0059 builds on it, and migrations have a fixed order.

## 5. Decisions needed (14.1)

| #      | Question                              | Recommendation                                                                                                                                                                                                              |
| ------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1** | Search: full-text or pgvector?        | **Full-text now.** No new database image, second model or network endpoint. Weak point: it finds words, not meanings ("hand washing" does not find "hygiene"). The search is one function, so pgvector can replace it later |
| **A2** | What is "approved material"?          | Owner, Admin or Coordinator approves **each material**. The assistant is off for an organization until an Owner or Admin switches it on                                                                                     |
| **A3** | Packages                              | `unpdf` (text from PDF, MIT) and `@aws-sdk/client-bedrock-runtime` (Apache-2.0). Word and PowerPoint need no new one                                                                                                        |
| **A4** | May material text be sent to Bedrock? | **Approved with a condition:** approved text and a screened question only, never the raw question                                                                                                                           |
| **A5** | Limits                                | 20 questions per person and day (in all organizations together), 500 per organization and day, answers up to about 300 words                                                                                                |
| **A6** | How long is the request log kept?     | 90 days. It holds no texts                                                                                                                                                                                                  |

**Model (checked on 2026-12-17):** Claude Haiku 5.5 with the profile `au.anthropic.claude-haiku-5-5`. AWS documents that requests from Sydney are then processed in
Sydney and Melbourne only ([model page](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html)). The code refuses every profile that does not start with `au.`. Before live use: check the profile's regions in the
real account, and the price.

**Not in this version:** chat history, pictures and videos as sources, scanned PDFs (no text inside), Excel, answers to staff questions about learners.

## 6. Costs on AWS ☁️

Bedrock charges for each question, by the amount of text. The worker runs only when a material is approved. No service with a fixed monthly price is added.
Prices are checked before the deployment.

## 7. From Stage 14 to the finished application

| Step                                  | Content                                                              | State                                   |
| ------------------------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| **15.1** Reminders                    | Certificate expiry, end of a cohort                                  | ✅ Built, committed locally, not pushed |
| **15.2** Overdue training 🔒          | Message when the cohort has ended and the enrollment is still active | Waits for your decision                 |
| **15.3** After the release            | n8n, email, scheduled reports. Blocked by licence, SES and costs     | Later                                   |
| **16.1** Protection in the browser 🔒 | Stricter content security policy (D7)                                | Open                                    |
| **16.2** Packages and secrets 🔒      | Update `convex`, check all packages, scan the whole Git history      | Open                                    |
| **16.3** Alarms as code               | CloudWatch alarms (D6), offline                                      | Open                                    |
| **16.4** Security review              | Rights, organizations, files, the assistant                          | After 14 and 15                         |
| **16.5** Runbooks, final acceptance   | Incident and recovery guides; whole application tested once more     | Last                                    |

**After 14.8, 15.2 and 16.5 the application is complete in code and tested on this computer.** It is not live then. The deployment is a separate phase with its own
approvals: Stages 13, 14 and 15 on AWS, real sign-in, real emails, restore test.

**Until 20 December:** the code is realistic if the answers to Section 5 arrive on 18 December. "Live on AWS" by then is not safe to promise.
