# Stage 15.1 – Automation with n8n: design and architecture

Status: **DESIGN FOR REVIEW – nothing built.** Written 18 December 2026.

Update 19 December 2026: the design was approved and 15.2–15.7 are built locally; **15.7
(scheduled reports) is accepted.** Progress: [progress-report.md](progress-report.md); checks:
[local-n8n.md](local-n8n.md).

Based on [stage-15-automation-plan.md](stage-15-automation-plan.md) (the agreed plan). The exact
proposed SQL is in [stage-15.1-proposed-migration-0060.sql](stage-15.1-proposed-migration-0060.sql).
That file is in `docs/` on purpose: Drizzle never reads it and nothing runs it.

What was **not** done in Stage 15.1: no migration file, no database change, no package or Docker
image installed, no AWS or Bedrock call, no infrastructure, no commit or push. The three
uncommitted hosting documents were not opened for editing.

---

## 1. What already exists (reused, not built again)

| Existing part                                             | Where                                                                                            | How Stage 15 uses it                                                                                                        |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| In-app reminders: certificate expiry and cohort ending    | 0058 `app.create_due_reminders`, [worker.ts](../src/server/reminders/worker.ts) (15a, `5a0fd0b`) | Unchanged. n8n calls it on a schedule through the automation API (E4). The 15a EventBridge stack stays **not deployed**.    |
| Certificate expiry flags                                  | 0032 `app.flag_certificate_expiry`, [certificate-expiry.ts](../src/lambda/certificate-expiry.ts) | Unchanged. Also scheduled by n8n.                                                                                           |
| Notifications table, bell, unique `reminder_key`          | 0045, 0046, 0058                                                                                 | New kinds `training_overdue`, `overdue_summary`, `scheduled_report` use the same table, key and rules.                      |
| Report exports queue + worker + download route            | 0036, [src/lib/report-exports/](../src/lib/report-exports/)                                      | Scheduled reports put a normal export in the **same** queue; the existing worker builds it; the existing page downloads it. |
| Integrations, acting Owner/Admin, scopes, guard           | 0048 `app.integration_guard`, Stage 13 D3                                                        | A webhook endpoint belongs to an integration. Every delivery is checked again with the same guard.                          |
| KMS envelope encryption of signing secrets                | [envelope.ts](../src/server/integrations/envelope.ts), Stage 13 D4                               | Same code, new purpose `outgoing-webhook-signing-secret` (a separate secret from the inbound one).                          |
| Signature scheme `generic_hmac_v1`                        | [signature.ts](../src/server/integrations/webhooks/signature.ts)                                 | Outgoing deliveries use the **same headers and format**, so customers verify both directions the same way.                  |
| Queue pattern: claim token, lease, retries, dead letter   | 0049 inbound events, 0054 lease                                                                  | Copied for `webhook_deliveries` (same states, same rules).                                                                  |
| Cognito client credentials + resource server + authorizer | Stage 13 D2, [integration-authorizer.ts](../src/lambda/integration-authorizer.ts)                | One extra app client for n8n and two new scopes on the same resource server; same API Gateway.                              |
| CI (no secrets, never deploys)                            | [.github/workflows/ci.yml](../.github/workflows/ci.yml)                                          | New tests run there. n8n itself is **not** started in CI.                                                                   |

Nothing in Stage 15 changes how a person signs in, how RLS works for people, or any Stage 13/14
table.

---

## 2. Decisions E1–E9 (final proposal)

"Change" = what differs from the plan after reviewing the code.

| #   | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Change from plan                                                                                                         | Needs you                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| E1  | **Licence.** n8n Community Edition under the Sustainable Use License, used only by us, as an internal back-office scheduler. Customers never log in to n8n, never see it, never build workflows, and n8n never holds a customer's credentials. Build and test locally only until n8n confirms in writing.                                                                                                                                                                                              | Added the "never holds customer credentials, never visible to customers" rules, which keep us closest to "internal use". | Send the question to n8n (Section 11).              |
| E2  | **Email.** Stage 15 delivers everything **in the app** (bell). Email is optional and off by default: a gate `AUTOMATION_EMAIL_ALLOWED` like the Bedrock gate, a fake sender locally, SES only after SES production access. An email would say only "You have a new notification in CredentialTrack" + link: no names, titles, dates or report content.                                                                                                                                                 | Email content limited to a generic notice. Reminders do not depend on email.                                             | SES production access, only if you want email.      |
| E3  | **One platform automation client.** One Cognito app client for n8n (client credentials), scopes `automation.jobs` and `automation.webhooks` on the existing resource server. It is **not** an integration and is not stored in the integrations table: the authorizer recognises it by its configured client id. A new database login role `credentialtrack_automation` can only run the `app.automation_*` functions, which never accept an organization id and return ids/counts only.               | Two narrow scopes instead of one; separate DB role (like the three Stage 13 roles).                                      | Role creation (bootstrap) = DB role change.         |
| E4  | **n8n owns all schedules.** Reminders, expiry flags, overdue notices, scheduled reports, webhook time events, delivery sending, cleanup. The Stage 15a EventBridge stack stays in the code but is not deployed. The database functions decide everything, so a missed n8n run is simply made up by the next one.                                                                                                                                                                                       | None.                                                                                                                    | –                                                   |
| E5  | **Overdue training.** Overdue = cohort's last day has passed (UTC), the enrollment is still active (not completed, not withdrawn), cohort active or completed, program active. Learner: one notice 1 day after and one 7 days after the last day (only the current one; nothing after 30 days). Weekly summary (count only, one per ISO week): to the organization's active coordinators; if it has none, to its active owners and admins. Same organization only; one notice per recipient per week.  | Defined "current window" and the 30/90-day limits; summary is weekly; owner/admin fallback.                              | Decided: coordinators, else owners/admins (Sec 12). |
| E6  | **Scheduled reports.** Owner, admin or coordinator schedules a weekly (weekday) or monthly (day 1–28) organization report (completion, cohorts, learners, certificates; CSV or PDF). The run is a normal export **as the schedule's owner**, through the existing queue and limits. When it is ready (or failed) the owner gets an in-app notice that leads to the existing exports page. No attachments, no email. If the owner loses the role, the schedule pauses.                                  | Day 29–31 refused (not every month has them). Limits: 5 per person, 25 per organization.                                 | –                                                   |
| E7  | **Outgoing webhooks.** Owners/admins add an HTTPS endpoint to an integration and choose events. The database records the event and one delivery per endpoint. n8n asks the backend for due deliveries; the backend signs each one (endpoint secret, KMS) and returns a ready-signed request; n8n sends it (10 s timeout, no redirects) and reports the result; the **database** decides retry, dead letter or success. Private/internal addresses refused at save time **and** blocked by the network. | Separate signing secret per endpoint (not the inbound secret). Network isolation of the n8n task is required (T3).       | –                                                   |
| E8  | **Hosting.** n8n on ECS Fargate, 0.5 vCPU / 1 GB, 1 task, public subnet with **no inbound rule** (the VPC has no NAT gateway – keeping it that way avoids about US$35+/month), its own database and login role on the existing RDS, encryption key + DB password + Cognito client secret in Secrets Manager. No public page; admin access only through an SSM/ECS Exec port forward.                                                                                                                   | Clarified "no NAT", "no inbound", three secrets.                                                                         | Later, at deployment time (Stage 15.12).            |
| E9  | **Images.** `n8nio/n8n` pinned by version **and digest**; Mailpit optional for local email tests. No community nodes; only built-in Schedule, HTTP Request, Error Trigger, IF/Code nodes. Any new image needs approval.                                                                                                                                                                                                                                                                                | Pin by digest; no community nodes.                                                                                       | Approve the image when Stage 15.2 starts.           |

