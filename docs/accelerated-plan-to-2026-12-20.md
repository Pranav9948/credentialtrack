# Accelerated plan to 20 December 2026

|             |                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| Written     | 2026-12-17, execution details added the same day. Daily status: [progress report](progress-report.md) |
| Covers      | Stages 13.8, 13.9, 14, 15, 16 and the final deployment                                                |
| Not changed | Scope and approval gates of the hosting checklist (kept locally), Sections 4–6                        |

## 1. Can it be done by 20 December?

| Goal                                                                       | Realistic?                                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| All code, tests and documents for 13.8 to 16, checked locally              | **Yes, but tight.** Only if the decisions in Section 5 come quickly |
| The app and the integrations live on AWS                                   | **Possible, at risk.** Many approvals must follow each other        |
| Everything live: real emails, n8n, monitoring, restore test, Option B soak | **No, not safely.** AWS and other people set the time               |

**Recommendation:** aim for "code complete and checked" on 19 December and a first deployment on 20 December. Let the items in
Section 6 follow afterwards.

**About the times below.** "Build time" is an estimate of Claude's own working time, including test runs. Reviews, approvals, AWS
waiting time and manual tests are done by people and are **not** included. They decide the real date.

## 2. Schedule

| Day        | Critical path                                                             | At the same time                                                      |
| ---------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| **Thu 17** | 13.7 review. Decisions D1 to D6. Commit and push once approved            | Start the slow outside steps: SES, Bedrock form, n8n licence question |
| **Fri 18** | 13.8 infrastructure code, 13.9 final checks. Stage 14 migration review    | Stage 16 code: content security policy, client address, audit list    |
| **Sat 19** | Stage 14 and Stage 15 built and checked. Stage 16 review. **Code freeze** | Runbooks, cost table, read-only check of the AWS account              |
| **Sun 20** | Deployment gates A to G, live checks                                      | Manual tests with every role                                          |

Critical path: **13.7 → 13.8 → 13.9 → code freeze → deployment**. Stages 14, 15 and 16 do not need 13.8. They do need a code freeze before
the final review.

## 3. Stages

### 13.8 – Infrastructure code (no deployment)

Full plan: [Stage 13.8 implementation plan](stage-13.8-implementation-plan.md).

| Item            | Content                                                                                                                                      |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Must have**   | Own stack: API Gateway, authorizer, webhook, API and processor Lambdas, two schedules, DynamoDB table, KMS key and endpoint, three passwords |
| **Can wait**    | Cognito clean-up worker, own domain name, second zone for the endpoint, password rotation                                                    |
| Depends on      | 13.7                                                                                                                                         |
| Files and tasks | New files only, plus one fix in the processor's database code (same weakness as finding M1 of the 13.7 review)                               |
| Tests           | Templates checked offline; App and Auth stacks must stay identical; Lambda entry tests; bundling                                             |
| Approval        | The separate stack (D2). Later: one small change in the App stack, role logins, costs, deployment                                            |
| Build time      | About 1 hour                                                                                                                                 |

### 13.9 – Final integration check

| Item             | Content                                                                                                                          |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Must have**    | One test of the whole path: signed webhook → stored event → processor → enrollment → visible through the API. Operations runbook |
| **Can wait**     | Load test, example clients in other languages                                                                                    |
| Depends on       | 13.8                                                                                                                             |
| Files and tasks  | One new database test, runbook, 13.7 and 13.8 reports, [integrator guide](integrator-guide.md) (written)                         |
| Tests            | Full suite, production build, lint, types, migration check, secret scan                                                          |
| Approval         | Commit and push                                                                                                                  |
| Build time       | About 40 minutes, mostly test runs                                                                                               |
| Open with people | Legal check of the retention periods (30 and 180 days)                                                                           |

### 14 – AI training assistant

| Item             | Content                                                                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Must have**    | Questions about the materials of the person's own courses. Every answer names its sources. No source: no answer. No patient data, diagnosis or treatment advice. Daily limit per person. Text removed with the material       |
| **Can wait**     | Search by meaning (pgvector), chat history, images and videos as sources, Excel files, streaming answers, feedback buttons, Bedrock Guardrails                                                                                |
| Depends on       | Existing materials and roles. Not on 13.8                                                                                                                                                                                     |
| Files and tasks  | `src/server/assistant/`: text reading, search, rules, model adapter (Bedrock and a fake). One page under `org/[slug]/assistant`. One migration: text pieces and daily counters with row security                              |
| Tests            | Another organization's or an unassigned course's text is never found; removed material disappears; refusal set; hidden instructions inside a material; invented sources are rejected; no question text in logs; browser check |
| Approval         | **Migration. Search method (D3). Packages:** one to read PDF, and the AWS Bedrock client. Bedrock access and a cost limit                                                                                                     |
| Build time       | About 1.5 hours                                                                                                                                                                                                               |
| Open with people | Bedrock needs a one-time use-case form for Anthropic models; the model must be available for the Sydney region. Real answers can only be judged with the real model                                                           |

**Findings:** the database image (`postgres:17-alpine`) has **no pgvector**. Built-in full-text search needs no new image or service. It finds
words, not meanings. Word and PowerPoint text can be read with a package that is already installed (`fflate`); only **PDF** needs a new one.

### 15 – Automation and reminders

