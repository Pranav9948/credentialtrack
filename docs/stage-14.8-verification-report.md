# Stage 14.8: final local verification of Stage 14 (AI assistant)

Done on 2026-12-18, on this computer only, with the test database `credentialtrack_test` and invented data. No AWS call of any kind was made, Bedrock was not called, nothing was deployed, committed or pushed, and no migration, package, CDK or Option B file was changed. Stage 14.8 changed documentation only (this report, the progress report, the plan and the status line of the test plan).

**Recommendation for Stage 14.9: GO, with conditions** (see the end).

## 1. Checks and exact results

| Check                                                 | Result                                                                                                                                                                                               |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full test suite, one worker                           | **192 files, 3,966 passed, 0 failed, 0 skipped**                                                                                                                                                     |
| TypeScript (`npm run typecheck`, with route types)    | Pass                                                                                                                                                                                                 |
| Lint                                                  | 0 errors; 2 warnings, both older than Stage 14                                                                                                                                                       |
| Formatting (`prettier --check .`, whole repository)   | Pass                                                                                                                                                                                                 |
| Migration check (`npm run db:check:migrations`)       | Pass: history, drift, append-only; existing migrations unchanged                                                                                                                                     |
| Production build                                      | Pass (temporary `cpus: 2` because of low memory; config restored and checked)                                                                                                                        |
| Migration 0059 checksum                               | `6ac793a8…6681e`, unchanged since its approval                                                                                                                                                       |
| Database security fingerprint (12 parts)              | 12 of 12 unchanged (roles, grants, policies, functions, triggers, migrations and more)                                                                                                               |
| Leftover test data                                    | None: 0 test people, 0 test organizations, and 0 rows in all four assistant tables                                                                                                                   |
| Database security breaks (migration 0059)             | **73 of 73 caught**: 68 inside a transaction that was undone, 5 with real simultaneous connections; every one restored and checked against the fingerprint; the control runs (nothing broken) passed |
| Code breaks, Stage 14.7 (Bedrock, gate, Lambda start) | **34 of 34 caught**, all undone (checked by checksum)                                                                                                                                                |
| Code breaks, Stage 14.6 (learner page and route)      | **28 of 28 caught**, all undone                                                                                                                                                                      |
| Code breaks, Stage 14.5 (answer engine)               | **25 of 26 caught**; the other is harmless (title read from the same table either way)                                                                                                               |
| AWS and Bedrock calls                                 | **None.** All AWS clients in tests are simulations; the Bedrock gate refuses a real client in every test                                                                                             |

**A problem found in the check itself, not in the product.** The first run of the database breaks showed every break failing about 23 tests with "lock timeout", instead of one precise test. The cause was the break tool on this computer: it put every admin connection into one transaction holding the break, including the extra connection that the tests have used since 14.3 to hold the assistant queue lock. The two connections then waited for each other. The tool (outside the project) now leaves that connection alone. After the fix, every break was caught by the precise test meant for it, and the control run passed. The project and its tests were not changed for this.

Browser checks were not repeated in 14.8: no page or route has changed since the 14.6 browser checks (85 of 86 in development, the one failure being development-only error detail, and 10 of 10 in the production build).

## 2. Stage 14.1 to 14.7 against what was asked

| Stage | Asked for                                                                                                                    | Verified by                                                                                             | Status     |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------- |
| 14.1  | Decisions A1–A6; exact SQL shown and approved                                                                                | [Decisions](stage-14-15-decisions.md), [0059 explained](stage-14-migration-0059.md); checksum unchanged | ✅         |
| 14.2  | Tables with row security; tests with two organizations; no foreign, unapproved or archived text found                        | Database tests in the full suite; 73 of 73 database breaks caught today                                 | ✅         |
| 14.3  | Reader for PDF, Word, PowerPoint with limits; old log rows deleted after 90 days; broken and huge files end in a clear state | Reader tests in the full suite; memory limit and termination of the reading thread checked in the code  | ✅ locally |
| 14.4  | Staff approval page; only the right roles; audit log; switch off by default                                                  | Review tests; permission tests; browser check of 14.4                                                   | ✅         |
| 14.5  | Answer engine: refusals, invented quotes rejected, limits under concurrency, count saved before the model                    | Engine tests on the test database; code breaks 25 of 26                                                 | ✅         |
| 14.6  | Learner page: sources with page or slide, not found, refusals, all states, rebuilt question shown, never saved               | Route and page tests; code breaks 28 of 28; browser checks of 14.6                                      | ✅         |
| 14.7  | Bedrock behind a gate, simulated; S3 and Secrets Manager interfaces; safe failures                                           | Bedrock and Lambda tests; code breaks 34 of 34                                                          | ✅ locally |

Not done, on purpose: the CDK stack for the reader Lambda (planned for 14.7, but infrastructure changes were not allowed), and the separate "rejected" status for materials (deferred by you in 14.5).

## 3. Security boundaries

