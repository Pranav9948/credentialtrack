# CredentialTrack – progress report

Updated after every stage or larger step. Plan and details: [plan to 20 December](accelerated-plan-to-2026-12-20.md).

## Status on Thursday, 2026-12-17

| Stage                                | Status                                                                                                                                                           | Build time left |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1 to 12, 13.1 to 13.5                | ✅ Done, pushed to GitHub                                                                                                                                        | –               |
| 13.6 Event page, replay, clean-up    | ✅ Done                                                                                                                                                          | –               |
| 13.7 External API                    | ✅ **Complete and approved**                                                                                                                                     | –               |
| 13.8 Infrastructure code             | ✅ Code written, checked offline and pushed ([report](stage-13.8-implementation-report.md)). Not deployed                                                        | –               |
| 13.9 Final integration check         | ✅ Local part done ([report](stage-13.9-implementation-report.md)), committed locally (`9896c78`), not pushed yet. ☁️ Verification on AWS and deployment pending | –               |
| 14 AI assistant                      | 📋 Waits for D3 ([decision paper](stage-14-15-decisions.md), [preparation](stage-14-16-preparation.md))                                                          | 1.5 hours       |
| 15 Reminders                         | ✅ Built and tested locally ([report](stage-15-implementation-report.md)). Not committed, not deployed                                                           | –               |
| 16 Security and production readiness | 📋 Prepared ([facts and proposals](stage-14-16-preparation.md))                                                                                                  | 2 hours         |
| Deployment on AWS                    | ⬜ Not started. Every step has its own approval                                                                                                                  | not estimated   |

The [checklists for 13.9 to 16](stage-13.9-to-16-checklists.md) are ready.

Build time is Claude's own working time. Approvals, manual tests and AWS waiting time come on top.

## Latest test results

| Check                              | Result                                                                                          |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| Full test suite, one worker        | ✅ 179 files, 3,478 tests, 0 failed (with Stage 15)                                             |
| Stage 15 tests                     | 62 passed (41 with the database)                                                                |
| Infrastructure tests               | 85 passed (5 new)                                                                               |
| Stage 13.7 tests                   | 159 passed                                                                                      |
| Deliberate code breaks (13.7)      | 35 of 35 noticed                                                                                |
| Types, formatting, migration check | Pass                                                                                            |
| Lint                               | 0 errors, 2 older warnings                                                                      |
| Production build                   | Passed for the pushed commit (GitHub) and on this computer for the current files, with Stage 15 |
| Stage 13.9 in the browser          | 85 checks passed, after correcting a fault in both secret rotations                             |
| Integrator guide, real answers     | 47 checks passed; guide corrected                                                               |
| AWS                                | Nothing tested, nothing changed                                                                 |

## Decisions needed from you

| Decision                                                               | Recommendation                         | Blocks                |
| ---------------------------------------------------------------------- | -------------------------------------- | --------------------- |
| Push Stage 13.9 (`9896c78`). Commit Stage 15 separately                | Yes, after your review                 | Safety, GitHub checks |
| Hosting documents: review the versions without account and network ids | They are ready to read                 | Committing them       |
| D3: search method, migration and two packages for the assistant        | Full-text search; packages shown first | 14                    |
| D5: ask AWS for SES email and Bedrock access (account owner)           | Today: the answers take time           | Real emails, real AI  |
| Update the package `convex` to 1.52.0 (known weakness, see below)      | Yes                                    | 16                    |
| D6: CloudWatch alarms first                                            | Yes                                    | 16                    |
| D7: content security policy without one-time codes                     | Yes                                    | 16                    |

## Blockers and risks for 20 December

| Risk                                                                                                                                   | Level  | What helps                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------- |
| Stage 15 (not committed) and the 13.9 commit exist only on one computer                                                                | Medium | Push approval, then a commit of Stage 15                                          |
| The Lambda limit of the AWS account must be at least 112. New accounts can start with 10                                               | High   | Check it first (read-only), then request a higher limit: free, but AWS needs time |
| Decisions arrive late                                                                                                                  | High   | D3 until Friday                                                                   |
| Live on AWS by the 20th                                                                                                                | High   | Aim for "code complete" first; deployment step by step                            |
| Real AI answers untested without Bedrock                                                                                               | Medium | D5 today. Until then only a test model is used                                    |
| `npm audit`: high weakness in `ws`, used by `convex`. Our server only connects to our own Convex address, so the practical risk is low | Medium | Approve the update                                                                |
| Little free memory on this computer                                                                                                    | Low    | One heavy process at a time                                                       |

**Forecast:** all code, tests and documents by 20 December are realistic if the decisions arrive by Friday. "Live in production" by then is
not safe to promise.