### 2.1 E2 e-mail details (decided)

| Rule                | How it is enforced                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backend-owned       | The automation API Lambda queues, claims, sends (adapter: fake locally, SES behind the production gate) and records results. n8n only starts the job and sees counts.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Allowlist           | Only `certificate_expiry`, `cohort_ending`, `training_overdue`, `overdue_summary`. Enforced in the **database**: `app.email_notification_kind_allowed` (queue and claim) and a CHECK on `email_deliveries.notification_kind`. Assessment notifications are never e-mailed. `scheduled_report` notices stay in-app only (E6: no email). Not an n8n filter.                                                                                                                                                                                                                                                                                                                                                                                                        |
| Preference          | `email_preferences` per person and organization; **no row = off** (opt-in). Changed only by the person through `app.set_email_preference` (audited). Checked when queuing **and** again when claiming. In-app notifications never depend on it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Definite failures   | Provider refused (`permanent` → `failed`) or definitely did not accept (`retryable` → retry 1 m, 5 m, 30 m, 2 h, then `dead_lettered`). Recipient inactive, preference off, kind not allowed or notification already read → `failed` with a code (nothing was sent).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Uncertain result    | Lease ran out during a send, or the adapter cannot tell → status **`unknown`** (`lease_expired` or `result_unknown`). A `sent` or `retryable` result that arrives after the lease ran out is not accepted: the row becomes `unknown` (`lease_expired`), checked with `clock_timestamp()` after the row lock. Final: never resent automatically, never counted as failed. Kept for investigation: attempts, `last_attempt_started_at`, reason code, notification kind, organization and user ids (90 days).                                                                                                                                                                                                                                                       |
| `unknown` follow-up | **Stage 16 operational requirement:** `unknown` deliveries must become visible to authorized administrators (monitoring alarm and/or an admin page) so they can be investigated. The 90-day retention stays. No automated process – queue, claim, result, retry, replay, dead letter or clean-up – can resend an `unknown` e-mail: the queue makes at most one row per notification and only for notifications under 24 hours old, the claim takes only `pending`/`retrying` rows, the result accepts only `sending` rows, clean-up only fails waiting rows or deletes finished rows after 90 days, and 0060 has **no** e-mail replay function. Any future resend must be an explicit, audited action by an authorized person, designed and approved separately. |
| Real sending        | Stays disabled until (1) the preference page exists and is tested, (2) SES production access is granted, (3) you approve it separately.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

---

## 3. Concerns found

### Technical

1. **Report export guard needs a session.** The export guard (0036) checks the session's
   organization and user. The scheduled-report job sets them for its own transaction only, the
   same way the integration processor already does (0049/0054). Tested in 15.3.
2. **New enum values cannot be used in the migration that adds them.** 0060 adds three
   notification kinds, so the reminder CHECK constraint is written by shape (key prefix), not by
   kind. The staged migrator already ends a stage after every `ADD VALUE` migration, so 0060
   becomes its own stage automatically.
3. **Triggers on `certificates` and `enrollments`.** Every certificate or enrollment change now
   also runs one indexed lookup ("does anyone listen?"). When no endpoint listens, nothing is
   written. When one does, the event is written in the **same transaction** – the event exists
   only if the change was committed (no lost or ghost events). Cost: a bulk enrollment of 5,000
   learners with 2 endpoints writes 5,000 events + 10,000 deliveries. Acceptable; measured in 15.3.
4. **Cross-organization queries.** Overdue notices, scheduled reports and time events scan all
   organizations, like 0058. Same protections: batch limit, SKIP LOCKED, lock timeout 2 s,
   `force_custom_plan`. Measured with 20,000 learners as in 15a.
