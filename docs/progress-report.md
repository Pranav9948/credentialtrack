# CredentialTrack – progress report

Updated after every stage or larger step. Plan and details: [plan to 20 December](accelerated-plan-to-2026-12-20.md).

## Status on Thursday, 2026-12-17

| Stage                                | Status                                                                                                               | Build time left |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1 to 12, 13.1 to 13.5                | ✅ Done and committed. 13.1 to 13.5 are not pushed yet                                                               | –               |
| 13.6 Event page, replay, clean-up    | ✅ Done                                                                                                              | –               |
| 13.7 External API                    | ✅ **Complete and approved**                                                                                         | –               |
| 13.8 Infrastructure code             | ✅ Code written and checked offline ([report](stage-13.8-implementation-report.md)). Committed locally, not deployed | –               |
| 13.9 Final integration check         | 📋 Next ([checklist](stage-13.9-to-16-checklists.md))                                                                | 40 minutes      |
| 14 AI assistant                      | 📋 Planned, needs a migration and two packages                                                                       | 1.5 hours       |
| 15 Reminders                         | 📋 Planned, needs a migration                                                                                        | 1 hour          |
| 16 Security and production readiness | 📋 Planned                                                                                                           | 2 hours         |
| Deployment on AWS                    | ⬜ Not started. Every step has its own approval                                                                      | not estimated   |

The [checklists for 13.9 to 16](stage-13.9-to-16-checklists.md) are ready.

Build time is Claude's own working time. Approvals, manual tests and AWS waiting time come on top.

## Latest test results

| Check                              | Result                                  |
| ---------------------------------- | --------------------------------------- |
| Full test suite, one worker        | 175 files, 3,411 tests passed, 0 failed |
| Infrastructure tests               | 80 passed (27 new)                      |
| Stage 13.7 tests                   | 159 passed                              |
| Deliberate code breaks (13.7)      | 35 of 35 noticed                        |
| Types, formatting, migration check | Pass                                    |
| Lint                               | 0 errors, 2 older warnings              |
| Production build                   | Not run today. Part of 13.9             |
| AWS                                | Nothing tested, nothing changed         |

## Decisions needed from you

| Decision                                                               | Recommendation                            | Blocks               |
| ---------------------------------------------------------------------- | ----------------------------------------- | -------------------- |
| D1: push the local commits to GitHub                                   | After your review of the outgoing commits | Safety, CI           |
| Hosting documents: review the versions without account and network ids | They are ready to read                    | Committing them      |
| D3: search method, migration and two packages for the assistant        | Full-text search; packages shown first    | 14                   |
| D4: in-app reminders from our own Lambda, n8n later; migration         | Yes                                       | 15                   |
| D5: ask AWS for SES email and Bedrock access (account owner)           | Today: the answers take time              | Real emails, real AI |
| D6: CloudWatch alarms first                                            | Yes                                       | 16                   |
| D7: content security policy without one-time codes                     | Yes                                       | 16                   |

## Blockers and risks for 20 December

| Risk                                                                                     | Level  | What helps                                                                        |
| ---------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------- |
| The commits exist only on one computer, CI has not seen them                             | High   | Push approval                                                                     |
| The Lambda limit of the AWS account must be at least 112. New accounts can start with 10 | High   | Check it first (read-only), then request a higher limit: free, but AWS needs time |
| Decisions arrive late                                                                    | High   | D3 and D4 until Friday                                                            |
| Live on AWS by the 20th                                                                  | High   | Aim for "code complete" first; deployment step by step                            |
| Real AI answers untested without Bedrock                                                 | Medium | D5 today. Until then only a test model is used                                    |
| Little free memory on this computer                                                      | Low    | One heavy process at a time                                                       |

**Forecast:** all code, tests and documents by 20 December are realistic if the decisions arrive by Friday. "Live in production" by then is
not safe to promise.