| Item             | Content                                                                                                                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Must have**    | In-app reminders from our own daily Lambda: certificate expires in 90, 60, 30 days or has expired; a cohort ends soon and required training is not finished. Each reminder is sent once      |
| **Can wait**     | Email, n8n and its workflows, scheduled reports, outgoing webhooks                                                                                                                           |
| Depends on       | Nothing new. The expiry Lambda, its database function and the notification table exist                                                                                                       |
| Files and tasks  | One migration: new message types, and a function that creates the messages. Daily schedule (new infrastructure code). Texts and links in the notification list                               |
| Tests            | Two runs create no second message; only members of the organization; revoked certificates are skipped; time zone edge cases                                                                  |
| Approval         | **Migration**, and the choice D4                                                                                                                                                             |
| Build time       | About 1 hour                                                                                                                                                                                 |
| Open with people | **n8n licence:** "internal business purposes" may not cover several customer organizations; ask n8n in writing. **Email:** AWS decides on SES. The API returns no names or emails on purpose |

### 16 – Security and production readiness

| Item             | Content                                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Must have**    | Stricter content security policy (D7), true client address for rate limits, security review of the new stages, CloudWatch alarms as code, runbooks for incident and recovery, dependency and secret scan |
| **Can wait**     | Sentry, Datadog, CloudTrail, audit action list in the database, shorter sign-out window, forced MFA                                                                                                      |
| Depends on       | The review needs 14 and 15 finished. The rest can start now                                                                                                                                              |
| Files and tasks  | `next.config.ts`, `src/server/rate-limit.ts`, new alarm stack file, `docs/` runbooks                                                                                                                     |
| Tests            | All pages and forms work under the new policy (browser); a forged address header changes nothing; cross-tenant tests; production build                                                                   |
| Approval         | Content security policy (D7). CloudFront must forward the true address: this touches the App stack, so after Option B. Alarm receivers. MFA                                                              |
| Build time       | About 2 hours                                                                                                                                                                                            |
| Open with people | Restore test and live alarms need AWS                                                                                                                                                                    |

**Finding:** the planned policy with a one-time code per page ("nonce") does **not** work with this app's pre-rendered pages. The Next.js
documentation says so. See D7.

### Final deployment

Order and gates A to N: hosting checklist, Section 6. Every deployment is its own approval. Database migrations 0048 to the newest run
once, before the web service uses the new image. Option B stays independent.

## 4. What can start now without any approval

1. Integrator guide for the external API.
2. The [plan for 13.8](stage-13.8-implementation-plan.md) (written). Its code starts after the approval of 13.7.
3. Stage 14 design, refusal test set and prompts.
4. Stage 16: design and tests for the content security policy and the client address.
5. Runbook drafts.

## 5. Decisions needed

| #      | Decision                                                                                                                                                                                                      | Recommendation                                                                      | Needed by |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------- |
| **D1** | Push the local commits (committed on 2026-12-17, Option B code in its own commit)                                                                                                                             | Yes. It exists only on one computer, and CI has not seen it                         | Thu 17    |
| **D2** | Infrastructure for 13.8 as a separate stack with its own start file. No Option B file changes                                                                                                                 | Yes. See the [plan](stage-13.8-implementation-plan.md), Section 1                   | Thu 17    |
| **D3** | Search for the assistant: full-text search or pgvector                                                                                                                                                        | Full-text search now, pgvector later if needed                                      | Fri 18    |
| **D4** | Reminders: app Lambda now and n8n later, or n8n now                                                                                                                                                           | App Lambda now                                                                      | Fri 18    |
| **D5** | Start SES production access and the Bedrock form (done by the account owner)                                                                                                                                  | Today. AWS names 24 hours for a first SES answer, and reports of longer waits exist | Thu 17    |
| **D6** | Monitoring for the first release                                                                                                                                                                              | CloudWatch alarms first; Sentry and Datadog after the release                       | Fri 18    |
| **D7** | Content security policy: (a) allow only our own address for everything, inline scripts stay allowed; (b) a one-time code per page, but then all pages lose pre-rendering; (c) an experimental Next.js feature | (a) now. It blocks foreign scripts and connections without slowing the app          | Fri 18    |

## 6. Not realistic by 20 December

| Item                                | Why                                                             |
| ----------------------------------- | --------------------------------------------------------------- |
| Option B, all three deployments     | Needs a soak period (e.g. 24 hours) between deployments 2 and 3 |
| Real emails                         | AWS decides on SES access; a sending domain is needed           |
| n8n on AWS                          | Licence answer, hosting design and costs are open               |
| Datadog                             | Account, agent and costs are open                               |
| Legal check of retention and AI use | Needs a person with legal knowledge                             |

## 7. Rules that stay

- No stage is called complete before all its acceptance criteria pass.
- Every migration, role change, package and AWS change is approved on its own.
- One memory-heavy process at a time. Full suites run with one worker.
- If time runs out, scope moves to a later release. Security checks do not.

## 8. Sources

- [n8n licence FAQ](https://docs.n8n.io/n8n-community-license/community-license/license-faq) and a
  [community answer about multi-tenant use](https://community.n8n.io/t/sustainable-use-license-clarification-regarding-use-as-an-integration-backend/305902) (not an official ruling)
- [SES production access](https://docs.aws.amazon.com/console/ses/sandbox) and the [AWS FAQ](https://repost.aws/knowledge-center/ses-production-access-request-faq)
- [Bedrock model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)
