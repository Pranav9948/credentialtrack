# Stage 15.10 – local end-to-end and security verification

**Result: accepted as locally verified (2026-12-19).** Everything below ran on this computer against the test database
`credentialtrack_test`. Nothing was deployed, nothing ran on AWS, the development database or production, and no workflow was
activated. **Production verification has not started**; it belongs to Stage 15.12.

## 1. Test environment and method

| Part           | How it ran                                                                                                                                                                                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database       | Local PostgreSQL (Docker), database `credentialtrack_test` only. Every connection checked by the [safety guard](#3-test-database-safety-guard)                                                                                                                                                                          |
| Automation API | The local gateway (`npm run automation:gateway` code) started with a test-only launcher pointed at `credentialtrack_test` as the `credentialtrack_automation` role. Local token issuer, the real authorizer and the real handler. A test-only key for the fake key service                                              |
| n8n            | A **throwaway** n8n container (same pinned image and security settings as `docker-compose.n8n.yml`) using a **copy** of the local n8n data; the original volume was mounted read-only. Own Docker network, no published ports. All ten committed workflows imported, all inactive; runs started by hand (`n8n execute`) |
| Receiver       | A throwaway HTTPS receiver container on the same Docker network (name `receiver.e2e1510.zz`), with a test certificate authority made for this run and deleted afterwards. It checked every signature exactly as the [integrator guide](integrator-guide.md) shows and logged header names, body length and results only |
| Export worker  | The real `npm run exports:worker -- --once` against `credentialtrack_test`, files in a scratch folder                                                                                                                                                                                                                   |
| E-mail         | The fake sender only (`AUTOMATION_EMAIL_PROVIDER=fake`). Nothing was sent                                                                                                                                                                                                                                               |
| Data           | Synthetic organizations, people and certificates made by the test fixtures, removed afterwards by their ids                                                                                                                                                                                                             |

Order: baseline counts → seed → workflows and deliberate breaks → scan of logs and stored data → stop the gateway and the
containers → remove this run's rows → compare counts.

## 2. Workflow-file tamper test (12 cases)

Each case ran on its own, one after the other, from `D:\credentialTrack` with the project's Vitest configuration. A scratch copy of
`tests/automation/n8n-files.test.ts` read the workflow folder from a variable (the only difference to the original); each run printed
the folder it read. The repository files were not changed for these runs.

| #   | Case                                           | Exit | Result              | Rejected because                                          |
| --- | ---------------------------------------------- | ---- | ------------------- | --------------------------------------------------------- |
| 1   | Unchanged copy                                 | 0    | 41 of 41 passed     | –                                                         |
| 2   | `saveDataSuccessExecution: "all"` (deliveries) | 1    | 1 failed, 40 passed | Successful runs would be saved                            |
| 3   | `saveDataErrorExecution: "all"` (deliveries)   | 1    | 1 failed, 40 passed | Failed runs would be saved (check added in 15.10, see §5) |
| 4   | Redirects followed by the send node            | 1    | 1 failed, 40 passed | Send node differs from the approved settings              |
| 5   | Credential added to the send node              | 1    | 1 failed, 40 passed | Send node differs from the approved settings              |
| 6   | Report workflow calls an outside host          | 1    | 2 failed, 39 passed | Not the local Automation API; a second outgoing call      |
| 7   | Error workflow removed                         | 1    | 1 failed, 40 passed | `errorWorkflow` missing                                   |
| 8   | Workflow marked active                         | 1    | 1 failed, 40 passed | `active` is true                                          |
| 9   | Secret-like value in a node                    | 1    | 1 failed, 40 passed | Looks like a secret                                       |
| 10  | Credential reference in an HTTP node           | 1    | 1 failed, 40 passed | Credentials must not be committed                         |
| 11  | Command node added                             | 1    | 1 failed, 40 passed | Node type not allowed                                     |
| 12  | Pinned test data in the deliveries workflow    | 1    | 1 failed, 40 passed | `pinData` must be empty                                   |

**11 of 11 tampered copies rejected**, each for its own reason only.

Earlier attempts gave no result (wrong configuration file name; a test file on another drive than the project). They were not
counted.

## 3. Test database safety guard

Added in [tests/db/test-db.ts](../tests/db/test-db.ts) and [tests/db/global-setup.ts](../tests/db/global-setup.ts), tested in
[tests/db/test-db-guard.test.ts](../tests/db/test-db-guard.test.ts) (**10 of 10 passed**).

- Before any connection: the host and database that the `pg` driver itself would use (so `?host=`, `PGHOST` and `PGDATABASE`
  count) must be `credentialtrack_test` on `localhost`, `127.0.0.1` or `::1` (CI uses `localhost:5432`). Exact matches only.
- On the open connection: `current_database()` must be `credentialtrack_test`.
- Global setup checks all three test connections; `seed()` checks its own connection before `TRUNCATE`. The check also runs when
  any test file loads the helper, for every setting that is set.
- Missing, empty or unreadable settings are refused. Error messages name the setting only, never the address or password.

**Evidence:**

- In all 12 tamper runs a query trace showed every connection reporting `credentialtrack_test` before the first change
  (migration at position 4) and the seed connection checked again before its `TRUNCATE`.
- With `DATABASE_TEST_ADMIN_URL` pointed at the development database, and with a remote migration host, Vitest stopped with
  `UnsafeTestDatabaseError` before any connection. No password or connection string appeared in the output.
- With the database container stopped, the run failed with no query at all.

Residual point: connections that individual test files open themselves get the settings check, not their own
`current_database()` check; global setup has checked the same settings first.

## 4. End-to-end results

| Area                            | Result                                                                                                                                                                                                               |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health                          | 200 with a token                                                                                                                                                                                                     |
| Certificate flags and reminders | 3 flagged, 3 reminders; the second run the same day replayed ("done"), no duplicate                                                                                                                                  |
| Time events                     | 1 event per organization with a listening endpoint and a certificate due; the organization with nothing due got nothing; 5 deliveries                                                                                |
| **Signed HTTPS delivery**       | **204, signature verified.** The receiver also rejected the same request with a changed body, changed delivery id, old timestamp and wrong secret. Only `X-CT-*` headers arrived (no authorization or cookie header) |
| 410                             | Delivery `failed` (`gone`), endpoint switched off, audited                                                                                                                                                           |
| 302                             | `redirect_refused`, delivery `failed`; the redirect was **not** followed                                                                                                                                             |
| 500 / wrong signature (401)     | `retrying`; attempts counted up on each due run                                                                                                                                                                      |
| Scheduled report                | Queued once, built by the **real export worker** (`ready`), owner notified; a rerun replayed                                                                                                                         |
| Overdue training                | Ran; nothing due                                                                                                                                                                                                     |
| E-mail                          | With the gate closed (default) the job is refused (404). With the gate open, the fake sender and an opt-in: 1 e-mail sent, not sent again                                                                            |
| Retry and dead letter           | Retry verified here; dead letter after the last attempt verified in Stage 15.9, not repeated                                                                                                                         |

## 5. Deliberate breaks

| Break                                                                                                                     | Result                                                          |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Wrong client secret; unknown scope at the token issuer                                                                    | 401; 400                                                        |
| No token, garbage, tampered payload, token signed by another key, expired forged token, `alg:none`                        | 401 each                                                        |
| Token without the needed scope (claim, result, job run, workflow error)                                                   | 403 each (5 of 5)                                               |
| Missing Idempotency-Key, extra body field, too large batch or claim limit, personal data or free text in a workflow error | 400 each; unknown job 404                                       |
| Same Idempotency-Key for another job                                                                                      | 409                                                             |
| Same Idempotency-Key, same job, other batch size                                                                          | Replayed, not run again (by design: the key belongs to the job) |
| Forged claim token, another delivery's claim token, unknown delivery                                                      | 409 each                                                        |
| Result sent again with a used claim token                                                                                 | 409 `claim_lost`; the delivery did not become `succeeded`       |
| Unsafe endpoint addresses (http, IP addresses, loopback, metadata address, `.internal`, `.local`, other port, user info)  | Database refused 9 of 9                                         |
| Web address check (IP addresses, `localhost`, a public name pointing to 127.0.0.1, unknown name, http)                    | Refused 9 of 9                                                  |
| Changed n8n settings                                                                                                      | 11 of 11 rejected (§2)                                          |

## 6. Logs and stored data

Scanned for e-mail addresses, test names, signature values, claim tokens, `whsec_`, JWTs, bearer tokens, client secrets, payload
fields, the receiver host, database URLs and the exact values of the local secrets:

| Source                        | Result                                                         |
| ----------------------------- | -------------------------------------------------------------- |
| Gateway logs (two runs)       | Clean                                                          |
| n8n container log             | Clean                                                          |
| n8n stored run data (17 rows) | Clean                                                          |
| n8n credentials table         | Clean (no plain secret)                                        |
| Receiver log                  | Header names only, no values                                   |
| Workflow definitions          | Only names in code (`claimToken`, `X-CT-Signature`), no values |

The n8n data copy, the test certificate authority, the receiver key, the test key for the fake key service and the signing secrets
were deleted after the run.

## 7. Database counts

Baseline before the run: **51 tables, 18 rows** (the test fixtures). After removing this run's organizations, people and job runs
by their ids: **51 tables, 18 rows, no difference.**

## 8. Full test suite

`npx vitest run --maxWorkers=1`: **213 files, 4,526 tests passed, 0 failed.** TypeScript, ESLint (0 errors) and Prettier clean for
the changed files.

## 9. Security findings

1. **No address check at send time (DNS rebinding).** n8n delivered to a name that pointed to a private Docker address. The check
   when an address is saved cannot stop this; Stage 15.11 network limits are needed.
2. **`n8n execute --rawOutput` prints claim tokens and receiver headers** to the operator's console. Nothing is stored. Do not run
   delivery workflows by hand in production or share such output.
3. **Idempotency-Key reuse with another batch size replays silently** instead of answering 409. No second run happens. Low risk.
4. **Missing test, now added:** nothing checked that failed delivery runs are not saved in n8n. Added to
   `tests/automation/n8n-files.test.ts` for `webhook-deliveries.json` and `workflow-errors.json`. The workflows were already correct.

## 10. Known limitations

1. No limit on the size of a receiver's answer.
2. DNS rebinding protection needs Stage 15.11.
3. No retention clean-up workflow.
4. No signed backend → n8n webhook.
5. The error workflow works only when active; none was activated.
6. No delivery to a real receiver on the internet; only a local receiver with a test certificate.
7. No page to switch e-mails on or off.
8. Retries are decided by the backend, not by a separate n8n retry workflow.

## 11. Local verification versus production verification

| Proven locally (15.10)                                         | Only provable on AWS (15.12)                                                           |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| API rules, scopes, idempotency, claim fencing, retry decisions | Cognito tokens, API Gateway, Lambda and IAM rights                                     |
| Signing and the receiver check, with a test certificate        | Delivery to real receivers over the internet; network limits against private addresses |
| E-mail rules with the fake sender                              | Real e-mail through SES                                                                |
| n8n workflows run by hand, inactive                            | Schedules running, the error workflow active, alarms                                   |
| Test database only                                             | Migrations 0060 and 0061 on the production database                                    |

## 12. Production blockers

- Commit and push of Stage 15.1–15.10 (approval).
- Stage 15.11 infrastructure code and Stage 15.12 deployment (approvals, about US$18–20 a month for n8n).
- n8n licence answer (E1), SES production access, the package `@aws-sdk/client-sesv2`.
- Migrations 0060 and 0061 on production.
- Stage 16 items: content security policy, alarms, review, runbooks, package updates.