| Boundary                     | How it is enforced                                                                                                                                                                                                              | Evidence                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Tenant isolation             | The organization comes from the verified session. Every query names it **and** forced row security limits it again. The database functions check membership and organization once more                                          | Isolation tests (route, engine, database); database breaks on policies, forced row security, grants and organization checks |
| Off by default               | No settings row means off. Only owner or admin can switch; the database refuses others. No model configured means "not available" and nothing counted                                                                           | Tests for each role and for a never-switched organization                                                                   |
| Material approval and access | Only materials approved by staff, read successfully, not archived, and open to this person (enrolment or staff role) are searched                                                                                               | Engine tests (enrolled, not enrolled, withdrawn, archived, other program); database breaks                                  |
| Privacy screening            | The model gets a rebuilt sentence of approved words and grammar only, never the original. Sensitive questions are refused before the model. The rebuilt question is shown to the learner, never stored or logged                | Privacy tests (58 realistic questions, 23 tricks, 20,000 random mixes); route and engine log checks; code breaks            |
| Bedrock gate                 | Six conditions, checked when the settings are read and again before the one client is made; static test that no other file reaches Bedrock                                                                                      | Gate tests; 14.7 code breaks on every condition                                                                             |
| Safe errors and logs         | Logs hold codes, counts and ids only; error messages of AWS and of the database are dropped; request bodies are never logged; outages give 503 without detail in production                                                     | Log checks in route, engine and Lambda tests; production browser check of 14.6                                              |
| Daily limits and concurrency | 20 per person (all organizations together) and 500 per organization per UTC day, counted under locks before the model is called; every started question counts                                                                  | 25 and 60 questions at once give exactly 20; 50 at once with 3 left give exactly 3; 5 simultaneous database breaks caught   |
| Reader worker                | Only approved materials; checks type and size before loading; reads one byte more to notice a wrong size; separate thread with memory and time limits; settings checked before any AWS call; password only from Secrets Manager | Reader and Lambda tests; 14.7 code breaks                                                                                   |

## 4. Documentation

The Stage 14 reports agree with the code. Corrected in 14.8: the status line of the [test plan](stage-14-test-plan.md), which still showed the numbers of 14.2, now points to this report. Older reports keep their own numbers on purpose: they describe their stage.

## 5. Still needs real AWS (pending, not attempted)

1. The gate on AWS: that ECS Fargate sets `AWS_EXECUTION_ENV` or `ECS_CONTAINER_METADATA_URI_V4` in the web container.
2. Bedrock model access in `ap-southeast-2`, and an IAM policy that allows only the chosen `au.` profile and the models behind it.
3. A network route from the private subnets to Bedrock, S3 and Secrets Manager.
4. That the chosen model accepts the request as sent (`effort: "low"`, 4,000 output tokens), and what real refusals look like.
5. Data handling (A4): processing stays in Australia; Bedrock model-invocation logging off; no question, answer or source text in CloudWatch.
6. Answer quality: a fixed set of questions with the real model, judged by a person.
7. Real response times against the 25-second limit, quotas, throttling and cost per question.
8. The reader Lambda: CDK stack, daily schedule, alarm, least-privilege role, endpoints, and a real run. **Needs your approval as an infrastructure change.**
9. Migration 0059 on the development and production databases (only on `credentialtrack_test` so far).
10. Real password sign-in with the assistant (all checks used locally made sessions).

## 6. Outstanding risks

- **Privacy screening reduces risk but does not guarantee privacy.** A learner can still type something sensitive in words the screening does not recognise.
- **The test model only repeats sentences.** Nothing about real answer quality is known yet.
- **The gate prevents accidents, not deliberate misuse.** Someone who sets every variable on purpose, with AWS credentials, could open it.
- **AWS behaviour is simulated** from documented names and shapes. Unknown real errors become `unknown` and are not repeated.
- **A prepared file can crash the reader process** before its limits act; the material then fails after 3 tries (14.3).
- **Uncommitted work is large.** All of Stage 14 (and the hosting documents) exists only on this computer; a disk problem would lose it. Stage 15 is committed locally but not pushed.
- **A Stage 16 security item** (how the visitor address is found behind CloudFront) is still open. Its details were removed from the public documents in the Git readiness review and are kept outside the repository.

## 7. Before production use

1. Your review of Stage 14, then commit and push (each needs your approval).
2. Migration 0059 on the development database, then production (each needs your approval).
3. The reader Lambda stack and the Bedrock permissions (infrastructure, needs your approval).
4. Stage 14.9 on AWS: the checks in section 5, with the assistant switched on for one test organization only.
5. A person signs off the answers before any learner organization is switched on.

## 8. Recommendation

**GO for Stage 14.9, with conditions:** everything that can be checked on this computer passes, and no blocking problem is open. Stage 14.9 should start only after (a) your approval of commit and push, (b) your approval of migration 0059 on the target database, and (c) your approval of the infrastructure changes for Bedrock access and the reader Lambda. Live use for learners stays **NO-GO** until the real-model answers are signed off and the data-handling checks of section 5 pass.
