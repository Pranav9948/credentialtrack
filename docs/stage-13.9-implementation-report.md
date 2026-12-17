# Stage 13.9 – Final integration check: report

Finished on this computer on 2026-12-17. **Committed locally as `9896c78`. Not pushed to GitHub yet.** The verification on AWS and the deployment are
still pending.

> [!IMPORTANT]
> **Stage 13 is complete for local development. It is not ready for production.** Nothing of it has run on AWS yet.

## 1. Status

| Level                        | State            | What it covers                                                                                                                                                            |
| ---------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Verified locally**         | ✅               | Everything in Sections 2 to 5. AWS services are replaced by stand-ins                                                                                                     |
| **Verified by CI (GitHub)**  | ✅ for `ee34c9c` | Stages 13.1 to 13.8: all tests, migrations on an empty database, production build, infrastructure, Docker images. **Not** the 13.9 commit `9896c78`: it is not pushed yet |
| **Verification on AWS**      | ⬜ open          | Section 7                                                                                                                                                                 |
| **Deployment to production** | ⬜ open          | Section 8. Every step needs its own approval                                                                                                                              |

## 2. A fault found and corrected

**After a rotation the new secret was not shown.** This affected the client secret of the API and the webhook signing secret. The rotation itself
worked and the server sent the new secret, but the page removed the form together with its result. The secret can be shown only once, so it was
lost: an Admin had to delete it and could never finish a rotation. The automatic tests had checked the server, not the page.

**Correction:** the form stays on the page and only its button goes. Two files: `action-form.tsx` and the detail page of an integration. No
change to the server, the database or permissions. A new test (`tests/integrations/action-form.test.ts`) covers the form, and the browser check
was repeated: both new secrets appear and work.

## 3. Browser checks

**85 checks passed.** They ran in headless Chrome against the development server, with the isolated database `credentialtrack_stage136_browser`
and synthetic people. The credentials made on the page were then used with the real code of the Lambdas, on the same database.

| Area                     | Checked                                                                                                                 |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Create                   | Refused without a name; stored in the right organization; audit entry                                                   |
| API credential           | Secret shown once, gone after a reload, not in the address, page, cookies, database or logs. At most two credentials    |
| Rotate and finish        | New secret shown, two secrets at most, Cancel changes nothing, the old one can be deleted                               |
| Revoke                   | A token that is still valid is refused **at once** (401). The other credential keeps working                            |
| Webhook secrets          | Create, rotate (both work), revoke (old one refused at once). Only encrypted in the database                            |
| Scopes, disable, archive | A removed scope gives 403 at once. Disabled: 403 and 401. Archived: final and read only                                 |
| Events and replay        | Waiting → failed → replay → succeeded, with exactly one enrollment                                                      |
| Permissions              | Coordinator, learner and signed-out visitors see nothing. An Admin who loses the role while the page is open is refused |
| Other organization       | Integration, event and list of A are unknown to B. B sending A's open form is refused; nothing is created               |
| Layout                   | Light and dark, 360, 768 and 1440 pixels, no console errors                                                             |

A production build (made just before the correction) was started too: both health checks are fine, and it **refuses the stand-in for Cognito and KMS**, as intended. That is why the
credential checks used the development server. Screenshots are kept outside the repository, with the secrets hidden.

## 4. Integrator guide compared with the real answers

**47 checks passed**, through the real entry code of the Lambdas. Every status in the [guide](integrator-guide.md) was right.

| Status                                      | API                  | Webhook  |
| ------------------------------------------- | -------------------- | -------- |
| 200, 202, 401, 409, 413, 415, 422, 429, 503 | ✅                   | ✅       |
| 201, 400, 403, 404                          | ✅                   | not used |
| 500                                         | automatic tests only | not used |

**Corrected in the guide** (the API was not changed):

1. `fields` comes only with 400 and with 422 `invalid_body`, not with 413, 415 or `idempotency_key_reused`.
2. JSON that cannot be read gives **400** from the API, but **415** from the webhook address.
3. Webhook errors have no `requestId`. Examples of both webhook answers were added.
4. API Gateway itself can also answer 404, 429 or 503, without the `error` object and possibly without `Retry-After`. ☁️ This follows its
   documentation and is not yet tested.

## 5. Build and automatic checks

| Check             | Command                                                    | Result                                              |
| ----------------- | ---------------------------------------------------------- | --------------------------------------------------- |
| Production build  | `next build` in a temporary copy, `cpus: 2` to save memory | ✅ 51 pages, type check included                    |
| Types             | `npx tsc --noEmit`                                         | ✅                                                  |
| Lint              | `npx eslint .`                                             | ✅ 0 errors, 2 older warnings                       |
| Formatting        | `npx prettier --check .`                                   | ✅                                                  |
| Migrations        | `node scripts/db/check-migrations.mts`                     | ✅                                                  |
| Integration tests | `npx vitest run … --maxWorkers=1`                          | ✅ 681                                              |
| Full suite        | `npx vitest run --maxWorkers=1`                            | ✅ 179 files, 3,478 tests, 0 failed (with Stage 15) |

The build got only the three settings that the Dockerfile gives it (`NODE_ENV`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_APP_NAME`), **no secret and no
`.env` file**. So nothing is missing for a build. The build and the full suite include the uncommitted Stage 15. The infrastructure tests (85) passed
earlier the same day; the infrastructure code has not changed since.

**Unchanged:** development database, database roles, migrations, infrastructure and the Option B files. Only the isolated browser database has new
synthetic data.

## 6. Known limits

- **Real password sign-in** was not tested. The browser checks used locally made sessions.
- After "Delete this secret" and "Revoke" the confirmation text disappears with its row. The new state is visible, so this was left.
- A left-over Cognito client is removed by hand ([runbook](integration-runbook.md), Section 6). Decided on 2026-12-17.
- The runbook is written but not rehearsed on AWS. There are no alarms before Stage 16.
- The retention periods (30 and 180 days) need a legal check.
- Older points: the replay limit of the page counts per server process; 17 older error pages; some data is loaded twice.

## 7. Open on AWS ☁️

- Tokens of the real Cognito: good, bad, expired, wrong scope; rotation of a real client secret
- A secret sealed by the web container is opened by the webhook Lambda, and the web container cannot open it
- The Lambdas reach the database, DynamoDB, KMS and Secrets Manager
- API Gateway: unknown address, request limits, content of the access log
- Time needed by the authorizer; schedules of the processor and the clean-up
- The steps of the runbook
- The read-only checks of 13.1 that never ran, and the Lambda limit of the account (at least 112)

## 8. Open for the deployment

Order and details: [13.8 report](stage-13.8-implementation-report.md), Sections 6 and 7.

1. Deploy the separate integrations stack.
2. Change the App stack. Decided on 2026-12-17: this waits for the deployment phase. Until then the integration pages stay switched off on AWS.
3. Run the migrations from 0048 on. They also give the three database roles their logins.
4. Do the checks of Section 7.
