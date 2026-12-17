# Stage 13.8 – Infrastructure code: report

|             |                                                                                         |
| ----------- | --------------------------------------------------------------------------------------- |
| Date        | 2026-12-17                                                                              |
| Status      | **Code written and checked offline. Committed locally, not deployed, AWS not accessed** |
| Plan        | [Stage 13.8 implementation plan](stage-13.8-implementation-plan.md)                     |
| Not touched | Option B files, App stack, Auth stack, migrations, database roles, packages             |

## 1. What was built

| Part                                                    | Content                                                                                       |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `infra/lib/integration-stack.ts`                        | The stack `CredentialTrack-Integrations-<stage>`                                              |
| `infra/lib/integration-settings.ts`                     | Reads and checks the ids. A wrong one stops the synth and is named, never printed             |
| `infra/bin/integrations.ts`                             | Own start file. The App and Auth stacks can never be part of this deployment                  |
| `infra/lib/lambda-code.ts`                              | One optional setting more (how many copies may run). No effect on the existing Lambdas        |
| `src/lambda/integration-webhook.ts`                     | Webhook intake. Any start problem gives 503, so the sender tries again                        |
| `src/lambda/integration-processor.ts`                   | Processor and clean-up. A run that could not work ends as failed, so that an alarm can see it |
| `src/server/integrations/webhooks/store.ts`, `local.ts` | The database role check moved to the shared file, so that the Lambda uses it too              |

## 2. Fixed weakness in the event processor

**Before:** nobody listened for a connection error while a connection was in use. A database restart at the wrong moment could end the whole
process. A connection that PostgreSQL had closed could also go back into the pool.

**Now:** the same rules as in the external API. The error is caught, the broken connection is closed and never reused, and the event is
recorded for a new attempt. PostgreSQL undoes the open change by itself.

**Proof on a real database:** a connection was closed (a) while the processor waited and (b) between the change and the commit. Both times
the event was recorded as "try again", nothing was saved, and the next run enrolled the learner exactly once. With the fix taken out, the
tests fail.

## 3. Decisions made while building

| Topic                 | Choice                                                                                      | Reason                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Copies of each Lambda | Webhook 5, API 5, processor 1, clean-up 1                                                   | The database roles allow 10, 10 and 2 connections. Half leaves room for old and new copies at once |
| Clean-up              | One call per hour                                                                           | Removes up to 5,000 events per hour. A log line warns when the limit is reached                    |
| Request limit         | 20 per second and route, short peaks of 40                                                  | A second limit per integration is already in our code                                              |
| Access log            | Time, route name, status, duration, sender address. No path values, query strings or tokens | Enough to find problems, nothing secret                                                            |
| KMS endpoint          | The web container is allowed **before** the endpoint is created                             | Its name takes over in the whole network at once                                                   |
| Encryption context    | All five keys must be there, and no other                                                   | Stricter than the design asked for                                                                 |

## 4. Checks

| Check                                   | Result                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------- |
| Infrastructure tests                    | 80 passed (53 old, 27 new)                                                |
| App and Auth templates before and after | Identical, byte for byte                                                  |
| Processor, webhook and Lambda tests     | Pass                                                                      |
| Deliberate breaks of the connection fix | 5 of 5 noticed                                                            |
| Real bundles of all five Lambdas        | Built offline. Each one loads, and without settings it fails safely       |
| Full test suite, one worker             | 175 files, 3,411 tests passed, 0 failed                                   |
| Types, lint, formatting                 | Pass (2 older lint warnings; the infra folder has no lint)                |
| **Real AWS**                            | **Nothing tested.** See the [13.9 checks](stage-13.9-to-16-checklists.md) |

## 5. Monthly costs

Only what costs money while nobody uses it. Prices must be looked up for Sydney before the approval.

| Part                       | Cost                                                                                          | Certain?                       |
| -------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------ |
| **KMS endpoint, one zone** | Charged per hour. At US$0.01 per hour about US$7.30; Sydney can be higher                     | No: Sydney price not confirmed |
| Three passwords            | 3 × US$0.40 = US$1.20                                                                         | List price, recheck            |
| KMS key                    | About US$1                                                                                    | Recheck                        |
| Gateway, Lambdas, DynamoDB | Per request. Processor and clean-up runs: about 44,000 per month                              | Small at this size, recheck    |
| Cognito tokens             | Per successful token request, **no free tier**. Clients should reuse a token until it expires | Price not confirmed            |

Sources: [AWS PrivateLink pricing](https://aws.amazon.com/privatelink/pricing/),
[Cognito change of November 2025](https://aws.amazon.com/about-aws/whats-new/2025/11/amazon-cognito-removes-machine-machine-app-client-price-dimension),
[Cognito cost guide](https://docs.aws.amazon.com/cognito/latest/developerguide/tracking-cost-managing.html).

## 6. Deployment, when approved

Each step needs its own approval.

1. **Read-only lookups:** the nine ids in `infra/lib/integration-settings.ts`. Also check that the network has no KMS or DynamoDB endpoint yet.
2. **Lambda limit of the account: at least 112.** AWS keeps 100 copies free for other functions, and this stack reserves 12. New accounts can
   start with a limit of 10. Then the deployment fails, and a higher limit must be requested first
   ([AWS documentation](https://docs.aws.amazon.com/lambda/latest/dg/configuration-concurrency.html)).
3. Compare, then deploy this stack: `npx cdk diff --app "npx tsx bin/integrations.ts" -c stage=dev -c vpcId=… (and the rest)`.
   It creates the passwords. Until step 5 the timers run and report "cannot start" or a login error. Nothing is lost.
4. **App stack change** (Section 7).
5. Run the migration task. It applies the new migrations and gives the three roles their logins.
6. The 13.9 checks on AWS.

**Going back:** delete this one stack. The app and the events in the database stay. In a development stage the key is deleted too (after
30 days): signing secrets then have to be created again.

## 7. Later change to the App stack (text only, own approval)

| Where               | What                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web container       | `INTEGRATIONS_DRIVER=aws`, `INTEGRATIONS_AWS_REGION`, `INTEGRATIONS_KMS_KEY_ARN` (output `KmsKeyArn`), `INTEGRATIONS_COGNITO_USER_POOL_ID`, and the API address (output `ApiUrl`) |
| Migration container | `CT_INTEGRATION_INGEST_DB_PASSWORD`, `CT_INTEGRATION_API_DB_PASSWORD`, `CT_INTEGRATION_PROCESSOR_DB_PASSWORD`, read from the three new passwords                                  |

If the web container's role is ever replaced, this stack must be deployed again with the new role name.

## 8. Known limits

- The KMS endpoint is in one zone. If that zone fails, webhooks whose key is not in memory get 503, and the sender tries again.
- A left-over app client in Cognito after an unanswered request must be removed by hand. The worker for it is not part of this release.
- There are no alarms yet (Stage 16).
