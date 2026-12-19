# Local n8n (Stage 15.2)

n8n runs the scheduled automation of CredentialTrack (reminders, overdue notices, outgoing
webhooks, …). This page covers the **local development** setup only. The AWS setup is Stage 15.12.

## What runs where

```text
your computer
├── n8n (Docker, project "credentialtrack-n8n")        http://localhost:5678   editor + /healthz
│     own network, own SQLite storage (volume n8n_data); no route to any CredentialTrack database
│       │
│       │  OAuth2 client credentials, then a Bearer token
│       ▼
├── local Automation API gateway (npm run automation:gateway)   http://127.0.0.1:4010
│     /oauth2/token          local token issuer (stands in for Cognito)
│     /automation/v1/*       route table -> throttle -> the Stage 15.4 authorizer -> Automation API
│       │
│       ▼  as credentialtrack_automation (functions only, no table access)
└── PostgreSQL (docker-compose.yml, port 5433)
```

n8n talks to CredentialTrack **only** through the Automation API, exactly as in AWS (where API
Gateway and Cognito do the gateway's job). It has no database login, and its container cannot even
resolve the database container's name.

| Service                    | Port (this computer only) | Started with                 |
| -------------------------- | ------------------------- | ---------------------------- |
| n8n                        | `127.0.0.1:5678`          | `npm run n8n:start`          |
| Automation API gateway     | `127.0.0.1:4010`          | `npm run automation:gateway` |
| PostgreSQL (already there) | `127.0.0.1:5433`          | `npm run db:start`           |

## First-time setup

1. Create the two local secret files (random values, git-ignored, never printed):

   ```bash
   npm run n8n:init-env
   ```

   - `.env.n8n`: `N8N_ENCRYPTION_KEY` – n8n's own key for the credentials it stores. Keep it: without
     it the stored credentials cannot be read.
   - `.env.automation.local`: the local automation client id and secret for the gateway.

2. Start n8n and open the editor:

   ```bash
   npm run n8n:start
   ```

   Open <http://localhost:5678> and create the owner account (only on the first visit). Until you
   do, the setup page is open to anyone **on this computer**.

3. Import the committed workflows (they contain no credentials):

   ```bash
   npm run n8n:import
   npm run n8n:list
   ```

4. In the editor, create a credential of type **OAuth2 API**:

   | Field            | Value                                                                         |
   | ---------------- | ----------------------------------------------------------------------------- |
   | Grant Type       | Client Credentials                                                            |
   | Access Token URL | `http://host.docker.internal:4010/oauth2/token`                               |
   | Client ID        | `AUTOMATION_LOCAL_CLIENT_ID` from `.env.automation.local`                     |
   | Client Secret    | `AUTOMATION_LOCAL_CLIENT_SECRET` from `.env.automation.local`                 |
   | Scope            | `credentialtrack-api/automation.jobs credentialtrack-api/automation.webhooks` |
   | Authentication   | Header                                                                        |

   Select it in the **GET /automation/v1/health** node of "CredentialTrack – Automation API health".
   n8n stores it encrypted with `N8N_ENCRYPTION_KEY`. Never type a secret into a node.

## The Automation API gateway

The gateway needs a database connection **as `credentialtrack_automation`** in
`AUTOMATION_LOCAL_DATABASE_URL` (in `.env.automation.local`), on a database with migration 0060.
The store refuses any other role. Since 2026-12-19 the local development database is at 0061 and
the role has a random local password, stored only in the git-ignored `.env.automation.local`
(`AUTOMATION_LOCAL_DATABASE_URL`, pointing at `credentialtrack` on `127.0.0.1:5433`). Then:

```bash
npm run automation:gateway        # Ctrl+C to stop
```

It refuses `NODE_ENV=production` and non-local databases, listens on `127.0.0.1` only, and logs
the method, path and status of each request – never headers, bodies, tokens or secrets. Its signing
key is made at start-up: after a restart n8n simply fetches a new token.

## Everyday commands

| What                           | Command                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------ |
| Start n8n (waits for healthy)  | `npm run n8n:start`                                                            |
| Stop n8n (data kept)           | `npm run n8n:stop`                                                             |
| Restart n8n                    | `npm run n8n:restart`                                                          |
| Is it running / healthy?       | `npm run n8n:status`, `curl http://localhost:5678/healthz` → `{"status":"ok"}` |
| Last 100 log lines             | `npm run n8n:logs`                                                             |
| Import the committed workflows | `npm run n8n:import`                                                           |
| List workflows                 | `npm run n8n:list`                                                             |
| Run a workflow once            | `npm run n8n:run -- ctHeartbeat00001` (or `ctApiHealth00001`)                  |
| Run the overdue job once       | `npm run n8n:run -- ctOverdueTrain01` (see the warning below)                  |

Workflows, credentials and the owner account live in the Docker volume
`credentialtrack-n8n_n8n_data` and survive restarts. `docker compose -f docker-compose.n8n.yml down`
also keeps the volume; only `down -v` deletes it (everything in n8n is then lost).

## Workflows in Git

`automation/n8n/workflows/*.json` are the reviewed copies. They are imported **without
credentials** and stay inactive until you activate them. `tests/automation/n8n-files.test.ts` fails
if a committed workflow holds a credential reference, anything that looks like a secret, a node
outside the built-in allow-list, an HTTP call that is not to `/automation/v1/*` with OAuth2 (the
one tested exception is the webhook send, see Stage 15.9), or a workflow that does not report its
failures to the error workflow. When you export a changed workflow, remove its `credentials` block
before committing.

| Workflow (id)                                                       | Proves                                          |
| ------------------------------------------------------------------- | ----------------------------------------------- |
| CredentialTrack – n8n heartbeat (`ctHeartbeat00001`)                | n8n runs workflows (no network, no credentials) |
| CredentialTrack – Automation API health (`ctApiHealth00001`)        | token + authorizer + API + database role work   |
| CredentialTrack – Overdue training notices (`ctOverdueTrain01`)     | Stage 15.5: daily overdue-training job          |
| CredentialTrack – Notification e-mails (`ctNotifyEmails01`)         | Stage 15.6: e-mail job (gate open only)         |
| CredentialTrack – Scheduled reports (`ctSchedReports01`)            | Stage 15.7: hourly scheduled-report job         |
| CredentialTrack – Scheduled report notices (`ctReportNotice01`)     | Stage 15.7: "your report is ready" notices      |
| CredentialTrack – Certificate expiry reminders (`ctCertReminder01`) | Stage 15.9: daily expiry flags + reminders      |
| CredentialTrack – Webhook time events (`ctTimeEvents0001`)          | Stage 15.9: hourly time-based webhook events    |
| CredentialTrack – Outgoing webhook deliveries (`ctWebhookSend001`)  | Stage 15.9: claim → signed send → result        |
| CredentialTrack – Workflow error reports (`ctErrorReport001`)       | Stage 15.9: error workflow of all the others    |

Since Stage 15.9 the credential has to be selected in **every** HTTP Request node that calls
`/automation/v1/*` (not in "POST to the receiving endpoint", which has none).

## Overdue training notices (Stage 15.5)

`overdue-training.json` calls `POST /automation/v1/jobs/overdue-training/run` every day at 06:15 UTC
(or by hand). Select the same OAuth2 credential in its HTTP Request node. The database function
`app.automation_create_overdue_notices` decides everything (decision E5 in
[stage-15.1-design.md](stage-15.1-design.md)); n8n only starts it and sees counts.

- **Idempotency-Key** `overdue-training:<UTC date>:<batch>`. A retry or a second run on the same day
  repeats the same keys: a finished batch is only replayed (`state: "done"`), a failed one runs
  again. While the answer says `more: true` the next batch key follows (at most 20 a day).
- **No duplicates:** each notice has a unique key per person – `overdue:<cohort>:<last day>:1|7`
  for learners, `overdue-summary:<Monday>` for the weekly summary.
- **Retries:** the HTTP node tries 3 times, 5 seconds apart (409 busy, 429, 503, network errors);
  then the run fails and can simply be started again.
- The run data holds counts only: no names, e-mails, tokens or ids of people.

> **Warning:** `npm run automation:gateway` uses the **development** database. Running this
> workflow against it creates real in-app notices for the development users. The Stage 15.5 checks
> ran it only against `credentialtrack_test` with controlled data.

## Notification e-mails (Stage 15.6)

`notification-emails.json` calls `POST /automation/v1/jobs/notification-emails/run` every 5 minutes
(inactive; or by hand), with the key `notification-emails:<UTC minute>:<batch>`. CredentialTrack
queues e-mail copies of the allowed reminder notices (only for people who switched reminder
e-mails on), renders them, sends them through its e-mail adapter and records every result
(`src/server/automation/email.ts`, `app.automation_claim_emails` /
`app.automation_record_email_result` in 0060). n8n sees counts only; `attention: true` means
some e-mails failed, were dead-lettered or ended `unknown`.

- **Gate:** the job exists only while `AUTOMATION_EMAIL_ALLOWED=true` (otherwise 404). Locally it
  uses the **fake sender**, which keeps messages in memory and never sends anything.
  `AUTOMATION_EMAIL_PROVIDER=ses` and any open gate in production stop the API from starting.
- **States:** `pending` -> `sending` (2-minute lease) -> `sent` (only with the provider's message
  id) | `retrying` (1 m, 5 m, 30 m, 2 h; then `dead_lettered`, 5 attempts) | `failed` (refused,
  invalid address, template problem) | `unknown` (outcome unclear: never resent).
- **No duplicates:** one e-mail per notification (unique), a claim token per attempt, and
  `unknown` is final.
- **Content:** a generic sentence and a link per kind (decision E2): no names, titles, dates or
  organization names. Text and HTML versions.

> **Warning:** do not open the gate with `npm run automation:gateway`: it uses the **development**
> database. The Stage 15.6 checks ran only against `credentialtrack_test`.

## Scheduled reports (Stage 15.7)

People schedule a report on the Reports page ("Schedule this view": the report and filters on
screen, CSV or PDF, weekly on a weekday or monthly on day 1–28, UTC) and manage schedules on the
Exports page. Two inactive workflows start the work; CredentialTrack does everything else
(decision E6 in [stage-15.1-design.md](stage-15.1-design.md)):

- `scheduled-reports.json` – every hour at minute 5 (UTC), `POST /automation/v1/jobs/scheduled-reports/run`,
  batches of 100 (the API's limit), key `scheduled-reports:<UTC hour>:<batch>`.
  `app.automation_queue_scheduled_reports` queues a normal export **as the schedule's owner**
  through the existing export queue, limits and request hash, and records one run per schedule and
  UTC day. A schedule whose owner lost the role is paused. Schedules over the export limits
  (2 active per person, 5 per organization) wait for the next hour; a batch that made no progress
  ends the loop.
- `report-notices.json` – every 15 minutes, `POST /automation/v1/jobs/report-notices/run`, key
  `report-notices:<UTC minute>:<batch>`. When the export is ready (or failed) the owner gets one
  in-app notice that leads to the Exports page. No e-mail, no attachment.
- The existing export worker builds the files; they are downloaded only by the owner through the
  existing download route (fresh check, link valid 5 minutes). n8n sees counts only.

> **Warning:** `npm run automation:gateway` uses the **development** database. Running these
> workflows against it queues real exports for development users. The Stage 15.7 checks ran only
> against `credentialtrack_test`.

**Accepted on 19 December 2026.** Checks, all on `credentialtrack_test` with test accounts:

- 38 of 38 end-to-end checks with the real export worker (`npm run exports:worker -- --once`):
  n8n → local gateway → Automation API → queue → worker → CSV/PDF → download. One export per due
  schedule; each organization's file holds only its own data; the scheduled CSV is byte for byte
  the manual export; only the owner can download; expired and changed links are refused; one
  notice per export; a second run creates nothing new; n8n data and logs hold no report contents
  or personal data.
- 31 of 31 browser checks on the Reports and Exports pages, at desktop and phone width: create,
  pause, resume, delete, roles, other organizations, error messages.
- 336 targeted tests, full suite 4,266 tests, TypeScript clean, lint 0 errors (2 older warnings).

Not tested yet: the hourly and 15-minute schedules themselves (the workflows stay inactive and
were started by hand); PDFs were compared by text, not bytes (each holds its creation time); the
development server needed a memory cap (`--max-old-space-size=1536`) on this computer; nothing
ran on AWS, against the development database or with real e-mail.

## Orchestration workflows (Stage 15.9)

Four more inactive workflows. They call only the existing Automation API routes (Stage 15.4) with
the OAuth2 credential; every decision stays in the database functions of migration 0060.

| Workflow                     | Schedule (UTC)      | API calls                                                                                                     | Idempotency-Key                                                                   |
| ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `certificate-reminders.json` | daily 05:45         | `POST /automation/v1/jobs/certificate-expiry-flags/run`, then `.../jobs/certificate-reminders/run` (500 each) | `certificate-expiry-flags:<date>:<batch>`, `certificate-reminders:<date>:<batch>` |
| `webhook-time-events.json`   | hourly at minute 20 | `POST /automation/v1/jobs/webhook-time-events/run` (500)                                                      | `webhook-time-events:<YYYY-MM-DDTHH>:<batch>`                                     |
| `webhook-deliveries.json`    | every minute        | `POST /automation/v1/webhook-deliveries/claim` `{ "limit": 1 }`, then `POST .../{deliveryId}/result`          | none (the claim token decides)                                                    |
| `workflow-errors.json`       | on any failure      | `POST /automation/v1/workflow-errors` `{ workflow, errorCode }`                                               | none (at most 100 kept per hour)                                                  |

**Certificate expiry reminders.** First the expiry flags (90/60/30 days, expired), then the in-app
reminders (certificate expiry and cohort ending) of `app.create_due_reminders`; each loops while
the answer says `more` (at most 20 batches). A second run on the same day replays (`state: "done"`).

**Webhook time events.** `app.automation_emit_time_events` queues `certificate.expiring`,
`certificate.expired` and `training.overdue` once per dedupe key, and only for organizations with
an active endpoint that listens for the event. The deliveries are sent by the next workflow.

**Outgoing webhook deliveries** (design 4.3), one delivery at a time, at most 20 per run:

1. Claim one due delivery (5-minute lease, new claim token). Nothing due: the run ends.
2. "Check the claim" accepts only the documented answer: https URL without credentials, the six
   signed headers, a string body, POST, `timeoutMs` 10000.
3. "POST to the receiving endpoint" sends the request **exactly** as CredentialTrack signed it: no
   credential, no retry, no redirects, 10 s timeout. n8n never sees a signing secret.
4. "Result of the send" keeps only the status code or one error code (`timeout`, `dns_error`,
   `connection_refused`, `tls_error`, `response_too_large`, `network_error`) and the duration;
   the receiver's body and headers are dropped.
5. The result goes to the API with the claim token. The database decides: 2xx succeeded, 410 gone
   (endpoint disabled), 3xx refused, anything else retried after 1 m, 5 m, 30 m, 2 h, 6 h, 12 h,
   24 h, then dead-lettered (8 attempts, audit event); 5 dead letters disable the endpoint.
   409 `claim_lost` (another claim took over, or a retried call was already recorded) is fine.

Safe failures: a crash after a claim leaves the delivery under its lease; when it runs out the
backend retries it. A failed result report stops the run the same way. Receivers drop duplicates by
`X-CT-Delivery-Id`. This workflow stores **no run data at all**, also not of failed runs
(`saveDataErrorExecution: none`), because a run holds the claim token and the payload ids.

**Workflow error reports** (design 4.5, layer 3). Every other workflow names `ctErrorReport001`
in its settings. It sends two codes: the workflow (`webhook_deliveries`, …) and an error code
(`unexpected_answer`, `result_not_recorded`, `api_http_<status>`, `api_unreachable` or
`workflow_failed`) – never the error message or node data. The backend stores them as
`workflow_error` rows. n8n 3.6.8 runs an error workflow only when it is **active** and only for
runs that are not started from the command line, so with everything inactive nothing is reported.

> **Warning:** `npm run automation:gateway` uses the **development** database, and the delivery
> workflow sends real HTTP requests to the endpoints saved there. Do not run these workflows
> against it. The Stage 15.9 checks ran only against `credentialtrack_test`.

**Checked on 19 December 2026** (local, synthetic data, `credentialtrack_test` only; nothing
activated in the local n8n):

- In the local n8n (`n8n execute`): certificate workflow twice (second run replayed, one reminder
  per person, no duplicates); time events (an event only for the organization that listens); the
  delivery workflow end to end – claim → send → `dns_error` → `retrying`; an immediate second run
  sent nothing; a due retry → attempt 2 → next in 5 minutes; the last attempt → `dead_lettered`
  with its audit event. The endpoint hosts used an undelegated `.zz` name, so the DNS lookup
  failed and **no request left the computer**.
- The send node against a local receiver on `127.0.0.1` in a temporary n8n container: byte-exact
  body (also non-ASCII), the six headers, 302 not followed, 410/500 reported, 10 s timeout,
  refused connection and DNS errors mapped to codes.
- The error workflow in a temporary `--rm` n8n container (activated there only): an API 400 after
  3 tries and an unexpected answer were each stored as two codes.
- n8n's stored runs, event logs and container logs, and the gateway log: no e-mail addresses,
  hosts, claim tokens, signatures, payload fields, tokens or secrets.

Two defects were found and fixed by these checks: the result URL had no expression, and the n8n
Code-node sandbox has no `URL` class (the test helper now hides it as n8n does).

## Security settings (docker-compose.n8n.yml)

- Editor published on `127.0.0.1:5678` only; login required (owner account); public REST API off.
- Image pinned by version **and** digest; changing it needs approval.
- Own network and own SQLite storage: no database credentials, no route to the database container.
- `N8N_ENCRYPTION_KEY` from the git-ignored `.env.n8n`; never in the compose file or a workflow.
- Nodes cannot read environment variables; command, SSH, file and Git nodes are removed;
  community packages are off.
- No saved data of successful or manual runs; failed runs are pruned after 7 days; `warn` logs.
- No telemetry, version checks, templates or personalisation calls.
- Container: all Linux capabilities dropped, `no-new-privileges`.
- `N8N_SECURE_COOKIE=false` because the editor is plain http on localhost. In AWS (15.12) there
  is no public editor at all.

## Limitations

- **Database connection for the gateway.** The automation role's password is a server-wide role
  setting, so it also works on `credentialtrack_test`. Checks against the test database run the
  gateway with the test harness's admin login switched to the automation role
  (`-c role=credentialtrack_automation`).
- The weekly summary is sent once per person and week: learners who become overdue later in the
  same week are counted in the next week's summary (they get their own notice at once).
- The gateway stands in for API Gateway and Cognito locally; it is not deployed anywhere.
- n8n 3.6.8 warns that its internal task-runner mode is deprecated, and that Python is missing
  (Python Code nodes are not used). Both are harmless locally.
- Email stays off (`AUTOMATION_EMAIL_ALLOWED` unset). The Amazon SES adapter
  (`src/server/automation/email-ses.ts`) is built and tested with a fake transport but not
  enabled: it needs the `@aws-sdk/client-sesv2` package, SES production access and a verified
  domain, each with approval.
- People cannot switch reminder e-mails on yet: there is no preference page
  (`app.set_email_preference` exists). Without it nobody receives e-mail.
- **Stage 15.9 gaps:**
  - The plan's "incoming webhooks from the backend checked with HMAC in a JavaScript Code node"
    has no backend sender: CredentialTrack never calls n8n. No such workflow was built (it would
    need a new backend contract first).
  - A successful send to a real https receiver was not run through n8n (it would be an external
    delivery). Success is covered by the database tests and the local-receiver probe.
  - The n8n HTTP node reads the whole receiver answer into memory before it is dropped; it has no
    size limit, so `response_too_large` is never reported by n8n.
  - The URL is checked when an endpoint is saved, not again by n8n before sending (DNS
    rebinding). Network egress controls belong to Stage 15.11.
  - The error workflow reports nothing while it is inactive, and the n8n command line never calls
    it. `retention-cleanup` has no workflow yet.
