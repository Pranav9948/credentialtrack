# Stage 14.7: Amazon Bedrock and AWS code, simulated

Built and tested on 2026-12-18, on this computer only, against the test database `credentialtrack_test`. **No AWS call of any kind was made**: every Bedrock, S3 and Secrets Manager client in the tests is a simulation. Nothing is committed, pushed or deployed. No infrastructure (CDK) file was changed. **Waits for review before Stage 14.8.**

## What it does

### A gate in front of Amazon Bedrock

Real Bedrock is used only when **all** of these are true:

| Check                                                                       | Fails on                                     |
| --------------------------------------------------------------------------- | -------------------------------------------- |
| `ASSISTANT_MODEL=bedrock`                                                   | every normal setup (default: no model)       |
| `ASSISTANT_MODEL_ID` is an Australian profile `au.anthropic.claude-...`     | `global.`, `us.`, other providers            |
| `ASSISTANT_BEDROCK_ALLOWED=send-approved-text-to-bedrock` (this exact text) | missing, `true`, `yes`, anything else        |
| `NODE_ENV=production`                                                       | the development server, scripts              |
| running on AWS: `AWS_EXECUTION_ENV` or `ECS_CONTAINER_METADATA_URI_V4` set  | this computer, also a local production build |
| not inside the test runner (`VITEST`, `NODE_ENV=test`)                      | every test                                   |

The gate is checked twice: when the settings are read, and again just before the one Bedrock client is made, against the real environment of the process. So even a test that passes perfect settings cannot make a client. A static test checks that no other file in `src` or `scripts` can make a Bedrock client or send a Bedrock command.

A wrong setting gives "not available" to the person. Nothing is counted, and the log names the problem without any value. The fake test model stays as before (`ASSISTANT_MODEL=test`) and is still refused in production. The assistant stays off by default for every organization.

### The adapter

- **What goes in:** only the question rebuilt by the privacy check and up to 8 pieces of approved text, named `S1`, `S2`, .... No title, id, page, name or original question. The adapter refuses more than 8 pieces, or none, before sending.
- **Time:** the 25-second limit of the question is passed to the AWS SDK, so a slow call is cancelled. Nothing is sent once the time is up, and the wait before a repeat stops at the limit too.
- **Repeats:** at most **2 requests** per question. Only short service problems get one repeat (throttling, service unavailable, model not ready, network). Access denied, missing credentials, unknown model, bad request and model timeout are never repeated. The SDK's own repeats are switched off, so they cannot add more.
- **Errors:** a failed call becomes a `BedrockCallError` with a fixed code (`throttled`, `service_unavailable`, `model_not_ready`, `network`, `timeout`, `access_denied`, `credentials_missing`, `model_not_found`, `bad_request`, `unknown`) and the number of requests. The service's own message is dropped, because it could repeat the text that was sent. The engine logs only the code and the count. The database row keeps the existing reasons (`model_unavailable`, `model_timeout`), so no migration was needed.
- **Replies:** a reply that is cut off, stopped for another reason, has no content, is not JSON, or does not have the agreed form is "invalid": saved as `failed / invalid_reply` and shown as "not available". Refusals of the service (`refusal`, `content_filtered`, `guardrail_intervened`) are refusals. The existing checks then run unchanged: every quote must be in the approved text, and the answer rules apply.
- **One client per server:** the model is made once and again only when the settings change. A wrong setting is not kept, so it is reported again on the next question.

### The reader Lambda (S3 and Secrets Manager)

Its start-up (`startReaderParts`) can now take a simulated Secrets Manager, S3 and database pool. It checks every setting **before** it asks AWS for anything. New: a `DATABASE_URL` with a password inside is refused, because the password comes only from Secrets Manager. The Secrets Manager reader can also take a simulated client, so its own rule (a secret without text is refused) is tested directly.

## Files

| File                                                                              | What                                                                  |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [src/server/assistant/bedrock-model.ts](../src/server/assistant/bedrock-model.ts) | Changed. Gate, error codes, one controlled repeat, time limit, checks |
| [src/server/assistant/config.ts](../src/server/assistant/config.ts)               | Changed. Gate on the settings; one model per server                   |
| [src/server/assistant/ask.ts](../src/server/assistant/ask.ts)                     | Changed. Uses the model of the server                                 |
| [src/server/assistant/answer.ts](../src/server/assistant/answer.ts)               | Changed. Logs the error code and the number of requests, nothing else |
| [src/server/assistant/model.ts](../src/server/assistant/model.ts)                 | Changed. `MAX_SOURCES = 8`                                            |
| [src/lambda/assistant-reader.ts](../src/lambda/assistant-reader.ts)               | Changed. Start-up with simulated AWS; no password in `DATABASE_URL`   |
| [src/lambda/aws-runtime.ts](../src/lambda/aws-runtime.ts)                         | Changed. Secrets Manager reader can take a simulated client           |
| [.env.example](../.env.example)                                                   | Changed. The three assistant settings, explained, all commented out   |
| [tests/assistant/bedrock.test.ts](../tests/assistant/bedrock.test.ts)             | New. Gate, adapter, repeats, time, errors, replies, whole question    |
| [tests/db/assistant-engine.test.ts](../tests/db/assistant-engine.test.ts)         | Changed. 5 new tests: simulated Bedrock on the test database          |
| [tests/lambda/assistant-reader.test.ts](../tests/lambda/assistant-reader.test.ts) | Changed. 9 new tests: start-up with simulated S3 and Secrets Manager  |
| [tests/lambda/aws-runtime.test.ts](../tests/lambda/aws-runtime.test.ts)           | Changed. 2 new tests: the Secrets Manager reader                      |
| [tests/assistant/answering.test.ts](../tests/assistant/answering.test.ts)         | Changed. Bedrock is now refused in tests                              |

