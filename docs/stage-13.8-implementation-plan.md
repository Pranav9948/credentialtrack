# Stage 13.8 – Infrastructure code: implementation plan

|            |                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------- |
| Written    | 2026-12-17                                                                                         |
| Status     | Approved and built on 2026-12-17: [report](stage-13.8-implementation-report.md). Not deployed      |
| Basis      | [Stage 13 design](stage-13-integrations-design.md), Sections 4, 9, 10.7, 14.2.2, 15 and 19         |
| Result     | CDK code and Lambda entry files, tested offline. **No deployment, no AWS access**                  |
| Packages   | None new. Everything needed is in `aws-cdk-lib` and the installed AWS SDK                          |
| SQL        | None. `scripts/db/bootstrap.mts` already gives the three roles a login when it receives a password |
| Build time | About 1 hour of Claude's working time                                                              |

## 1. The main decision: one separate stack that reads ids

A new stack `CredentialTrack-Integrations-<stage>` holds everything new. It gets the network and database details as **plain ids**
(`-c` values, looked up read-only before a deployment), not as references to the other stacks.

Why not direct references: CDK would add exports to the App stack. The integrations could then only be deployed **together with** the App
stack, and that stack holds the undeployed Option B change. With ids, both can be deployed in any order.

| Id                                              | Where it comes from                  |
| ----------------------------------------------- | ------------------------------------ |
| VPC, database address                           | outputs that the App stack has today |
| Two private subnets and their route tables      | read-only lookup                     |
| Security groups: database, app, secret endpoint | read-only lookup                     |
| Cognito user pool id                            | output of the Auth stack             |
| Role name of the web container                  | read-only lookup                     |

Missing or badly formed ids stop the synth with a clear message.

## 2. What is built for the first release

| Part                | Content                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **API Gateway**     | HTTP API with the nine API routes and the webhook route. No default route, no CORS. Throttling, and access logs without query strings or tokens |
| **Authorizer**      | Outside the VPC, log rights only. **No identity sources, cache time 0** (decided in 13.7)                                                       |
| **Three Lambdas**   | Webhook intake, external API, processor. Private subnets, own security group, own role and own database secret                                  |
| **Two schedules**   | Processor every minute, clean-up every hour. No automatic retries                                                                               |
| **DynamoDB table**  | On demand, with expiry time. Free gateway endpoint                                                                                              |
| **KMS key**         | Yearly rotation. Web container may only create data keys, webhook intake may only decrypt, both only with our encryption context                |
| **KMS endpoint**    | One zone, to save cost. Webhook intake **and** the web container must be allowed: its private name applies to the whole network                 |
| **Secret endpoint** | Already exists. One new rule lets the new Lambdas in                                                                                            |
| **Three passwords** | Secrets Manager. Each Lambda can read only its own                                                                                              |
| **Cognito scopes**  | Resource server with the six scopes, added to the existing user pool                                                                            |
| **Web container**   | One extra policy attached to its existing role: create data keys, and manage app clients of this user pool                                      |

Database connections are limited per role: 10 webhook intake, 10 API, 2 processor. The reserved concurrency of each Lambda stays below
that, with one connection per Lambda copy.

## 3. Files

| File                                                                 | Change                                                                                                                                                 |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `infra/lib/integration-stack.ts`                                     | new: the stack                                                                                                                                         |
| `infra/lib/integration-settings.ts`                                  | new: reads and checks the ids                                                                                                                          |
| `infra/bin/integrations.ts`                                          | new: **own start file**, so `infra/bin/infra.ts` stays unchanged                                                                                       |
| `infra/test/integrations.test.ts`                                    | new                                                                                                                                                    |
| `src/lambda/integration-webhook.ts`                                  | new: webhook intake entry                                                                                                                              |
| `src/lambda/integration-processor.ts`                                | new: processor and clean-up entries                                                                                                                    |
| `src/server/integrations/processor/store.ts`                         | **fix:** it has the same weakness as M1 in the 13.7 review. A database connection that breaks during an event would end the process. Also used locally |
| `tests/lambda/integration-*.test.ts`, processor store tests          | new and extended                                                                                                                                       |
| `infra/lib/lambda-code.ts`, `webhooks/store.ts`, `webhooks/local.ts` | small additions found while building: one optional Lambda setting; the role check moved to the shared file                                             |
| `docs/`                                                              | report, cost table, deployment steps for the integrations                                                                                              |

**Not touched:** every Option B and hosting file, the App stack and the Auth stack.

## 4. One later change to the App stack

The web container needs five settings (driver, region, key, user pool, API address), and the migration task needs the three new
passwords. Both live in `infra/lib/app-stack.ts`. This small change is prepared as text only. It gets **its own approval**. Until then the integrations pages in the app stay switched off on AWS, as they are today.

## 5. Optional, left out of the first release

| Item                                 | Why it can wait                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Cognito clean-up worker              | Only for a rare leftover app client after an unanswered request. A written manual step is enough |
| Own domain name for the API          | The AWS address works                                                                            |
| Second zone for the KMS endpoint     | Doubles its price. A failure of one zone gives 503 for uncached keys, and the sender tries again |
| Automatic rotation of the passwords  | Manual rotation is described                                                                     |
| Alarms                               | Stage 16                                                                                         |
| Web application firewall for the API | Not available for this type of API. Throttling and the checks in our code apply                  |

## 6. Tests

1. Exactly ten routes; every route except the webhook has the authorizer; the route list equals the one in the code.
2. Authorizer: no identity sources, cache time 0, no network, no rights except logs.
3. Each Lambda reads only its own secret; only webhook intake may decrypt; nobody has a wildcard right (design test 22j).
4. Encryption context conditions on both KMS rights.
5. Security groups: database port only from the new group; nothing open to the internet.
6. Schedules without retries; concurrency below the connection limits.
7. No password or token in any template; no account number in the code.
8. The templates of the App and Auth stacks are **identical** before and after. All existing infrastructure tests pass.
9. Lambda entries: missing settings give 503 (webhook) or a clear stop (processor); a broken database connection; time budget; safe logs.
10. All Lambda files bundle; synth runs without AWS.

## 7. Risks to check on AWS before the first deployment (read-only)

| Check                                                                                      | Why                                                                               |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Lambda concurrency limit of the account                                                    | New accounts can have a very low limit. Reserved concurrency then fails to deploy |
| Does the authorizer's `{ "errorMessage": "Unauthorized" }` really give 401 at the gateway? | Documented by AWS, not testable locally                                           |
| Current prices of the KMS endpoint, KMS key, three secrets and Cognito machine tokens      | The KMS endpoint is the largest fixed cost: it is charged per hour                |

## 8. Approvals

| Approval                                                         | When                    |
| ---------------------------------------------------------------- | ----------------------- |
| Start 13.8 with the separate stack and ids (Section 1)           | now, together with 13.7 |
| The small App stack change (Section 4)                           | open                    |
| Logins for the three database roles, costs, and every deployment | before the deployment   |