5. **Drizzle limits.** `ON DELETE SET NULL (export_id)` (only one column of a composite key) and
   the shape CHECK are hand-written, as 0058 already does.
6. **n8n holds a signed request for up to 5 minutes.** Lease 5 minutes, at most 10 per claim,
   10 s timeout each. A late report after the lease was taken over is refused (`claim_lost`);
   the receiver may then get the same delivery twice – that is why every delivery has a stable
   `X-CT-Delivery-Id` that receivers must use to drop duplicates ("at least once").

### Security

7. **SSRF (n8n sending to a customer address).** The address check at save time cannot stop DNS
   tricks (a name that later resolves to `10.x` or `169.254.169.254`). Real protection is the
   network: the n8n task's security group allows outbound only to 443 on the internet and 5432 to
   the n8n database; a network ACL on its subnet denies the VPC range and link-local addresses
   except that one database port. n8n's HTTP node is set to _not follow redirects_. Without this
   network setup, E7 must not go live.
8. **Secrets in n8n logs.** n8n never receives a signing secret, a database password of our app
   database, or any personal data – only ids, counts and ready-signed requests. The only secret
   in n8n is its own Cognito client secret (stored in n8n's encrypted credential store; the n8n
   encryption key comes from Secrets Manager). Execution data: not saved for successful runs,
   errors kept 7 days.
9. **Two directions, two secrets.** If the same secret signed inbound and outbound messages, a
   captured outbound message could be replayed inbound. Separate secrets with a different KMS
   purpose prevent that.
10. **Event payloads contain a learner id** (a random UUID, no name/email). The receiving
    integration must already have `enrollments.read` or `certificates.read` to subscribe, i.e.
    it could read the same data through the existing API. No names, e-mails, certificate numbers,
    titles or files are ever sent.

### Licensing

11. **n8n Sustainable Use License** allows use for "internal business purposes". Using n8n as a
    hidden scheduler/sender inside our own SaaS is, in our reading, internal – but n8n's own FAQ
    treats some "n8n powers a product feature" cases as needing a commercial licence. **This is not
    settled until n8n answers in writing.** Fallback if they say no: the same backend API is
    called by plain scheduled Lambdas (the 15a pattern) – no rewrite of the database or API.

### Cost

12. Fargate ~US$18–22/month (region-dependent; check the AWS calculator for ap-southeast-2),
    Secrets Manager 3 × US$0.40, CloudWatch Logs ~US$1, Cognito M2M token requests (n8n caches
    the 1-hour token: ~24/day, cents), KMS decrypts (cents). **About US$21–25/month**, slightly
    above the plan's US$18–20 because of the 3 secrets and logs. No NAT gateway.

---

## 4. Architecture

### 4.1 Components

```mermaid
flowchart LR
  subgraph Customer["Customer systems"]
    RX["Webhook receiver<br/>(HTTPS, verifies X-CT-Signature)"]
  end

  subgraph AWS["AWS account (ap-southeast-2)"]
    subgraph VPC["VPC (no NAT)"]
      subgraph Pub["Public subnet - n8n only, NO inbound"]
        N8N["n8n on ECS Fargate<br/>0.5 vCPU / 1 GB<br/>Schedule + HTTP Request + Error Trigger"]
      end
      subgraph Iso["Isolated subnet"]
        RDS[("RDS PostgreSQL 17<br/>credentialtrack DB<br/>+ separate n8n DB")]
      end
      WEB["Web app (ECS)<br/>Settings > Webhooks<br/>Settings > Scheduled reports"]
    end
    APIGW["API Gateway (existing)<br/>/v1/* integrations<br/>/automation/v1/* NEW"]
    AUTHZ["Lambda authorizer (existing)<br/>+ automation client check"]
    AUTO["Automation API Lambda (NEW)<br/>DB role credentialtrack_automation"]
    COG["Cognito user pool<br/>resource server credentialtrack-api<br/>+ n8n app client (client credentials)"]
    KMS["KMS key (existing, Stage 13)"]
    SM["Secrets Manager<br/>n8n encryption key, n8n DB password,<br/>n8n Cognito client secret"]
    WORKER["Report export worker (existing)"]
  end

  N8N -- "1 token (client credentials)" --> COG
  N8N -- "2 HTTPS + Bearer token" --> APIGW
  APIGW --> AUTHZ
  APIGW --> AUTO
  AUTO -- "app.automation_* only" --> RDS
  AUTO -- "Decrypt endpoint secret" --> KMS
  N8N -- "own DB only (5432)" --> RDS
  N8N -- "3 signed POST (no redirects)" --> RX
  WEB --> RDS
  WEB -- "GenerateDataKey (seal secret)" --> KMS
  WORKER --> RDS
  SM -. "at task start" .-> N8N
```

Rules shown by the picture:

- n8n talks to **three** things only: Cognito (token), our API Gateway, customer webhook
  addresses – plus its **own** database. It never connects to the CredentialTrack database.
- The automation Lambda is the only place that decrypts an outgoing signing secret, and only for a
  delivery it has just claimed.
- The web app seals new secrets (KMS GenerateDataKey) exactly as Stage 13 does.

### 4.2 Data flow: scheduled job (reminders, overdue, reports, time events, cleanup)