No migration, no package, no permission change. Migration 0059 is unchanged.

## Results

| Check                              | Result                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Full suite, one worker             | **192 files, 3,966 passed, 0 failed, 0 skipped** (66 new tests)                                              |
| New tests                          | 50 Bedrock tests without a database; 5 on the test database; 9 reader Lambda start; 2 Secrets Manager reader |
| Deliberate code breaks, Stage 14.7 | **34 of 34 caught** (2 only after a test was added, see below), all undone, files checked by checksum        |
| Code breaks of 14.6 again          | 28 of 28 caught                                                                                              |
| Code breaks of 14.5 again          | 25 of 26 caught, the same harmless one as before (2 patterns updated to the new log line)                    |
| TypeScript, formatting             | Pass                                                                                                         |
| Lint                               | 0 errors, the 2 older warnings                                                                               |
| Production build                   | Pass (temporary `cpus: 2`, config restored and checked)                                                      |
| Database security fingerprint      | 12 of 12 unchanged; no leftover test data; migration 0059 checksum unchanged                                 |
| AWS calls                          | **None.** Every client was a simulation; the gate refuses a real client in every test                        |

### Code breaks

Caught: every part of the gate (open in tests, no switch, any switch value, development build, not on AWS, blank AWS marker, client made without the check, settings without the gate); test model in production; a wrong setting kept; any region profile; SDK repeats on top; three requests; repeating every error; never repeating; sending after the time is up; no time signal; waiting past the limit; error message passed on; more than 8 sources; cut-off reply used; refusals of the service ignored; access denied repeated; server errors not repeated; title or original question sent to the model; error code missing from the log; any error code logged; error message logged; model not taken from the server; password in `DATABASE_URL` accepted; secret read before the settings check; simulated S3 ignored; empty secret accepted.

Not caught at first: "any error code logged" (no test sent a forged code) and "empty secret accepted" (the test checked a copy of the rule, not the real Secrets Manager reader). A test was added for each, and both are now caught.

## What only real AWS can check (Stage 14.9)

These cannot be done on this computer, and are **not** claimed:

1. **The gate on AWS:** that ECS Fargate really sets `AWS_EXECUTION_ENV` (or `ECS_CONTAINER_METADATA_URI_V4`) in the web container, so the gate opens there and nowhere else.
2. **Access:** model access for the chosen Claude model in `ap-southeast-2`; an IAM policy for the app's task role that allows `bedrock:InvokeModel` only on the chosen `au.` inference profile and the models it routes to (Sydney and Melbourne); no other Bedrock rights.
3. **Network:** a route from the private subnets to Bedrock (a `bedrock-runtime` VPC interface endpoint or the existing route out). Without it, every question gives "not available" (`network` or `timeout`).
4. **The request itself:** that the chosen model accepts the request as sent (`additionalModelRequestFields: { output_config: { effort: "low" } }`, 4,000 output tokens), and how the real stop reasons and refusals look.
5. **Data handling (A4):** that the `au.` profile keeps processing in Australia, that Bedrock model-invocation logging is **off** (or goes only to a protected place), and that no question, answer or source text appears in CloudWatch.
6. **Answer quality:** a fixed set of questions with the real model, judged by a person (14.9).
7. **Time and cost:** real response times against the 25-second limit, quotas and throttling, and the cost per question.
8. **The reader Lambda:** its stack, daily schedule, alarm, role (read `files/*` only, read its one secret), VPC endpoints for S3 and Secrets Manager, and a real run against approved materials. The plan placed this stack in 14.7, but your restriction "no infrastructure changes" applies, so **no CDK code was written**. It needs your approval as a separate step.

## Limits

- The gate stops accidents, not a person who sets every variable on purpose, including a fake AWS marker. That would also need AWS credentials on the machine.
- The simulations follow the documented names and shapes of AWS errors and replies. Real errors may differ in detail; any unknown error is treated as `unknown` and not repeated.
- The privacy screening lowers the risk but does **not** guarantee privacy.