```mermaid
sequenceDiagram
  autonumber
  participant S as n8n Schedule
  participant A as Automation API
  participant D as PostgreSQL
  S->>A: POST /automation/v1/jobs/overdue-training/run<br/>Idempotency-Key: overdue:2026-12-19T06:00Z:1<br/>{batchSize: 500}
  A->>D: app.automation_job_begin(job, key) -> run id + execution number
  alt key already succeeded
    D-->>A: done + stored counts
    A-->>S: 200 same counts (nothing runs again)
  else new or earlier failure
    Note over A,D: one transaction: job function + job_finish
    A->>D: app.automation_create_overdue_notices(500)
    D-->>A: checked, created, ... (counts only)
    A->>D: app.automation_job_finish(run, execution, ok, counts)
    alt finish returned false (a newer execution took over)
      A->>D: ROLLBACK (nothing of this run is kept)
      A-->>S: 409 superseded
    else recorded
      A->>D: COMMIT
      A-->>S: 200 {counts, more: checked = batchSize}
    end
  end
  S->>S: more = true? call again with key ...:2 (max 20 calls)
```

### 4.3 Data flow: outgoing webhook

```mermaid
sequenceDiagram
  autonumber
  participant U as Coordinator (web)
  participant D as PostgreSQL
  participant N as n8n (every minute)
  participant A as Automation API
  participant K as KMS
  participant R as Customer receiver
  U->>D: complete enrollment (normal page)
  D->>D: trigger: outgoing_event_emit (same transaction)<br/>event + 1 delivery per listening endpoint
  N->>A: POST /automation/v1/webhook-deliveries/claim {limit: 10}
  A->>D: app.automation_claim_deliveries(10) (lease 5 min, guard re-check)
  A->>D: app.automation_delivery_secrets(id, claimToken)
  A->>K: Decrypt (context: org, endpoint, secret ids)
  A-->>N: [{deliveryId, claimToken, url, headers incl. X-CT-Signature, body}]
  N->>R: POST url (10 s timeout, no redirects)
  R-->>N: 2xx / 4xx / 5xx / timeout
  N->>A: POST /automation/v1/webhook-deliveries/{id}/result {claimToken, httpStatus | errorCode, durationMs}
  A->>D: app.automation_record_delivery_result(...)
  D-->>A: succeeded / retrying (next time) / dead_lettered / failed
```

### 4.4 Data flow: scheduled report

```text
n8n (hourly) -> jobs/scheduled-reports/run -> app.automation_queue_scheduled_reports
      -> report_exports row (queued, requester = schedule owner)  [existing queue]
existing export worker -> builds file as the owner -> ready (or failed)
n8n (every 15 min) -> jobs/report-notices/run -> app.automation_notify_scheduled_reports
      -> notification 'scheduled_report' -> bell -> existing exports page -> existing download route
```

### 4.5 Error and retry handling (three layers)

| Layer                  | What retries                                                                   | Who decides                                   |
| ---------------------- | ------------------------------------------------------------------------------ | --------------------------------------------- |
| n8n → automation API   | n8n HTTP node: 3 tries, 30 s apart, **same Idempotency-Key**                   | Database (`automation_job_runs`): never twice |
| Delivery to customer   | 8 attempts: now, 1 m, 5 m, 30 m, 2 h, 6 h, 12 h, 24 h (~45 h)                  | Database (`webhook_deliveries`)               |
| Whole workflow failure | n8n Error Trigger workflow → `POST /automation/v1/workflow-errors` (code only) | Stored 90 days; Stage 16 alarms on it         |

If n8n is down for a day, nothing is lost: reminders/overdue/report jobs are "what is due now",
deliveries wait (and fail as `expired` only after 72 hours), and the next run catches up.

---

## 5. Event catalogue (outgoing webhooks)

Common envelope (body, JSON, UTF-8, ≤ 4 KB):

```json
{
  "id": "evt_<uuid>",
  "type": "certificate.issued",
  "occurredAt": "2026-12-19T06:00:00.000Z",
  "organizationId": "<uuid>",
  "data": { "...": "ids and codes only (table below)" }
}
```

Headers (same scheme as inbound, `generic_hmac_v1`):

| Header             | Value                                                                                   |
| ------------------ | --------------------------------------------------------------------------------------- |
| `Content-Type`     | `application/json`                                                                      |
| `User-Agent`       | `CredentialTrack-Webhooks/1`                                                            |
| `X-CT-Event`       | the event type                                                                          |
| `X-CT-Delivery-Id` | delivery uuid – **stable across retries** (receivers drop duplicates by it)             |
| `X-CT-Timestamp`   | Unix seconds at signing (receivers should refuse > 5 minutes old)                       |
| `X-CT-Signature`   | `v1=<hex>` HMAC-SHA256 of `{timestamp}.{deliveryId}.{body}`; two values during rotation |

| Event                  | When                                                        | Source                | `data` fields                                                          | Needs scope         | Once per                  |
| ---------------------- | ----------------------------------------------------------- | --------------------- | ---------------------------------------------------------------------- | ------------------- | ------------------------- |
| `certificate.issued`   | a valid certificate is created                              | trigger               | certificateId, enrollmentId, programId, learnerId, issuedAt, expiresAt | `certificates.read` | certificate               |
| `certificate.revoked`  | valid → revoked                                             | trigger               | certificateId, enrollmentId, programId, learnerId, revokedAt           | `certificates.read` | certificate               |
| `certificate.expiring` | valid certificate expires within 30 days                    | n8n job (time events) | certificateId, enrollmentId, programId, learnerId, expiresAt           | `certificates.read` | certificate + expiry date |
| `certificate.expired`  | expiry passed (sent up to 7 days late, then never)          | n8n job               | certificateId, enrollmentId, programId, learnerId, expiresAt           | `certificates.read` | certificate + expiry date |
| `enrollment.created`   | learner enrolled (web, API or integration)                  | trigger               | enrollmentId, cohortId, learnerId, status                              | `enrollments.read`  | enrollment                |
| `enrollment.completed` | active → completed                                          | trigger               | enrollmentId, cohortId, learnerId, status                              | `enrollments.read`  | each change               |
| `enrollment.withdrawn` | → withdrawn                                                 | trigger               | enrollmentId, cohortId, learnerId, status                              | `enrollments.read`  | each change               |
| `training.overdue`     | cohort ended, enrollment still active (up to 30 days after) | n8n job               | enrollmentId, cohortId, learnerId, dueDate                             | `enrollments.read`  | enrollment + due date     |
| `webhook.ping`         | admin presses "Send test" (max 5/hour/endpoint)             | web                   | endpointId                                                             | –                   | each press                |

Never in a payload: names, e-mails, phone numbers, certificate numbers or titles, cohort or
program names, hours, evidence, files, assessment answers, notes, assistant text.

---

## 6. Automation API contract

Base: existing API Gateway, prefix `/automation/v1`. Authentication: Cognito access token
(client credentials) of **the one configured automation client**. The authorizer rejects any
other client on these routes even if a token somehow carries the scope, and rejects the
automation client on `/v1/*` integration routes.

| Route                                                | Scope                 | Body                                                                          | Success response (200)                                                                                            |
| ---------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /automation/v1/health`                          | either                | –                                                                             | `{ "ok": true }` (database reachable)                                                                             |
| `POST /automation/v1/jobs/{job}/run`                 | `automation.jobs`     | `{ "batchSize": 1..1000 }` (optional, default 500)                            | `{ "job", "runId", "state": "started" \| "done", "counts": {...}, "more": boolean }`                              |
| `POST /automation/v1/webhook-deliveries/claim`       | `automation.webhooks` | `{ "limit": 1..10 }`                                                          | `{ "deliveries": [ { deliveryId, claimToken, attempt, url, method: "POST", headers, body, timeoutMs: 10000 } ] }` |
| `POST /automation/v1/webhook-deliveries/{id}/result` | `automation.webhooks` | `{ "claimToken", "httpStatus"?: 100..599, "errorCode"?: code, "durationMs" }` | `{ "status": "succeeded" \| "retrying" \| "failed" \| "dead_lettered", "nextAttemptAt"? }`                        |
| `POST /automation/v1/workflow-errors`                | `automation.jobs`     | `{ "workflow": code, "errorCode": code }`                                     | 202 `{ "recorded": boolean }`                                                                                     |

`{job}` ∈ `certificate-reminders` (→ `app.create_due_reminders`), `certificate-expiry-flags`
(→ `app.flag_certificate_expiry`), `overdue-training`, `scheduled-reports`, `report-notices`,
`webhook-time-events`, `notification-emails` (only while the e-mail gate is open: queue, claim, send
through the backend e-mail adapter, record the result – the addresses never leave the backend;
n8n sees counts only; allowlist, preference and `unknown` rules in Section 2.1),
`retention-cleanup`.

Rules for every route:

- `Idempotency-Key` header **required** on `jobs/*/run` (`^[A-Za-z0-9:._-]{8,100}$`); same key
  → same stored answer, never a second run; same key for another job → 400.
- **Job fencing (fenced transaction).** `app.automation_job_begin` runs and commits in its **own**
  transaction (returns run id + execution number). The job function and
  `app.automation_job_finish(run, execution, …)` then run together in **one** transaction. If
  `job_finish` returns `false` (the run was restarted by a newer execution), the API rolls that
  transaction back completely – none of the old worker's database changes are kept – and answers
  `409 superseded`. For `notification-emails` only the queue step is inside this transaction.
- **Time limits.** The Automation API Lambda timeout is **30 s**. The database role
  `credentialtrack_automation` has `statement_timeout` and `idle_in_transaction_session_timeout`
  of **60 s** (Section 8). Both are far below the 2-minute e-mail lease and the 15-minute
  stale-run restart, so a worker that died cannot commit anything after its run was restarted.
- **Not covered by the job fence – unchanged own guarantees:** e-mail sends are **at most once**
  per notification (claim, send and result in the same Lambda invocation; claim token; 2-minute
  lease; an expired lease becomes `unknown` and is never resent). Webhook sends are **at least
  once** (claim token; 5-minute lease; 10 s request timeout; receivers drop duplicates by
  `X-CT-Delivery-Id`).
- Request body ≤ 4 KB, `Content-Type: application/json`, unknown fields refused (zod strict).
- `errorCode` from a fixed list: `timeout`, `network_error`, `dns_error`, `tls_error`,
  `connection_refused`, `response_too_large`, `address_refused`. n8n never sends the response
  body or error text.
- Error answers are codes only: `400 invalid_request`, `401 unauthorized`, `403 forbidden`,
  `404 not_found`, `409 busy | superseded | claim_lost | idempotency_key_reused`, `429 rate_limited`,
  `503 unavailable`. No stack traces, SQL or internal messages.
- Rate limits, two layers: (1) API Gateway throttling for `/automation/*`: 10 requests/second,
  burst 20 (outer limit, before any Lambda runs); (2) the existing Stage 13 DynamoDB edge rate
  limits, one bucket per automation route (e.g. 60 job runs and 120 delivery claims per minute),
  checked in the Lambda after the token. Same outage policy as Stage 13: writes refused (503) when
  the edge store is unavailable.
- Logs: route, status, duration, job, counts, delivery id. **Never** the body, URL query, headers,
  token, signature or secret.

---

## 7. Threat model

| #   | Threat                                                          | Area                 | Controls                                                                                                                                                                                                         | Test (15.3/15.9)                                                                  |
| --- | --------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| T1  | Organization A sees or affects B's data through automation      | Tenant isolation     | Automation functions take **no** organization id; every join filters by the row's own organization; composite (organization, id) foreign keys on every new table; FORCE RLS; app policies by current org + role. | Two-org tests for every function and policy; forged ids from org B refused.       |
| T2  | Webhook of org A delivered to org B's endpoint                  | Tenant isolation     | Deliveries created only for endpoints of the event's organization; FK (organization_id, endpoint_id) and (organization_id, event_id) make a cross-org pair impossible.                                           | Direct insert of a cross-org pair fails.                                          |
| T3  | SSRF: endpoint points to internal address / metadata / database | Webhook sending      | DB CHECK + app DNS check at save; n8n no redirects; **network**: SG egress 443 + own DB only, NACL denies VPC and 169.254.0.0/16. `address_refused` code.                                                        | URL test list (IP literals, localhost, `.internal`, userinfo, ports); infra test. |
| T4  | Stolen n8n Cognito secret                                       | Authentication       | Narrow scopes; can only run fixed jobs (results are counts) and send already-queued deliveries; cannot read personal data; rotate in Cognito + Secrets Manager; Stage 16 alarm on unusual call rates.            | Authorizer tests: wrong client, wrong scope, user token, integration token.       |
| T5  | Integration client used on automation routes (or the reverse)   | Authentication       | Authorizer: automation routes require client id == configured automation client; integration code never grants `automation.*` scopes; automation client refused on `/v1/*`.                                      | Both directions tested.                                                           |
| T6  | Forged/modified outgoing message                                | Webhook signing      | HMAC-SHA256 per endpoint secret, KMS-sealed with encryption context (org, endpoint, secret); secret shown once; rotation with 7-day overlap; revoke wipes material.                                              | Signature vectors; wrong context fails decrypt; revoked secret never used.        |
| T7  | Replay of a captured delivery to the receiver                   | Replay protection    | Timestamp in signed bytes (receiver 5-minute window); stable delivery id for duplicate dropping; documented for receivers.                                                                                       | Docs + signature tests.                                                           |
| T8  | Replay / double run of an automation call                       | Replay protection    | Idempotency-Key in `automation_job_runs`; jobs themselves idempotent (unique keys); claim tokens single-use; late results refused.                                                                               | Same key twice; concurrent same key; late result after takeover.                  |
| T9  | Secrets or personal data in n8n execution logs                  | n8n credentials/logs | n8n receives ids/counts/signed requests only; no successful execution data saved; errors 7 days; encryption key in Secrets Manager; one credential only.                                                         | Workflow export review: no secret values; response size check.                    |
| T10 | n8n admin page exposed                                          | n8n access           | No inbound rule, no load balancer, no public URL; SSM/ECS Exec port forward for admins; n8n owner account with strong password + MFA if available.                                                               | Infra test: no ingress; port scan from outside (15.12).                           |
| T11 | Secrets in our logs                                             | Logs                 | Logger rules from Stage 13/14 (`serializeError`, no bodies/headers); new log-leak tests with canary values.                                                                                                      | Canary tests (as Stage 13/14).                                                    |
| T12 | Retry storm / endless retries / disk growth                     | Retries              | 8 attempts max, backoff, dead letter, endpoint auto-disable after 5 dead letters or 410, 72-hour expiry, 90-day retention, workflow-error cap 100/hour, API throttling.                                          | Retry schedule tests; disable tests; cleanup tests.                               |
| T13 | Scheduled report leaks data after the owner lost access         | Tenant isolation     | Owner re-checked at queue time (pause) **and** by the existing worker (`permission_lost`); report built as the owner with the owner's role; notice only to the owner.                                            | Role removed between schedule and run.                                            |
| T14 | Webhook payload carries personal data                           | Privacy              | Payload built only in SQL with fixed id fields; 1 KB limit on `data`; static test that payload keys are on the allow-list.                                                                                       | Allow-list test for every event type.                                             |
| T15 | Malicious receiver slows us down (slow response, huge body)     | Availability         | 10 s timeout; response body ignored and capped (n8n "full response" off); lease 5 min; max 10 per claim.                                                                                                         | n8n local test against a slow/huge local receiver.                                |
| T16 | Trigger failure blocks certificate issuing or enrollment        | Availability         | Emit is a small insert with ON CONFLICT; no external calls in the transaction; measured.                                                                                                                         | Bulk enrollment + certificate tests with endpoints present.                       |
| T17 | E-mail address or content leaks                                 | Privacy              | Addresses read only inside the automation Lambda at send time; never stored in email_deliveries, never returned to n8n, never logged; fixed template with a link only; real sending gated.                       | Static + canary tests; job response holds counts only.                            |

---

## 8. Migration 0060 (proposed – not created)

Exact SQL: [stage-15.1-proposed-migration-0060.sql](stage-15.1-proposed-migration-0060.sql).

| Part                      | What                                                                                                                                                                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Enum values               | `notification_kind` + `training_overdue`, `overdue_summary`, `scheduled_report`                                                                                                                                                                               |
| New types                 | `webhook_delivery_status`, `report_schedule_frequency`, `email_delivery_status`                                                                                                                                                                               |
| New tables (10)           | `webhook_endpoints`, `webhook_endpoint_secrets`, `outgoing_events`, `webhook_deliveries`, `webhook_delivery_attempts`, `report_schedules`, `report_schedule_runs`, `automation_job_runs`, `email_deliveries` (no address or text stored), `email_preferences` |
| Changed tables (additive) | `notifications` + column `report_export_id` + FK; reminder CHECK widened (Section 9); `notifications` and `report_exports` + UNIQUE (organization_id, id)                                                                                                     |
| RLS                       | FORCE on all 10 tables; app may SELECT 7 (owner/admin, own schedules, own e-mail preference); secrets, job runs and e-mail deliveries: no app access at all                                                                                                   |
| Functions                 | 8 internal helpers (incl. the e-mail allowlist and the endpoint failure counter); emit + 2 trigger functions; 14 automation functions (incl. 3 for e-mail); 11 web functions (incl. e-mail preference)                                                        |
| Grants                    | `credentialtrack_automation`: 14 own + `create_due_reminders` + `flag_certificate_expiry`; app: 11 web functions                                                                                                                                              |
| Triggers                  | `certificates_outgoing_events`, `enrollments_outgoing_events` (AFTER, row level)                                                                                                                                                                              |
| Not in 0060               | No DROP of data, no change to existing functions, no RLS change for existing tables                                                                                                                                                                           |

Before 0060 can run anywhere, `scripts/db/bootstrap.mts` must create the login role
`credentialtrack_automation` (NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE, NOCREATEDB, no role
memberships, connection limit 5). Required role configuration, set by the bootstrap script
(the script is not changed yet – that is Stage 15.3):

```sql
-- LOGIN NOINHERIT NOCREATEDB NOCREATEROLE CONNECTION LIMIT 5 (same pattern as the Stage 13 roles)
ALTER ROLE credentialtrack_automation SET statement_timeout = '60s';
ALTER ROLE credentialtrack_automation SET idle_in_transaction_session_timeout = '60s';
```

The migration's preflight refuses to run otherwise: it also refuses a role that cannot log in
(`rolcanlogin` must be true) and a role without both 60 s timeouts (checked in `rolconfig`). That
bootstrap change is a database role change and needs your approval (Stage 15.3, together with
the migration).

---

## 9. How 0060 works with 0058 and 0059

**0058 (reminders, Stage 15a).**

- `app.create_due_reminders` is **not changed**. 0060 only grants it additionally to the
  automation role, so n8n can schedule it.
- 0060 replaces the CHECK `notifications_reminder`. Every row that is valid today stays valid:
  certificate and cohort reminders still need exactly one target. New allowed shapes: a
  scheduled-report notice (target = `report_export_id`) and the weekly overdue summary (no target,
  key `overdue-summary:*`). The constraint is checked against all existing rows when it is added.
- The unique index `notifications_reminder_key` (0058) protects the new kinds too. Key namespaces
  do not overlap: `certificate:*`, `cohort:*` (0058); `overdue:*`, `overdue-summary:*`,
  `report:*` (0060).
- Overdue learner notices use the existing `cohort_id` column and FK from 0058.
- The 15a EventBridge stack (`infra/lib/reminder-stack.ts`) stays undeployed; the local
  `npm run reminders` command keeps working for development.

**0059 (AI assistant, Stage 14).**

- No shared tables, functions, types or roles. 0060 does not touch any `assistant_*` object, and
  0059 does not use notifications.
- Order only: 0060 runs after 0059. On `credentialtrack_test` 0059 is applied; the development
  database is still at 0048 and would get 0049–0060 in staged order (each `ADD VALUE` migration –
  0058 and 0060 – ends a stage).
- The 0059 SHA-256 recorded at Stage 14 stays unchanged (the migration check is append-only).

---

## 10. Testing strategy and acceptance criteria

All database tests run on `credentialtrack_test` only (`--maxWorkers=1`, from `D:\`). n8n
workflows are tested locally against the local API with fake KMS/Cognito, never in CI.

| Area             | Tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Two-organization | Org A and org B, each with endpoints, schedules and overdue learners: every automation function changes only the right org's rows; app role in A sees none of B's endpoints/deliveries/schedules; web functions with B's ids from A's session → not found/42501.                                                                                                                                                                                                                                                                       |
| Roles and grants | Static catalog check (as `integration-roles.test.ts`): each new function SECURITY DEFINER, owner `credentialtrack_rls`, fixed search_path, exactly one grantee; automation role cannot SELECT any table; app cannot read secrets or job runs.                                                                                                                                                                                                                                                                                          |
| Concurrency      | Two claims at once never get the same delivery; two job runs with different keys at once create each notice once; scheduled report queued once per day even with parallel calls; lease expiry + late result → `claim_lost`.                                                                                                                                                                                                                                                                                                            |
| Idempotency      | Same Idempotency-Key twice → stored counts, no second run; stale run restarted → new execution number, the old worker's finish returns false, its whole job transaction is rolled back and the API answers 409 superseded; role timeouts present (preflight refuses a role without them); same key, other job → 400; same event dedupe key twice → one event; trigger + time job for the same thing → one event.                                                                                                                       |
| Retries          | Status → retry schedule table; 2xx/3xx/410/4xx/5xx/network codes; dead letter after 8; endpoint disabled after 5 dead letters (through a result **or** a lease that ran out on the last attempt) and after 410; enable resets; replay limit 5.                                                                                                                                                                                                                                                                                         |
| E-mail           | One e-mail per notification; only the 4 allowed kinds (assessment and `scheduled_report` kinds refused, also by direct insert); no preference row or preference off -> not queued; switched off after queuing -> failed email_disabled; within 24 h and unread only; read before the claim -> failed notification_read; inactive member/organization -> failed; lease expiry, adapter doubt and a late sent/retryable result -> unknown, never claimed again; retry 1m/5m/30m/2h then dead letter; address never in a response or log. |
| Failures         | Owner loses role → schedule paused, export not built; integration disabled → deliveries wait; archived → fail; acting member invalid → fail with code; FK race → skipped not batch failure; lock timeout → early stop.                                                                                                                                                                                                                                                                                                                 |
| Time rules       | Overdue windows (day 0, 1, 6, 7, 30, 31, 90, 91), UTC midnight, weekly summary key and recipients (coordinators; none -> owners/admins; never another organization), next-run dates for weekly/monthly including month ends and year end.                                                                                                                                                                                                                                                                                              |
| Security breaks  | Deliberate break tests on `credentialtrack_test` only (as Stage 13/14): remove org filter, swap claim token check, widen grants, etc. – each must be caught by a test. Target database verified before and restored after.                                                                                                                                                                                                                                                                                                             |
| API              | Authorizer (client/scope/user-token/integration-token), body validation, error codes, no secret/body in logs (canary), signature vectors shared with the inbound verifier.                                                                                                                                                                                                                                                                                                                                                             |
| n8n (local)      | Workflows export without credential values; a local receiver verifies signatures; slow/huge/redirecting receiver; n8n restart mid-run; error workflow reports a code.                                                                                                                                                                                                                                                                                                                                                                  |
| Regression       | Full suite, typecheck, lint, prettier, migration check, build; 0058/0059 tests unchanged and passing.                                                                                                                                                                                                                                                                                                                                                                                                                                  |

**Acceptance criteria for Stage 15 (final, 15.13):**

1. Migration 0060 applies on `credentialtrack_test` from 0059 and from an empty database;
   `db:check:migrations` passes; no earlier migration changed.
2. Every test above passes; full suite green; no new lint errors; build passes.
3. Break tests: every deliberate security break is caught.
4. Self-hosted n8n runs locally with the pinned image; all workflows (reminders, expiry flags,
   overdue, scheduled reports + notices, time events, delivery sender, cleanup, error workflow)
   work end to end against the local API; restarting n8n loses nothing.
5. No secret, token, signature key or personal data appears in n8n execution data, n8n logs, our
   logs or audit details (canary check).
6. A local receiver verifies a real signed delivery and refuses a modified one.
7. Licence answer from n8n received **before** any hosted use (otherwise fallback plan).
8. Nothing deployed to AWS without its own approval.

Stage 15 is only called complete when self-hosted n8n, its workflows, security and retry handling
are actually implemented and tested (your rule).

---

## 11. Costs and external approvals

| Item                                   | Monthly (estimate)         | Approval needed                                                      |
| -------------------------------------- | -------------------------- | -------------------------------------------------------------------- |
| n8n on Fargate 0.5 vCPU / 1 GB, 1 task | US$18–22                   | Yes – AWS resource + cost (15.12)                                    |
| n8n database on existing RDS           | ~US$0 (shared instance)    | Yes – new database + login role on production RDS                    |
| Secrets Manager (3 secrets)            | US$1.20                    | Yes – AWS resource                                                   |
| CloudWatch Logs (n8n + Lambda)         | ~US$1                      | With deployment                                                      |
| Automation Lambda + API Gateway calls  | < US$1                     | With deployment                                                      |
| Cognito M2M token requests             | cents (token cached 1 h)   | New app client + 2 scopes = Cognito change                           |
| KMS decrypts                           | cents                      | IAM change: automation Lambda gets `kms:Decrypt` on the existing key |
| SES (only if email is wanted)          | ~US$0.10 per 1,000 e-mails | SES production access request + verified domain                      |
| **Total without email**                | **about US$21–25**         |                                                                      |

External approvals / answers (outside our code):

1. **n8n licence** – written confirmation from n8n (through the licensing/sales contact on
   their website) that our use (hidden internal scheduler/sender inside our SaaS, no customer access, no
   customer credentials) is allowed under the Sustainable Use License – or a quote for a
   commercial licence. You send this; I can draft the message.
2. **SES production access** – needed before real e-mail (E2). Needs a verified domain and an AWS
   support request; AWS decides. Real sending also needs the e-mail preference page built and
   tested, and your separate approval.
3. **Docker image** – your approval to pull `n8nio/n8n` (pinned version + digest) and optionally
   `axllent/mailpit` for local tests (Stage 15.2).
4. **Packages** – none planned. The automation Lambda reuses existing dependencies (`pg`, `jose`,
   `zod`, AWS SDK clients already in the repo). If that changes, I will ask first.
5. **Database** – the new role in bootstrap and applying 0060 to `credentialtrack_test` (both
   15.3); development and production databases only with separate approval.
6. **AWS** – Cognito client + scopes, API routes, Lambda, IAM, ECS service, Secrets Manager,
   security group/NACL, n8n database on RDS: all at Stage 15.12, each needing its own approval.

---

## 12. Questions for you (answer when reviewing)

1. **E5 recipients – decided:** the weekly overdue summary goes to the organization's active
   coordinators. If it has no active coordinator, it goes to its active owners and admins instead.
   Recipients come only from that organization, and each recipient gets at most one summary per
   week (one membership row per person + the unique reminder key `overdue-summary:<Monday>`).
2. **E2 e-mail – decided:** the backend owns the email service. Local development uses a fake
   sender. A real Amazon SES adapter is built behind an explicit production gate. Real email
   delivery stays disabled until SES production access is granted and you give separate approval.
   Only the four reminder kinds, no scheduled-report e-mail (database allowlist); per-person opt-in preference; uncertain sends
   become `unknown` and are never resent automatically (Section 2.1).
3. **Proposed 0060 SQL:** approve as written, or tell me what to change. After approval it becomes
   `drizzle/0060_automation.sql` in Stage 15.3 – any change found by tests will be shown to you
   before the SQL is changed.

Step numbers (as in the plan): **15.2** = local n8n setup (Docker image approval; independent of
the database); **15.3** = the `credentialtrack_automation` role in bootstrap + migration 0060 on
`credentialtrack_test` only + database tests (the migration refuses to run without the role);
**15.4** = automation API (needs 15.3). 15.2 and 15.3 may run in parallel, each with its own
approval.
