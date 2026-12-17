# Stage 13 – Integrations: Architecture Design (revision 3)

| Item           | Value                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status         | **Revision 3.12** – 13.1 to 13.8 are implemented, **pushed to GitHub** (`ee34c9c`) and checked there. 13.9: the local part is done ([report](stage-13.9-implementation-report.md)) and **committed locally (`9896c78`), not pushed yet**. **Nothing is deployed, the checks on AWS are pending, and the stage is not ready for production.** Overview: [Section 20](#20-implementation-steps) |
| Verification   | [`stage-13.1-verification-report.md`](stage-13.1-verification-report.md)                                                                                                                                                                                                                                                                                                                      |
| Date           | 2026-12-14; status updated 2026-12-17                                                                                                                                                                                                                                                                                                                                                         |
| Scope          | External API, inbound webhooks, idempotency, retries, background processing, event status tracking, failure handling                                                                                                                                                                                                                                                                          |
| Out of scope   | Outgoing webhooks (Stage 15), AI assistant (Stage 14), monitoring stack (Stage 16)                                                                                                                                                                                                                                                                                                            |
| Next migration | `0059` (`0058` belongs to Stage 15; not committed)                                                                                                                                                                                                                                                                                                                                            |
| Databases      | **Test:** 59 migrations (with 0058 of Stage 15). **Isolated browser-test copy:** 58. **Development:** 48 (0000–0047), unchanged. **Production:** not migrated by this work                                                                                                                                                                                                                    |
| Deployment     | **None in Stage 13.** Everything is built and tested locally; AWS resources are created in the final coordinated deployment                                                                                                                                                                                                                                                                   |

> [!NOTE]
> **Naming.** "Stage 13" was used earlier for the assessment-request work (migrations 0045–0047,
> already live). This document is **Stage 13 – Integrations**.

**Reading guide.** Sections 1–19 are the design. Notes that name a migration (for example "0054") or a
step describe what was built. Everything about AWS is still a plan.

**Status markers:** 🟢 existing and deployed · 🟡 existing, not deployed · 🆕 new implementation
required · ❓ requires verification.

## Contents

1. [Final decisions D1–D8](#1-final-decisions-d1d8)
2. [What exists today](#2-what-exists-today)
3. [Architecture](#3-architecture)
4. [API Gateway route design](#4-api-gateway-route-design)
5. [External API authentication (Cognito client credentials)](#5-external-api-authentication-cognito-client-credentials)
6. [Webhook signing secrets and KMS envelope encryption](#6-webhook-signing-secrets-and-kms-envelope-encryption)
7. [Webhook ingestion flow](#7-webhook-ingestion-flow)
8. [Event catalogue and personal-data minimization](#8-event-catalogue-and-personal-data-minimization)
9. [DynamoDB edge-state design](#9-dynamodb-edge-state-design)
10. [Event processing reliability](#10-event-processing-reliability)
11. [Retry, failure and outage policy](#11-retry-failure-and-outage-policy)
12. [Event status lifecycle and investigation](#12-event-status-lifecycle-and-investigation)
13. [Integration lifecycle](#13-integration-lifecycle)
14. [PostgreSQL schema proposal](#14-postgresql-schema-proposal)
15. [IAM permission matrix](#15-iam-permission-matrix)
16. [External API reference (draft)](#16-external-api-reference-draft)
17. [Security summary](#17-security-summary)
18. [Testing strategy](#18-testing-strategy)
19. [Deployment requirements (final deployment)](#19-deployment-requirements-final-deployment)
20. [Implementation steps](#20-implementation-steps)
21. [Remaining decisions, risks and trade-offs](#21-remaining-decisions-risks-and-trade-offs)

---

## 1. Final decisions D1–D8

| #   | Decision                                                                                                                                                                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | **DynamoDB = narrow edge state only:** webhook duplicate detection, shared per-integration rate limiting, TTL-based short-lived records. **PostgreSQL is authoritative** for event status, event history, idempotency correctness and business transactions. |
| D2  | **Cognito OAuth2 client credentials** with a resource server and scoped access tokens for the external API.                                                                                                                                                  |
| D3  | Each integration acts as the **Owner or Admin who created it**, with a mandatory **reassignment process** before that member can be removed, demoted or suspended (Section 13.7).                                                                            |
| D4  | Webhook signing secrets use **AWS KMS envelope encryption** with an integration-bound encryption context (Section 6).                                                                                                                                        |
| D5  | First event types: **`ping`** and **`enrollment.requested`** (uses `learnerId`, never email). Strict, limited catalogue.                                                                                                                                     |
| D6  | **Payload:** kept 30 days after the event reaches a final state. **Event metadata + attempt history:** 180 days. ⚠️ Must be checked against organizational and regulatory requirements before production.                                                    |
| D7  | AWS SDK packages, after checking existing dependencies (Section 20.1). In-memory fake for local development; **DynamoDB Local optional**.                                                                                                                    |
| D8  | **Outgoing webhooks deferred to Stage 15.**                                                                                                                                                                                                                  |

---

## 2. What exists today

| Component                                                                                            | Where                                                           | Status |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | ------ |
| Versioned JSON API, envelope `{data, meta}` / `{error:{code,message,requestId}}`                     | `src/app/api/v1/**`, `apiRoute()` (`src/server/api/handler.ts`) | 🟢     |
| Browser-session auth for the API (no machine auth)                                                   | `src/server/api/session.ts`                                     | 🟢     |
| Org access check (membership, suspension, role permission; 404 for non-members)                      | `src/server/authz/org-access.ts`, `permissions.ts`              | 🟢     |
| Transaction-local RLS context (`app.user_id`, `app.org_id`), fail closed                             | `src/server/db/context.ts`                                      | 🟢     |
| PostgreSQL job queue: claim token, lease, `FOR UPDATE SKIP LOCKED`, backoff, final failure           | `report_exports` (0036), `src/lib/report-exports/worker.ts`     | 🟢     |
| Shared worker core used by Lambda and a local CLI                                                    | `src/lambda/report-export-worker.ts`, `npm run exports:worker`  | 🟢     |
| Lambda bundling that can reuse `src/server` code (`react-server` condition)                          | `infra/lib/lambda-code.ts`                                      | 🟢     |
| Lambdas in isolated subnets + Secrets Manager interface endpoint + S3 gateway endpoint + EventBridge | `infra/lib/export-worker.ts`                                    | 🟢     |
| Append-only audit log                                                                                | `audit_events`                                                  | 🟢     |
| Cognito user pool (Essentials) + confidential web client                                             | `infra/lib/auth-stack.ts`                                       | 🟢     |
| In-memory rate limiter (per process)                                                                 | `src/server/rate-limit.ts`                                      | 🟢     |
| API Gateway, DynamoDB, KMS customer key, SQS, webhook code, machine credentials (before Stage 13)    | —                                                               | 🆕     |

Verified on AWS (read-only, 2026-12-14): **no API Gateway APIs, no DynamoDB tables.**

---

## 3. Architecture

### 3.1 Principles

1. **PostgreSQL is the source of truth** for integrations, events, statuses, attempts, idempotency
   and all business changes.
2. **DynamoDB holds only short-lived edge state.** Removing DynamoDB must never make the system
   _incorrect_ – only less protected.
3. **Ingestion is separated from processing.** The HTTP request only verifies, validates and
   records; business work happens later in a worker.
4. **Reuse existing business rules and the queue pattern.** Database rules (guard triggers, constraints, audit actions) and the `report_exports` queue pattern are reused; integration data access goes only through a small allow-list of trusted functions (Section 14.2). No SQS.
5. **The tenant always comes from the verified credential**, never from the request.

### 3.2 Diagram

```mermaid
flowchart LR
    subgraph EXT["External systems"]
        SND["Webhook sender<br/>(n8n, HR system)"]
        CLI["API client"]
    end
    CLI -- "1 client_credentials + scope" --> COG["Cognito token endpoint<br/>resource server credentialtrack-api"]
    CLI -- "2 HTTPS + Bearer JWT" --> APIGW
    SND -- "HTTPS + HMAC headers" --> APIGW["API Gateway HTTP API<br/>explicit routes, throttling, access logs"]
    APIGW -- "token + routeKey" --> AUTH["Lambda authorizer<br/>(outside VPC, JWKS)"]
    APIGW -- "after authorizer allows" --> APIL["Lambda: external API<br/>isolated subnets"]
    APIGW -- "no API Gateway authorizer<br/>HMAC verified in code" --> ING["Lambda: webhook ingest<br/>isolated subnets"]
    ING -- "kms:Decrypt<br/>(encryption context)" --> KMS["KMS customer key"]
    ING -- "conditional writes, TTL" --> DDB[("DynamoDB<br/>edge state")]
    APIL -- "rate counters" --> DDB
    ING -- "INSERT ... ON CONFLICT" --> PG[("RDS PostgreSQL<br/>source of truth")]
    APIL -- "RLS-scoped transactions" --> PG
    EB["EventBridge<br/>rate 1 min / rate 1 h"] --> PROC["Lambda: event processor<br/>isolated subnets"]
    PROC -- "claim / lease / business op + complete in ONE transaction" --> PG
    WEB["Next.js on ECS (existing)<br/>Settings → Integrations"] -- "kms:GenerateDataKey" --> KMS
    WEB -- "Create/Delete app client,<br/>Add/Delete client secret" --> COG
    WEB -- "session auth, RLS" --> PG
    SM["Secrets Manager<br/>3 separate DB credentials"] -. "ingest role" .-> ING
    SM -. "api role" .-> APIL
    SM -. "processor role" .-> PROC
```

| Component                             | Status          | Notes                                                                            |
| ------------------------------------- | --------------- | -------------------------------------------------------------------------------- |
| API Gateway HTTP API                  | 🆕              | default `execute-api` HTTPS URL; independent of CloudFront, the ALB and Option B |
| Lambda authorizer (REQUEST, simple)   | 🆕              | outside the VPC; verifies the JWT and the route scope (Section 4.3)              |
| Cognito resource server + M2M clients | 🆕 (pool 🟢)    | Section 5                                                                        |
| Lambda: webhook ingest                | 🆕              | isolated subnets (needs PostgreSQL)                                              |
| Lambda: external API                  | 🆕              | isolated subnets; calls only allow-listed trusted DB functions (14.2)            |
| Lambda: event processor               | 🆕 (pattern 🟢) | triggered **only** by EventBridge                                                |
| DynamoDB table                        | 🆕              | Section 9                                                                        |
| KMS customer managed key              | 🆕              | Section 6                                                                        |
| Settings → Integrations UI (Next.js)  | 🆕              | admin lifecycle, event list, replay                                              |
| SQS, ECS workers, async Lambda invoke | **not used**    | Section 10.6 explains why                                                        |

**Change from revision 1:** the ingest Lambda no longer invokes the processor asynchronously.
From the isolated subnets that would need a **paid Lambda interface endpoint** and would add a
second retry mechanism. The processor runs from EventBridge every minute and drains all due events
in one run, so the normal processing delay is **up to about 1 minute**. Section 10.6.

---

## 4. API Gateway route design

### 4.1 Decision: explicit routes, no `$default` route

Every external route is declared explicitly with its own authorization setting. There is **no
`$default` route and no greedy `{proxy+}` route**, so any path or method that is not listed is
answered by API Gateway itself with **404** and never reaches a Lambda.

| Route key                              | Authorization at API Gateway           | Required scope (checked by the Lambda authorizer) | Target       |
| -------------------------------------- | -------------------------------------- | ------------------------------------------------- | ------------ |
| `POST /v1/webhooks/{integrationId}`    | **NONE** (HMAC verified in the Lambda) | —                                                 | ingest       |
| `GET /v1/me`                           | CUSTOM (Lambda authorizer)             | any of the API scopes                             | external API |
| `GET /v1/events`                       | CUSTOM (Lambda authorizer)             | `credentialtrack-api/events.read`                 | external API |
| `GET /v1/events/{eventId}`             | CUSTOM (Lambda authorizer)             | `credentialtrack-api/events.read`                 | external API |
| `POST /v1/events/{eventId}/replay`     | CUSTOM (Lambda authorizer)             | `credentialtrack-api/events.replay`               | external API |
| `GET /v1/members`                      | CUSTOM (Lambda authorizer)             | `credentialtrack-api/members.read`                | external API |
| `GET /v1/enrollments`                  | CUSTOM (Lambda authorizer)             | `credentialtrack-api/enrollments.read`            | external API |
| `POST /v1/enrollments`                 | CUSTOM (Lambda authorizer)             | `credentialtrack-api/enrollments.write`           | external API |
| `GET /v1/certificates`                 | CUSTOM (Lambda authorizer)             | `credentialtrack-api/certificates.read`           | external API |
| `GET /v1/certificates/{certificateId}` | CUSTOM (Lambda authorizer)             | `credentialtrack-api/certificates.read`           | external API |

- Route-level authorization scopes in HTTP APIs are a **JWT-authorizer feature**, so with the
  Lambda authorizer the **authorizer itself** enforces the required scope, using a fixed
  `routeKey → scope` map compiled into its code. A token without the route's scope is refused with
  403 before the API Lambda runs.
- The **API Lambda checks scopes again** (defense in depth; see Section 5.4) together with the
  integration's current status and the acting member's permission.
- A CDK infrastructure test asserts: every route except the webhook route uses the Lambda
  authorizer; the authorizer's `routeKey → scope` map has **exactly** one entry per declared JWT
  route (no route without a scope, no stale entry); no `$default`, no `{proxy+}` route exists.

### 4.2 Why the webhook route has no API Gateway authorizer – and why it is still protected

Webhook senders sign each request with a shared secret; they do not fetch OAuth tokens. API
Gateway cannot verify our HMAC, so the route has `AuthorizationType: NONE`, and **the ingest
Lambda is the authorizer**:

1. Body larger than 64 KB → 413 **before** any parsing or database access.
2. Required headers missing or malformed → 401.
3. Timestamp outside ±5 minutes → 401.
4. Integration unknown, not active, or **signature invalid** → the same 401 (no difference between
   "unknown integration" and "bad signature", so ids cannot be probed).
5. Only after a valid signature: rate limiting, duplicate detection, schema validation, storage.

Additional protection: route-level throttling at API Gateway, Lambda reserved concurrency, and
the per-integration rate limit (Section 9).

### 4.3 Machine-to-machine authorization: Lambda authorizer (planned approach)

**Problem.** API Gateway JWT authorizers match the token's `aud` (or, when `aud` is absent,
`client_id`) against a **fixed** audience list in the API configuration. Cognito
client-credentials access tokens have **no `aud` claim**, and `client_id` (= `sub`) is the app
client id. With one app client per integration, every new integration would need a change to the
API Gateway authorizer.

**Rejected options (13.1 findings, see the verification report):**

| Option                                                   | Why rejected                                                                                                                                                     |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cognito **resource binding** (`resource` parameter)      | Documented only for the **authorization code and implicit** grants. The token endpoint documents no `resource` parameter for `client_credentials`. **Not used.** |
| Pre token generation trigger (V3_0) adding a fixed `aud` | The trigger can customize M2M access tokens, but `aud` (and `client_id`, `iss`, `exp`, `iat`, `jti`) **cannot be added or modified**.                            |
| JWT authorizer with its audience list updated at runtime | The web app would need `apigateway:PATCH` on the API (broad, risky permission), the list would drift from CDK (the next deploy would overwrite it).              |
| One shared app client for all integrations               | Breaks per-integration credentials, rotation and revocation.                                                                                                     |

No other AWS-documented mechanism was found that lets a JWT authorizer accept dynamically created
Cognito app clients without changing the API configuration.

**Design – Lambda REQUEST authorizer** 🆕

| Setting          | Value                                                                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Type             | HTTP API Lambda authorizer, payload format **2.0**, **simple responses** (`isAuthorized` + `context`)                                                                                                                                                                                                              |
| Identity sources | **None** (changed in 13.7). AWS allows an authorizer to answer 401 itself only without identity sources. So the authorizer also runs for requests without an `Authorization` header                                                                                                                                |
| Result caching   | **Off**, TTL 0 (changed in 13.7; the 300 s were a proposal). AWS needs an identity source for a cache. Without one, no result can be reused for another route, another caller or after the token expired                                                                                                           |
| Network          | **Outside the VPC** (needs the public Cognito JWKS URL; no database access, no NAT needed)                                                                                                                                                                                                                         |
| Verification     | `jose` + cached user-pool JWKS: RS256 signature, `iss` = our pool, `exp` (exact), `iat` (60 s clock skew), `token_use = access`, `client_id` present and **equal to `sub`** (M2M token shape), **no `username` claim** (rejects user tokens from the web client), required scope for `routeKey` present in `scope` |
| Context returned | `{ clientId, scopes, expiresAt }` only – no secrets, no token. `expiresAt` is in seconds since 1970                                                                                                                                                                                                                |
| IAM              | logs only (Section 15)                                                                                                                                                                                                                                                                                             |
| Failure          | missing, malformed, invalid or expired token → `{ errorMessage: "Unauthorized" }` → **401**; good token without the route's scope → `isAuthorized: false` → **403**; token could not be checked (keys or settings) → the function throws → **server error**. Never "allow on error"                                |

**What the authorizer does not do:** it does not look at PostgreSQL. The integration status,
client row status, scopes ∩ PostgreSQL and acting-member checks stay in the API Lambda on **every
request** (Section 5.4), so an authorizer result never delays disabling an integration.

**If a cache is wanted later:** it needs the identity sources `$request.header.Authorization` **and**
`$context.routeKey`, and an invalid token must then get its 401 in another way (with identity sources the
authorizer can only answer 403). The API Lambda is already safe for this: on every request it checks the
token's own expiry and the token's scopes for the route (tested with a simulated cache).

**Defense in depth:** the API Lambda accepts requests only through API Gateway (resource-based
permission scoped to the API's source ARN), reads `clientId`/`scopes`/`expiresAt` from the authorizer context
(never from headers), and re-checks the expiry and the scopes.

---

## 5. External API authentication (Cognito client credentials)

### 5.1 Objects

| Object                                                                                                                                                       | Where                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Resource server `credentialtrack-api` + 7 custom scopes                                                                                                      | Cognito (CDK, `auth-stack.ts`) 🆕                       |
| One **confidential app client per integration**, grant `client_credentials` only, only the integration's scopes, access token validity **15 min** (proposal) | Cognito, created at runtime by the web app 🆕           |
| Integration ↔ app client mapping, status, scopes                                                                                                             | PostgreSQL `integration_api_clients` (authoritative) 🆕 |

### 5.2 Token flow

```http
POST https://<cognito-domain>/oauth2/token
Authorization: Basic base64(<client_id>:<client_secret>)
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&scope=credentialtrack-api/enrollments.read
```

No `resource` parameter (not supported for this grant, Section 4.3). The response contains an
access token only – **client-credentials grants return no refresh token**. The client then calls
`GET /v1/enrollments` with `Authorization: Bearer <access_token>`.

**Integrator rule:** cache the access token and reuse it until shortly before `expires_in`.
Cognito bills every successful M2M token request and M2M has **no free tier**, so requesting a new
token per API call is both slow and costly. (Token requests go to Cognito, not to our API, so we
cannot rate-limit them ourselves; Stage 16 monitoring should watch the Cognito M2M token metric.)

### 5.3 Client secret lifecycle

| Event                        | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Creation**                 | The web app calls `CreateUserPoolClient` (generate secret). Cognito returns the secret **in that response**. The app shows it **once** on a confirmation screen (copy button, "I have stored it" confirmation), sets `Cache-Control: no-store`, and **never** writes it to PostgreSQL, logs, audit details or notifications.                                                                                                                                                                                                                                                                                                                           |
| **No retrieval later**       | Our design never re-reads a secret. The web task role is **not** granted `DescribeUserPoolClient` (which can return the secret to an AWS administrator). Lost = rotate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **External system storage**  | Documented requirement for integrators: store it in their own secrets store (e.g. n8n credentials, a vault), never in source code, tickets or chat; transmit only over TLS to the Cognito token endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Rotation (zero downtime)** | Cognito supports **up to two active secrets per app client** (`AddUserPoolClientSecret` / `DeleteUserPoolClientSecret`, announced 2026-02). The admin clicks _Rotate_: a second secret is generated and shown once; after the integrator confirms the switch (or after a grace period, default 7 days) the old secret is deleted. App clients are created **with a Cognito-generated secret, not in Secrets-Manager-managed mode** – Add/Delete fail with `InvalidInputException` for managed clients. The last remaining secret cannot be deleted; a third secret fails with `LimitExceededException`. ❓ Real call on our pool = deployment test 29. |
| **Rotation fallback**        | If those APIs are unavailable: create a **second app client** for the same integration (at most 2 active rows in `integration_api_clients`), then delete the old client.                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Lost secret**              | Not recoverable by design → rotate (new secret shown once) and delete the old one. Events and data are unaffected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

#### 5.3.1 What revocation does – and does not – stop

Cognito access tokens identify the **app client** (`client_id` = `sub`), **not the individual
client secret** that was used to obtain them. Cognito's revocation endpoint accepts only refresh
tokens, and client-credentials grants issue none. Therefore:

| Action                                                         | New tokens                              | Tokens already issued                                                                                                                                                                             | Our API                                                                                      |
| -------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Disable / archive the integration** (PostgreSQL status)      | refused by our API (403)                | **refused immediately** – every API request re-checks the integration status in PostgreSQL                                                                                                        | **immediate**                                                                                |
| **Revoke an API client row** (`integration_api_clients`)       | Cognito client deleted                  | **refused immediately** – the API Lambda checks the client row by `client_id` on every request                                                                                                    | **immediate** (whole client)                                                                 |
| **Revoke one of the two client secrets** (rotation/compromise) | that secret can no longer obtain tokens | **cannot be identified or invalidated** – tokens obtained with the old secret carry the same `client_id` as tokens from the new secret. They stay valid until they expire (**up to 15 minutes**). | **not immediate** for that secret's tokens                                                   |
| **Revoke a webhook signing secret** (HMAC)                     | –                                       | –                                                                                                                                                                                                 | **immediate** – ingest checks active secret ids in PostgreSQL on every request (Section 6.4) |

**Consequence for a leaked API client secret:** revoking only the leaked secret leaves a window of
up to 15 minutes in which a token already obtained with it still works. If that window is not
acceptable, the admin uses **Revoke client** (or **Disable integration**), which is immediate, then
issues a new client. The UI's compromise flow offers exactly this choice and says it plainly.

### 5.4 Checks in the API Lambda (every request)

A token lives up to **15 min**, and an authorizer result might be kept for some time (no cache is
planned, Section 4.3), so neither may be trusted for anything that can change. Everything that can change is read from
PostgreSQL **on every request, never cached**, and checked **twice**: once in the API Lambda
(clear error codes) and again inside the trusted database function in the same transaction as the
business operation (closes the race between check and write).

| #   | Check (every request)                                                                                                                                                                                                                      | Source of truth                  | Failure                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- | ------------------------------------------ |
| 1   | JWT valid: issuer, signature, expiry, `token_use`, M2M shape, route scope ∈ token scopes                                                                                                                                                   | Lambda authorizer (no cache)     | 401 (token) / 403 (scope) from API Gateway |
| 2   | Read `clientId`, `tokenScopes`, `expiresAt` from the **authorizer context** (never from headers); the token must not be expired **now**                                                                                                    | authorizer context, clock        | 401 `invalid_token`                        |
| 3   | Load the **authorization snapshot**: `app.api_authorization_snapshot(clientId)` → client status, integration status, organization status, **current allowed scopes**, acting user id + membership role/status. At most 3 seconds, then 503 | PostgreSQL, **no cache**         | unknown client → 401 `invalid_token`       |
| 4   | **API client row** `active`                                                                                                                                                                                                                | `integration_api_clients`        | 401 `invalid_token`                        |
| 5   | **Integration** `active` (not `disabled`/`archived`)                                                                                                                                                                                       | `integrations.status`            | 403 `integration_disabled`                 |
| 6   | **Organization** `active` (same rule as `evaluateOrgAccess`)                                                                                                                                                                               | `organizations.status`           | 403 `organization_suspended`               |
| 7   | **Route scope ∈ integration's current allowed scopes** in PostgreSQL – in addition to ∈ token scopes (check 1). A scope removed in PostgreSQL is refused at the next request, even with a cached authorizer result and an unexpired token  | `integrations.scopes`            | 403 `insufficient_scope`                   |
| 8   | **Acting member** active, and their **current role** grants the permission mapped to the route scope (Section 16.1, existing permission matrix)                                                                                            | `memberships` + `permissions.ts` | 403 `integration_needs_reassignment`       |
| 9   | Per-integration rate limit                                                                                                                                                                                                                 | DynamoDB (Section 9.3)           | 429 / 503 (writes, R3)                     |
| 10  | Business call: `withIntegrationDbContext({ integrationId, clientId, actingUserId, orgId })` → trusted function, which **re-checks 4–8 inside the transaction** (Section 14.2)                                                              | PostgreSQL                       | 403 (same codes) / business errors         |

`orgId` and `actingUserId` in step 10 come **only from the snapshot in step 3** – never from the
path, query, body or token.

**Scope reduction procedure (13, action 5):** PostgreSQL first (effective at the next request),
then Cognito `UpdateUserPoolClient` so **new** tokens no longer carry the scope. Old tokens still
list it until they expire, but check 7 refuses it.

---

## 6. Webhook signing secrets and KMS envelope encryption

### 6.1 Key

- One **customer managed KMS key** (symmetric, `ENCRYPT_DECRYPT`), alias
  `alias/credentialtrack-<stage>-integration-secrets`, **automatic key rotation enabled**
  (yearly). 🆕
- Key policy: account root for administration; usage only through the IAM conditions in Section 15. No grants.

### 6.2 Encryption context (binds a ciphertext to its integration)

```json
{
  "app": "credentialtrack",
  "purpose": "webhook-signing-secret",
  "organizationId": "<org uuid>",
  "integrationId": "<integration uuid>",
  "secretId": "<signing secret uuid>"
}
```

KMS refuses to decrypt unless the **exact same context** is supplied. A ciphertext copied to
another integration's row (or another organization) cannot be decrypted, because the ingest Lambda
always builds the context from the row it loaded and from the integration being verified. The
same context (as canonical JSON) is also the **AES-GCM additional authenticated data**, so the
local ciphertext is bound too. CloudTrail (Stage 16) records each `Decrypt` with this context.

### 6.3 Creating a signing secret (web app, Next.js on ECS)

1. Generate a random 32-byte secret (`crypto.randomBytes`), encode as `whsec_<base64url>`.
2. `kms:GenerateDataKey` (AES_256) with the encryption context → plaintext data key + encrypted
   data key.
3. Encrypt the secret locally with **AES-256-GCM** (random 12-byte IV, AAD = context).
4. Store `encrypted_data_key`, `iv`, `ciphertext`, `auth_tag`, `kms_key_arn` through
   `app.integration_secret_add(...)`.
5. **Zero** the plaintext data key buffer; show the secret **once**; never log or store it.

The web app has **no `kms:Decrypt`**: after step 5 nobody in the web tier can read the secret again.

### 6.4 Verifying a webhook (ingest Lambda)

1. `app.ingest_resolve_integration(public_id)` + `app.ingest_active_signing_secrets(id)` (ingest DB role only) return the integration,
   its organization and the **encrypted** active secrets (normally 1, during rotation 2).
2. For each secret not in the in-memory cache: `kms:Decrypt(encrypted_data_key, context)` →
   AES-GCM decrypt → plaintext secret.
3. Compute HMAC-SHA256 and compare in **constant time** (`crypto.timingSafeEqual`) against every
   active secret.
4. Cache: plaintext secrets per `secretId` for at most **5 minutes** in the Lambda's memory,
   never written anywhere. Because step 1 runs on every request and returns only **active**
   secret ids, a revoked secret is never used even if it is still cached.

### 6.5 Rotation

| Rotation             | How                                                                                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Signing secret**   | _Rotate_ creates secret version n+1 (`active`); version n becomes `retiring` with `retire_at = now + 7 days` (both verify). At `retire_at` – or earlier on admin confirmation – version n becomes `revoked` (ciphertext columns cleared). Audited. |
| **KMS key material** | Automatic yearly rotation: KMS keeps older key material, so existing encrypted data keys still decrypt. No data migration.                                                                                                                         |
| **Re-encryption**    | Not needed for key rotation. A forced re-encryption is done by rotating the signing secrets themselves.                                                                                                                                            |
| **Compromise**       | Revoke immediately (no grace period); sender must switch to the new secret.                                                                                                                                                                        |

### 6.6 Keeping plaintext out of logs and ordinary queries

- The table `integration_signing_secrets` has **no SELECT/INSERT/UPDATE/DELETE grant** for
  `credentialtrack_app`; only `SECURITY DEFINER` functions touch it. The web role can **add**
  and **revoke** secrets but has no function that returns ciphertext.
- Only **`credentialtrack_integration_ingest`** (ingest Lambda) can execute
  `app.ingest_active_signing_secrets`, which returns ciphertext – still useless without `kms:Decrypt`.
- Plaintext exists only in process memory: in the web app for one request (display once), in the
  ingest Lambda cache for ≤ 5 minutes.
- Logger redaction (`src/server/log/redact.ts`) extended with `secret`, `signature`,
  `x-ct-signature`, `authorization`, `client_secret`; tests assert none appear in captured logs.

---

## 7. Webhook ingestion flow

```mermaid
sequenceDiagram
    participant S as Sender
    participant G as API Gateway
    participant I as Ingest Lambda
    participant K as KMS
    participant D as DynamoDB
    participant P as PostgreSQL
    S->>G: POST /v1/webhooks/{integrationId}
    G->>I: route throttling passed
    I->>I: size ≤ 64 KB, headers, |now − timestamp| ≤ 300 s
    I->>P: app.ingest_resolve_integration + ingest_active_signing_secrets (active? encrypted secrets)
    I->>K: Decrypt data key (encryption context) – cached ≤ 5 min
    I->>I: HMAC-SHA256 constant-time compare (all active secrets)
    I->>D: rate counter (fail closed → 503)
    I->>D: PutItem DLV# if absent or expired
    alt ACCEPTED with same body hash
        I-->>S: 200 duplicate + original eventId
    else ACCEPTED with different body hash
        I-->>S: 409 delivery_id_reused
    else new / RECEIVED / DynamoDB unavailable
        I->>I: strict Zod schema (envelope + event type allowed for this integration)
        I->>P: INSERT inbound_events ON CONFLICT (integration_id, delivery_id) DO NOTHING
        I->>D: UpdateItem status=ACCEPTED, eventId (best effort)
        I-->>S: 202 pending (or 200 duplicate if PostgreSQL already had it)
    end
```

### 7.1 Signature

- Headers: `X-CT-Timestamp` (Unix seconds), `X-CT-Delivery-Id` (sender's unique id, 1–100
  chars `[A-Za-z0-9_-]`), `X-CT-Signature` (`v1=<hex>`; several comma-separated values allowed).
- Signed string: `"{timestamp}.{deliveryId}." + rawBody` (exact bytes as received).
- Algorithm: HMAC-SHA256 with the signing secret; constant-time comparison.

### 7.2 Responses

| Situation                                                                      | Status | Body `error.code`                               |
| ------------------------------------------------------------------------------ | ------ | ----------------------------------------------- |
| Accepted (new)                                                                 | 202    | — (`data: {eventId, status:"pending"}`)         |
| Duplicate, same body                                                           | 200    | — (`data: {eventId, status:"duplicate"}`)       |
| Same delivery id, different body                                               | 409    | `delivery_id_reused`                            |
| Missing/invalid headers, timestamp, signature, unknown or inactive integration | 401    | `invalid_signature` (one message for all)       |
| Body > 64 KB                                                                   | 413    | `payload_too_large`                             |
| Not JSON / wrong content type                                                  | 415    | `unsupported_media_type`                        |
| Schema invalid / event type not allowed                                        | 422    | `invalid_payload` (field paths only, no values) |
| Rate limited                                                                   | 429    | `rate_limited` + `Retry-After`                  |
| DynamoDB rate check unavailable / PostgreSQL unavailable                       | 503    | `temporarily_unavailable` + `Retry-After`       |

Rejected requests (401/413/415/422) create **no** event row (protects the database from floods);
they are counted in logs/metrics by integration id and code only.

### 7.3 Supporting more integrations later

- `integrations.provider` selects a **verifier** (start: `generic_hmac_v1`; later e.g. a
  provider-specific scheme) from a registry.
- `(provider, event_type)` selects a **strict schema** and a **handler** from a second registry.
- `integrations.allowed_event_types` limits what each integration may send.
- A new provider = one verifier + schemas + handlers + tests; ingestion, queue, retries, UI and API
  are unchanged.

---

## 8. Event catalogue and personal-data minimization

### 8.1 Envelope (all events)

```json
{ "type": "<event type>", "data": {} }
```

Strict: unknown top-level or `data` fields → 422. Delivery id and timestamp travel **only in
headers**. The organization is **never** accepted in the body.

**What is stored (13.6 Gate 0):** `inbound_events.payload` holds the complete validated `data` object
only, with ids in lower case. The event type has its own column. The processor reads exactly this shape.

### 8.2 `ping`

```json
{ "type": "ping", "data": {} }
```

Processing: no business change; the event is marked `succeeded`. Used to test connectivity and
signatures.

### 8.3 `enrollment.requested`

```json
{
  "type": "enrollment.requested",
  "data": {
    "cohortId": "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30",
    "learnerId": "a83e5f10-7b2c-4d9e-8f61-2c4b9a7d3e15",
    "externalReference": "hr-req-20491"
  }
}
```

| Field               | Rule                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cohortId`          | UUID of a cohort **in the integration's organization** (checked under RLS)                                                                                    |
| `learnerId`         | CredentialTrack user id of an **active learner member** of that organization (discoverable via `GET /v1/members?role=learner`, where it is called `memberId`) |
| `externalReference` | optional, 1–64 chars `[A-Za-z0-9_-]`, for the sender's correlation; **must not contain personal data** (documented)                                           |

Processing: the existing enrollment service runs as the acting member (`learners:enroll`). An
existing active enrollment for the same learner and cohort is treated as **success with
`result: already_enrolled`** (idempotent business operation).

### 8.4 Never accepted

Names, email addresses, phone numbers, postal addresses, dates of birth, government or staff
identifiers, free-text notes, **any patient or clinical data (diagnoses, treatments, patient
identifiers)**, file contents, organization ids/slugs, role names, credentials or tokens. The strict
schemas make these impossible to submit; the integrator documentation lists them explicitly.

### 8.5 Retention and deletion

| Data                                      | Kept                                                     | Deleted by                                                                |
| ----------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------- |
| `inbound_events.payload`                  | until 30 days after `succeeded`/`failed`/`dead_lettered` | hourly clean-up: payload set to NULL, `payload_purged_at` set (hash kept) |
| Event metadata + `inbound_event_attempts` | 180 days after the final state                           | hourly clean-up deletes rows                                              |
| `api_idempotency_keys`                    | 24 hours                                                 | hourly clean-up                                                           |
| DynamoDB items                            | 7 days (deliveries), ~2 minutes (rate windows)           | DynamoDB TTL (+ expiry checked in code)                                   |
| Audit rows for integration admin actions  | existing audit retention                                 | unchanged                                                                 |

> [!WARNING]
> These periods are a **proposal**. Check them against the organizations' contracts and the
> applicable privacy/record-keeping regulations before production.

### 8.6 Logs

Only ids (event, integration, organization, delivery-id **hash**), event type, status, attempt,
error **code**, duration and counts. Never: body, `data` fields, headers, signatures, tokens,
secrets, `externalReference`, error messages from handlers, stack traces. API Gateway access
logs use an explicit format without headers or query strings.

---

## 9. DynamoDB edge-state design

### 9.1 Table

| Setting       | Value                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| Name          | `credentialtrack-<stage>-integration-edge`                                                                       |
| Keys          | partition key `pk` (String); **no sort key**                                                                     |
| Billing       | on-demand                                                                                                        |
| TTL attribute | `expiresAt` (Number, epoch seconds) – **set on every write**                                                     |
| Encryption    | default (AWS owned key)                                                                                          |
| PITR          | off (data is short-lived and never authoritative)                                                                |
| Contents      | integration id, hashes, counters, timestamps, event uuid – **no payloads, no personal data, no organization id** |

### 9.2 Delivery item (duplicate detection)

`pk = "DLV#" + integrationId + "#" + sha256(deliveryId)`

| Attribute     | Meaning                               |
| ------------- | ------------------------------------- |
| `status`      | `RECEIVED` or `ACCEPTED`              |
| `bodySha256`  | hash of the raw body                  |
| `eventId`     | PostgreSQL event uuid (when ACCEPTED) |
| `firstSeenAt` | epoch seconds                         |
| `expiresAt`   | `firstSeenAt + 7 days`                |

Operations:

1. `PutItem` with `ConditionExpression: attribute_not_exists(pk) OR expiresAt < :now` (an
   expired-but-not-yet-deleted item is treated as absent).
2. On `ConditionalCheckFailedException`: `GetItem` with `ConsistentRead: true`; ignore it if
   `expiresAt < now` (application-side expiry check).
3. After the PostgreSQL commit: `UpdateItem SET #s = :accepted, eventId = :e` with
   `ConditionExpression: bodySha256 = :h`.

`RECEIVED` **never blocks** – it only means "seen, not yet committed". PostgreSQL's unique key
decides.

### 9.3 Rate-limit item (fixed one-minute window)

`pk = "RL#" + integrationId + "#" + bucket + "#" + minuteEpoch` (bucket `wh` | `r` | `w`; minuteEpoch = ⌊epoch ms / 60 000⌋; implemented in 13.4)

```
UpdateItem
  UpdateExpression:    ADD hits :one SET expiresAt = if_not_exists(expiresAt, :exp)
  ConditionExpression: attribute_not_exists(hits) OR hits < :limit
  :exp = (minuteEpoch + 1) * 60 + 120
```

- `expiresAt` is set in the **same write** that creates the counter; expiry never depends on
  DynamoDB's background deletion (the window is encoded in the key, so an old counter is never
  read for a new minute).
- Limits per integration (proposal, configurable per integration): webhooks 120/min, API reads
  300/min, API writes 60/min – separate counters per bucket (`RL#<id>#wh#…`, `#r#…`, `#w#…`).
  Configurable per deployment today (`INTEGRATIONS_RATE_LIMIT_*`); per-integration values
  (column `integrations.rate_limits`, 0048) are not read by the code yet.

### 9.4 PostgreSQL ↔ DynamoDB consistency

| Scenario                                     | Result                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| DynamoDB put OK, PostgreSQL insert fails     | 503; item stays `RECEIVED`; sender retries; PostgreSQL insert runs again                   |
| PostgreSQL commit OK, DynamoDB update fails  | harmless; next duplicate reaches PostgreSQL → `ON CONFLICT` → "duplicate" with the same id |
| DynamoDB item missing/expired                | PostgreSQL unique key catches the duplicate                                                |
| DynamoDB unavailable for duplicate detection | skip the fast path; PostgreSQL unique key keeps correctness                                |
| DynamoDB unavailable for rate limiting       | Section 11.3                                                                               |

No distributed transaction is used or needed.

---

## 10. Event processing reliability

### 10.1 Authoritative retry control

**PostgreSQL event state is the only retry mechanism for business processing.** EventBridge
targets and Lambda are configured with **0 retries** and a short maximum event age; a failed or
missing invocation simply waits for the next minute's sweep. AWS-level retries can never create a
second processing state.

### 10.2 Transaction boundaries

```mermaid
sequenceDiagram
    participant W as Processor
    participant P as PostgreSQL
    Note over W,P: T1 – claim (short)
    W->>P: SELECT … FOR UPDATE SKIP LOCKED (due events, oldest first, LIMIT 1)
    W->>P: UPDATE status=processing, attempts+1, claim_token=new uuid, lease_expires_at=clock_timestamp()+10 min
    W->>P: INSERT attempt (started) ; close previous attempt as lease_expired if reclaimed
    W->>P: COMMIT
    Note over W,P: T2 – work (one transaction)
    W->>P: processor_process_event(id, token) – one call does all of the following
    W->>P: SELECT event FOR UPDATE ; then check token, status, lease > clock_timestamp()
    W->>P: set RLS context (acting member, org) ; re-check integration + permission
    W->>P: business operation (trusted function, existing rules)
    W->>P: UPDATE event succeeded, result_ref ; close attempt succeeded
    W->>P: COMMIT
    Note over W,P: T3 – only if T2 rolled back
    W->>P: classify error → retrying / failed / dead_lettered (claim token must match) ; close attempt
```

- **T1** "due" = `pending` or `retrying` with `next_attempt_at` reached, or `processing` with an
  expired lease (crashed worker). All times are the real clock (`clock_timestamp()`, 0054).
- **`FOR UPDATE SKIP LOCKED`**: concurrent processors never wait for each other and never take the
  same row.
- **Claim token**: each claim gets a new random token; T2 and T3 succeed only with the current
  token, so a slow, stale worker can never complete or fail an event that was taken over.
- **Lease** 10 minutes > Lambda timeout (proposal 2 minutes) > statement timeout (30 s).
- **Lease check on the real clock** (0054): `clock_timestamp()` is read **after** the row lock is
  granted. `now()` is the transaction start, so a worker that waited past its lease would pass.
- **One entry point** (0054): `app.processor_process_event` checks the claim once, runs the internal
  handler and completes the event. An event cannot be marked `succeeded` without its handler.
- **T2 holds the row lock** on the event until commit. Even if the lease expired meanwhile, a
  sweeper's `SKIP LOCKED` skips the locked row → never two concurrent executions of one event.
- **Business operation and `succeeded` commit together** in T2: either both happen or neither.

### 10.3 Duplicate business-event prevention (layers)

1. One event row per `(integration_id, delivery_id)` (unique constraint).
2. Row lock + claim token: one executor at a time.
3. Business change and completion in one transaction.
4. Idempotent handlers (`already_enrolled` = success).
5. External API writes: `Idempotency-Key` stored in the same transaction as the change.
   Enrollment **and** replay need the header (13.7).

### 10.4 Worker crash recovery

Crash anywhere in T2 → PostgreSQL rolls back the business change **and** the status → row lock
released → after the lease (≤ 10 min) the next sweep reclaims it; the abandoned attempt is closed as
`lease_expired` and counts toward the maximum.

**If the integration was archived meanwhile (0056):** `integration_archive` ends only waiting events; an
event that a worker holds is left to that worker. If the worker crashed, or recorded a failure at the
same moment as the archive, the event could go back to `retrying`, where nobody would ever claim or
finish it. Each run of `processor_claim_events` therefore ends the waiting events of archived
integrations as `failed` / `integration_archived` before it claims anything. Archiving is final, so this
needs no lock on the integration, and an event missed by one run is ended by the next. The lost attempt
stays recorded as `lease_expired`.

### 10.5 Success with lost acknowledgement

- Sender lost our 202 → retries → "duplicate" with the same `eventId`.
- Processor committed T2 but the Lambda reported an error/timeout → the event is already
  `succeeded`; it is never due again; nothing repeats.

### 10.6 Why no async invoke, SQS or ECS worker

| Option                   | Why not now                                                                                                                   |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Async invoke from ingest | needs a paid Lambda interface endpoint from isolated subnets; second retry path; ≤ 1 min delay is acceptable for these events |
| SQS + DLQ                | duplicates state that must be in PostgreSQL anyway; payload stored in a second place                                          |
| ECS worker               | always-on cost; Lambda fits short jobs                                                                                        |

If lower latency is required later: add the Lambda endpoint and an async "hint" with **0 retries**
– the processor still only claims through PostgreSQL.

### 10.7 Processor runs

- `rate(1 minute)`: claim and process due events one at a time until none are due or the 90 s budget is
  used (no new claim with less than 35 s of it left) (like the export worker), with reserved concurrency **1–2**.
- `rate(1 hour)`: retention clean-up (Section 8.5) and retiring rotated signing secrets.
- **Status:** both schedules are written as code (13.8) and not deployed. Events are processed only by the local
  command (`npm run integrations:processor`). The clean-up runs only when someone starts it by hand with
  `--cleanup` (13.6 Gate 5).
- **One clean-up call** covers all organizations and is one statement: all of it is saved, or nothing. It removes at
  most 5,000 payloads and at most 5,000 events. Expired idempotency keys and signing secrets have no limit. The
  command makes one call and says when a limit was reached. Decided in 13.8: the hourly schedule also makes one call,
  so up to 5,000 events per hour are removed, and a warning is logged at the limit.
- **Counts:** payloads purged, events deleted, idempotency keys deleted, secrets retired. An event older than 180 days
  whose payload is still stored can be counted as purged **and** as deleted. Attempts are deleted with their event and
  not counted.
- **The expired-lease step never waits for an integration (0056):** one that is being changed at that
  moment is skipped and handled by the next run, so one open change cannot hold up other organizations.

---

## 11. Retry, failure and outage policy

### 11.1 Error classes

| Class                    | Examples                                                                                                                                                           | Result                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| Transient                | connection refused/reset, `57P01`, `08xxx`, `40001`, `40P01`, `55P03` lock timeout, statement timeout, KMS/Cognito throttling                                      | `retrying` with backoff                                                                               |
| Permanent                | handler validation, unknown event type, cohort/learner not found or not in org, `23514` business rule, scope or event type no longer allowed, integration archived | `failed` (no automatic retry)                                                                         |
| Authorization may return | `integration_inactive`, `organization_inactive`, `acting_member_invalid` after the claim (13.6, 13.7)                                                              | `retrying`; at most 6 attempts, then `dead_lettered`                                                  |
| Unknown error            | anything not listed (code `internal`)                                                                                                                              | `retrying`; at most 6 attempts, then `dead_lettered`                                                  |
| Claim lost               | `claim_invalid` (other token, lease expired, already finished)                                                                                                     | the worker writes **nothing**                                                                         |
| Lease expired            | worker crash/timeout                                                                                                                                               | counts as an attempt; transient path. Integration archived: `failed`, also on the last attempt (0056) |

### 11.2 Backoff

Attempt delays: 1 min → 5 min → 15 min → 1 h → 4 h, each ±20 % jitter; `max_attempts = 6`.
After the 6th failed attempt: **`dead_lettered`** (+ audit `integration.event_dead_lettered`).

**Manual replay** (`failed`/`dead_lettered` only; never `succeeded`): status → `pending`,
`next_attempt_at = now()`, a new attempt series (`replay_count + 1`, attempt history kept),
audit `integration.event_replayed` with the actor. Replay of an event whose integration is not
active is refused.

**Replay safety (0055):** the replay locks the integration first and the event second (the same order as
`integration_archive`), so a replay and an archive at the same moment wait for each other. It checks at
replay time, not later in the processor, that the integration and organization are active, the scope and
event type are still allowed and the acting member is still valid. At most 100 replays per event. A
refused replay changes nothing and writes no audit entry. The clean-up repeats its conditions on the rows
it changes, so it cannot purge an event that was just replayed.

**Replay from the web app (13.6 Gate 4):** the service calls the database function in one READ COMMITTED
transaction. Afterwards, in the same transaction, a new statement checks again that the user is an active Owner
or Admin, and that the event has exactly the next replay number after the one the page showed. Otherwise
everything is rolled back, including the audit entry. If the connection is lost during the commit, the user is
told that the result could not be confirmed. Limit: 30 replays per user in 10 minutes, per server process. See the
[Gate 4 document](stage-13.6-gate-4-proposal.md).

### 11.3 Outage policy

| Dependency down | Webhook ingest                                   | API writes (POST)                                        | API reads (GET)                                                                       | Processor           |
| --------------- | ------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------- |
| **DynamoDB**    | **503** (rate check impossible) – sender retries | **503**                                                  | allowed, warning metric; API Gateway throttling + reserved concurrency limit the load | unaffected          |
| **PostgreSQL**  | 503                                              | 503                                                      | 503                                                                                   | transient → retries |
| **KMS**         | cached secrets still verify; uncached → 503      | unaffected                                               | unaffected                                                                            | unaffected          |
| **Cognito**     | unaffected                                       | new tokens impossible; existing tokens work until expiry | same                                                                                  | unaffected          |

**Trade-off:** failing closed on DynamoDB means a DynamoDB outage stops webhook intake and API
writes (senders retry later), but no client can bypass its write limit and flood the small RDS
instance. Reads stay available because they change nothing and are still bounded by API Gateway
throttling. Duplicate detection never needs DynamoDB for correctness.

---

## 12. Event status lifecycle and investigation

```mermaid
stateDiagram-v2
    [*] --> RECEIVED: DynamoDB only – seen at the edge
    RECEIVED --> pending: PostgreSQL row committed
    pending --> processing: T1 claim
    processing --> succeeded: T2 commit
    processing --> retrying: transient error or lease expired
    retrying --> processing: next_attempt_at reached
    processing --> failed: permanent error
    processing --> dead_lettered: transient error on the last attempt
    pending --> failed: integration archived
    retrying --> failed: integration archived
    failed --> pending: manual replay
    dead_lettered --> pending: manual replay
    succeeded --> [*]
```

| Status                                                                      | Stored in       |
| --------------------------------------------------------------------------- | --------------- |
| `RECEIVED`, `ACCEPTED` (edge markers)                                       | DynamoDB only   |
| `pending`, `processing`, `retrying`, `succeeded`, `failed`, `dead_lettered` | PostgreSQL only |

**Investigating an event** (the read service, the pages and the replay exist since 13.6 Gates 2–4; planned: the API in 13.7; UI _Settings → Integrations → Events → event_, or
`GET /v1/events/{id}`): status, type, received/completed times, attempts and `max_attempts`,
`next_attempt_at`, `last_error_code`, `result_ref`, replay count, every attempt (start, end,
outcome, error code) and related audit rows; logs searchable by `eventId`. Of the payload, the page will
show only the learner and the cohort, only to Owner/Admin and only until it is purged (decision D2 of the
13.6 plan).

---

## 13. Integration lifecycle

All actions require `integrations:manage` (Owner, Admin) and write an **audit event**
(no secrets, no payloads in `details`).

| #   | Action                          | What happens                                                                                                                                                                                                                     | Audit action                                                            |
| --- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 1   | **Create**                      | name, allowed event types, scopes (subset allowed by the creator's role); creator becomes acting member; row `active`                                                                                                            | `integration.created`                                                   |
| 2   | **Issue API credentials**       | Cognito app client created; secret shown once; `integration_api_clients` row                                                                                                                                                     | `integration.api_client_created`                                        |
| 3   | **Issue signing secret**        | KMS envelope; secret shown once                                                                                                                                                                                                  | `integration.signing_secret_created`                                    |
| 4   | **Rotate**                      | API: add second client secret (or second client), retire old after confirmation/grace. Webhook: version n+1, n retiring 7 days                                                                                                   | `integration.api_secret_rotated` / `integration.signing_secret_rotated` |
| 5   | **Change scopes / event types** | PostgreSQL first (narrowing effective immediately), then Cognito `UpdateUserPoolClient` with the **full** client configuration (that API resets omitted settings)                                                                | `integration.scopes_changed`                                            |
| 6   | **Disable** (reversible)        | status `disabled`: webhooks 401, API 403 immediately; credentials kept; pending events stay pending (processor skips them)                                                                                                       | `integration.disabled` / `integration.enabled`                          |
| 7   | **Reassign acting member**      | see 13.7                                                                                                                                                                                                                         | `integration.acting_member_reassigned`                                  |
| 8   | **Revoke credential**           | signing secret: immediate. API client: immediate. One Cognito client secret: no new tokens, but tokens already issued stay valid ≤ 15 min (Section 5.3.1)                                                                        | `integration.credential_revoked`                                        |
| 9   | **Archive** (final)             | Cognito clients deleted, all signing secrets revoked (ciphertext cleared), pending/retrying events → `failed` with `integration_archived` (an event held by a worker is ended later, 10.4); row kept for history; no hard delete | `integration.archived`                                                  |

### 13.7 Acting-member reassignment

1. **Guard (database):** a trigger on `memberships` refuses (SQLSTATE `23514`, clear message)
   removing, suspending or changing the role of a member who is the acting member of any
   non-archived integration to a role without `integrations:manage`. This covers every path:
   admin removal, role change, owner transfer, leaving the organization.
2. **UI:** member removal/role change screens show the blocking integrations with a
   **Reassign** action.
3. **Reassign** (`app.integration_reassign`): target must be an active Owner/Admin of the same
   organization; integration scopes must be within the target's role; one transaction; audited
   with old and new member ids.
4. **Safety net:** if an acting member is nevertheless invalid (e.g. manual data repair), API calls
   return 403 `integration_needs_reassignment`, webhooks are still **accepted** (so no data is
   lost) but processing marks events `retrying` with code `acting_member_invalid` until reassigned
   or dead-lettered; the Integrations page shows a banner.
5. Organization suspension: the existing check blocks all integration access while suspended.

---

## 14. PostgreSQL schema proposal

All tables: **FORCE ROW LEVEL SECURITY**, org-scoped policies, **no direct DML for
`credentialtrack_app`**; changes only through `SECURITY DEFINER` functions that check
`p_org_id = app.current_org_id()` (existing pattern). New enum **types only** – no `ADD VALUE` on
existing enums (avoids 55P04).

| Migration                            | Objects                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0048_integrations**                | enum `integration_status` (`active`,`disabled`,`archived`); `integrations`; `integration_api_clients`; `integration_signing_secrets`; login roles `credentialtrack_integration_ingest`, `_processor`, `_api` (no table grants, Section 14.2; passwords set by bootstrap, not in SQL); internal `app.integration_guard`, `app.integration_enroll_core`; `INSERT ON enrollments` to `credentialtrack_rls`; permission `integrations:manage` (TS matrix + policies); membership guard trigger (13.7); web-only admin functions `app.integration_create/_update/_disable/_enable/_archive/_reassign/_secret_add/_secret_revoke/_api_client_add/_api_client_revoke` |
| **0049_inbound_events**              | enum `inbound_event_status`; `inbound_events`; `inbound_event_attempts`; ingest functions `app.ingest_*`; processor functions `app.processor_*`; web-only `app.integration_admin_replay`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **0050_api_idempotency**             | `api_idempotency_keys`; API functions `app.api_*` (Section 14.2.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **0051_integration_cognito_tasks**   | `integration_cognito_tasks`: a Cognito client is reserved before it is created, and a trigger records the deletion of a revoked one; functions to reserve, confirm, abandon, claim, complete, fail, list and retry; `app.integration_signing_secret_list`                                                                                                                                                                                                                                                                                                                                                                                                      |
| **0052_integration_api_client_list** | `app.integration_api_client_list` (metadata and the reserved client name)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **0053_integration_api_secret_ops**  | `integration_api_secret_ops`: every client-secret change is recorded before Cognito is called; functions to begin, finish, fail, claim, list and retry ([rotation recovery](stage-13.2-rotation-recovery-proposal.md), Section 5)                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **0054_event_processor_lease**       | Functions only: lease check on the real clock, `app.processor_process_event` (replaces three functions), internal handlers, jitter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **0055_event_replay_safety**         | Index on `inbound_events (organization_id, received_at, id)`; replaces `app.integration_replay_core` and `app.processor_retention_cleanup` in place (11.2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **0056_event_archive_recovery**      | Replaces `app.processor_claim_events` in place (10.4)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **0057_event_list_policy**           | Read policy `inbound_events_select`: the Owner/Admin check runs once per query instead of once per row, with the same access (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

0048–0050 are in commit `80437b6`, 0051–0056 in `8c9e932`; 0057 in `c05538f`. All are applied to the
test database and to the isolated browser-test copy, not to development or production.

**Read policy of `inbound_events` (0057).** The web role reads events directly, under this rule:

```sql
ALTER POLICY inbound_events_select ON public.inbound_events
  USING (organization_id = app.current_org_id()
         AND organization_id = (
               SELECT app.current_org_id()
                WHERE app.has_org_role(app.current_org_id(),
                                       ARRAY['owner', 'admin']::public.member_role[])));
```

The sub-select returns one value and uses no column of the row, and `app.has_org_role` is `STABLE`, so
PostgreSQL checks the role once per query. The value is the organization **for which the role was checked**;
this keeps role and rows together even if `app.org_id` changes while a query runs. An earlier text without
this link was rejected. Comparison with the old rule, measurements and limits:
[Gate 2 document](stage-13.6-gate-2-proposal.md), Sections 7 and 13.

### 14.1 Tables

**`integrations`** – `id` uuid PK · `organization_id` · `public_id` text UNIQUE (random, `int_` +
22 chars, used in webhook URLs) · `name` (1–100, no control chars) · `provider` (CHECK in
`generic_hmac_v1`) · `status` · `acting_user_id` (FK `(organization_id, acting_user_id)` →
memberships) · `scopes` text[] (CHECK ⊆ allowed list) · `allowed_event_types` text[] (CHECK ⊆
catalogue) · `rate_limits` jsonb (optional overrides) · `created_by`, `created_at`, `updated_at`,
`disabled_at`, `archived_at`.

**`integration_api_clients`** – `id` · `organization_id` · `integration_id` · `cognito_client_id`
UNIQUE · `status` (`active`,`revoked`) · `created_at`, `revoked_at`. CHECK/partial index: at most
2 active per integration. **No secret column.**

**`integration_signing_secrets`** – `id` · `organization_id` · `integration_id` · `version` ·
`status` (`active`,`retiring`,`revoked`) · `kms_key_arn` · `encrypted_data_key` bytea · `iv`
bytea(12) · `ciphertext` bytea · `auth_tag` bytea(16) · `created_at`, `retire_at`, `revoked_at`.
CHECK: revoked ⇒ key/ciphertext columns NULL; at most 2 non-revoked. **No grant to the app role.**

**`inbound_events`** – `id` · `organization_id` · `integration_id` · `delivery_id` (1–100) ·
`event_type` · `payload` jsonb (`pg_column_size ≤ 65536`, NULL after purge) · `payload_sha256` ·
`status` · `attempts` · `max_attempts` (6) · `replay_count` · `next_attempt_at` · `claim_token` ·
`lease_expires_at` · `last_error_code` (CHECK format) · `result_ref` jsonb (ids/result codes only) ·
`received_at`, `completed_at`, `payload_purged_at`.
**UNIQUE (`integration_id`, `delivery_id`)**; lifecycle CHECK (like `report_exports`); indexes
`(status, next_attempt_at)`, `(status, lease_expires_at)`, `(status, completed_at)`,
`(organization_id, integration_id, received_at)` and, from 0055, `(organization_id, received_at, id)`.

**`inbound_event_attempts`** – `id` PK · UNIQUE (`organization_id`, `event_id`, `replay_no`, `attempt_no`) ·
`started_at`, `finished_at` · `outcome` (`succeeded`,`transient_error`,`permanent_error`,
`lease_expired`) · `error_code`. Codes only.

**`api_idempotency_keys`** – PK (`integration_id`, `key`) · `organization_id` · `method_path` ·
`request_sha256` · `status` (`in_progress`,`completed`) · `response_status` ·
`response_body` jsonb (≤ 8 KB, ids only) · `created_at`, `expires_at` (24 h). Same key + different
request hash → 422 `idempotency_key_reused`.

**`integration_cognito_tasks`** (0051) and **`integration_api_secret_ops`** (0053) – durable records of
unfinished Cognito work. They hold Cognito client ids and secret **ids**, never a secret value. No grant
to the app role; only the functions in 14.2.3 use them.

### 14.2 Roles

**R7 decision (approved, revision 3.2):** three separate PostgreSQL **login** roles, one per Lambda,
each with its own credential. None is a member of `credentialtrack_app` or of each other. None has
any table, view or sequence privilege. Each can execute only its own function allow-list.

| Role                                       | Login            | Used by                | Gets                                                                                                                                  |
| ------------------------------------------ | ---------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `credentialtrack_app` (existing)           | yes              | web app (ECS)          | unchanged; plus the web-only integration **admin** functions (create, rotate, revoke, disable, archive, reassign, replay from the UI) |
| `credentialtrack_integration_ingest` 🆕    | yes              | webhook ingest Lambda  | EXECUTE on the **ingest** allow-list only (14.2.3)                                                                                    |
| `credentialtrack_integration_processor` 🆕 | yes              | event processor Lambda | EXECUTE on the **processor** allow-list only                                                                                          |
| `credentialtrack_integration_api` 🆕       | yes              | external API Lambda    | EXECUTE on the **API** allow-list only                                                                                                |
| `credentialtrack_rls` (existing)           | **no** (NOLOGIN) | owner only             | **owns every new SECURITY DEFINER function** and the internal guard/cores; gets only the extra grants in 14.2.6                       |

The earlier single-role and membership designs are **rejected** (membership would inherit 100 web
functions and 14 writable tables; one shared credential would let a compromise of one Lambda act as
the other two).

#### 14.2.1 Role definition (same for all three; only name and connection limit differ)

```sql
CREATE ROLE credentialtrack_integration_ingest      -- likewise _processor, _api
  LOGIN PASSWORD '…'      -- from its OWN Secrets Manager secret (14.2.2), set by the bootstrap step
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
  NOINHERIT               -- an accidental future role grant is still not inherited
  CONNECTION LIMIT 10;    -- ingest 10, processor 2, api 10 (= Lambda reserved concurrency)
GRANT CONNECT ON DATABASE credentialtrack TO credentialtrack_integration_ingest;
GRANT USAGE ON SCHEMA app TO credentialtrack_integration_ingest;
-- No GRANT on any table, view, sequence, or on schema public. No role memberships.
-- EXECUTE only on this role's allow-list (14.2.3).
```

#### 14.2.2 Credential plan

| Lambda    | DB login role                           | Secret (one per role)                              | IAM: `secretsmanager:GetSecretValue` on |
| --------- | --------------------------------------- | -------------------------------------------------- | --------------------------------------- |
| ingest    | `credentialtrack_integration_ingest`    | `credentialtrack/<stage>/db-integration-ingest`    | **only** the ingest secret ARN          |
| processor | `credentialtrack_integration_processor` | `credentialtrack/<stage>/db-integration-processor` | **only** the processor secret ARN       |
| API       | `credentialtrack_integration_api`       | `credentialtrack/<stage>/db-integration-api`       | **only** the API secret ARN             |

- Each secret holds only `username` + `password` (host/port/database come from non-secret
  configuration, like the existing app secret). Generated by CDK (`generateSecretString`), never
  printed, never in logs, environment variables hold only the **secret ARN**.
- The bootstrap step (existing deployment migration task) reads the three secrets and creates or
  updates the roles' passwords. Its task role gets read access to the three secret ARNs; no Lambda
  gets access to another Lambda's secret or to the app/owner secrets.
- Each Lambda caches its credential in memory for the life of the execution environment (one
  `GetSecretValue` per cold start).
- Compromise of one Lambda exposes only its own role: the other two roles' functions return
  `42501` for it (test 22b), and IAM denies reading the other secrets (test 22j).
- Rotation: manual in Stage 13 (new password in the secret → bootstrap step → Lambdas pick it up on
  the next cold start). Automatic rotation (needs a rotation Lambda) is a Stage 16 decision.

#### 14.2.3 Role permission matrix (EXECUTE)

All functions are new (0048–0054; three were replaced in place by 0055 and 0056 with the same owner,
search path and grants), `SECURITY DEFINER`, owner `credentialtrack_rls`, and granted to
**exactly one** role. Names are prefixed by role so the allow-lists are visible and testable.

| Function                                                                                                                                                                                                                                                                                                        | ingest | processor | api | app (web) | Guard / scope                                                                                                                                                 | Returns                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----: | :-------: | :-: | :-------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `app.ingest_resolve_integration(p_public_id)`                                                                                                                                                                                                                                                                   |   ✅   |     –     |  –  |     –     | integration + organization active                                                                                                                             | integration id, organization id, allowed event types, rate-limit settings                   |
| `app.ingest_active_signing_secrets(p_integration_id)`                                                                                                                                                                                                                                                           |   ✅   |     –     |  –  |     –     | integration active                                                                                                                                            | **encrypted** active/retiring secrets (id, version, ciphertext fields)                      |
| `app.ingest_record_event(p_integration_id, p_secret_id, p_delivery_id, p_type, p_payload, p_sha256)`                                                                                                                                                                                                            |   ✅   |     –     |  –  |     –     | integration active; type ∈ allowed types; organization taken **from the integration row**                                                                     | event id, status, duplicate flag                                                            |
| `app.processor_claim_events(p_limit)`                                                                                                                                                                                                                                                                           |   –    |    ✅     |  –  |     –     | due events of active integrations only                                                                                                                        | event id, claim token, type (payload is **not** returned)                                   |
| `app.processor_process_event(p_event_id, p_claim_token)` (0054)                                                                                                                                                                                                                                                 |   –    |    ✅     |  –  |     –     | token + lease on the real clock after the row lock; integration guard; enrollment: `enrollments.write` ∈ integration scopes + acting member `learners:enroll` | result code; enrollment id, `created`/`already_enrolled`                                    |
| `app.processor_fail_event(p_event_id, p_claim_token, p_error_code, p_permanent)`                                                                                                                                                                                                                                |   –    |    ✅     |  –  |     –     | claim token + lease                                                                                                                                           | status, next attempt                                                                        |
| `app.processor_retention_cleanup()`                                                                                                                                                                                                                                                                             |   –    |    ✅     |  –  |     –     | none (system job; bounded batches)                                                                                                                            | counts (payloads purged, events deleted, idempotency keys deleted, signing secrets retired) |
| `app.api_authorization_snapshot(p_cognito_client_id)`                                                                                                                                                                                                                                                           |   –    |     –     | ✅  |     –     | none (it **is** the check input, 5.4 check 3)                                                                                                                 | client/integration/organization status, current scopes, acting user, member role/status     |
| `app.api_me()`                                                                                                                                                                                                                                                                                                  |   –    |     –     | ✅  |     –     | API guard, any scope                                                                                                                                          | integration name, organization name, scopes                                                 |
| `app.api_list_events(…)` / `app.api_get_event(p_event_id)`                                                                                                                                                                                                                                                      |   –    |     –     | ✅  |     –     | `events.read` → `integrations:manage`                                                                                                                         | metadata + attempts, **no payload**                                                         |
| `app.api_replay_event(p_event_id)`                                                                                                                                                                                                                                                                              |   –    |     –     | ✅  |     –     | `events.replay` → `integrations:manage`                                                                                                                       | status                                                                                      |
| `app.api_list_members(p_role, p_after, p_limit)`                                                                                                                                                                                                                                                                |   –    |     –     | ✅  |     –     | `members.read` → `members:view`                                                                                                                               | learner id, role, status – **no names/emails**                                              |
| `app.api_list_enrollments(p_cohort_id, p_after, p_limit)`                                                                                                                                                                                                                                                       |   –    |     –     | ✅  |     –     | `enrollments.read` → `enrollments:view`                                                                                                                       | enrollment id, cohort id, learner id, status, dates                                         |
| `app.api_enroll_learner(p_cohort_id, p_learner_id)`                                                                                                                                                                                                                                                             |   –    |     –     | ✅  |     –     | `enrollments.write` → `learners:enroll`                                                                                                                       | enrollment id, `created`/`already_enrolled`                                                 |
| `app.api_list_certificates(…)` / `app.api_get_certificate(p_id)`                                                                                                                                                                                                                                                |   –    |     –     | ✅  |     –     | `certificates.read` → `certificates:issue` (see 16.1)                                                                                                         | id, learner id, program id, status, issued/expiry dates                                     |
| `app.api_idempotency_begin(…)` / `app.api_idempotency_finish(…)`                                                                                                                                                                                                                                                |   –    |     –     | ✅  |     –     | API guard                                                                                                                                                     | stored response (ids only)                                                                  |
| `app.integration_create/_update/_disable/_enable/_archive/_reassign/_secret_add/_secret_revoke/_api_client_revoke`, `app.integration_admin_replay`                                                                                                                                                              |   –    |     –     |  –  |    ✅     | existing web pattern (`p_org_id = app.current_org_id()` + `integrations:manage`)                                                                              | –                                                                                           |
| `app.integration_api_client_reserve/_confirm/_abandon`, `app.integration_cognito_tasks_claim`, `app.integration_cognito_task_complete/_fail/_list/_retry`, `app.integration_signing_secret_list` (0051); `app.integration_api_client_list` (0052)                                                               |   –    |     –     |  –  |    ✅     | existing web pattern (Owner/Admin of the current organization)                                                                                                | ids, states and metadata, never a secret                                                    |
| `app.integration_api_secret_op_begin/_finish/_fail/_list/_retry`, `app.integration_api_secret_ops_claim` (0053)                                                                                                                                                                                                 |   –    |     –     |  –  |    ✅     | existing web pattern; `finish` and `fail` also need the operation's lease                                                                                     | Cognito secret **ids** and states, never a value                                            |
| **Internal** `app.integration_guard(…)`, `app.integration_enroll_core(…)`, `app.processor_claimed_event(…)`, `app.processor_run_ping(…)`, `app.processor_run_enrollment(…)`, `app.integration_replay_core(…)`, `app.integration_api_secret_recorded_ids(…)`, and since 0051 `app.integration_api_client_add(…)` |   –    |     –     |  –  |     –     | **not executable by any login role**; called only inside the functions above (owner privilege)                                                                | –                                                                                           |

**Shared logic without shared grants:** `app.api_enroll_learner` and
`app.processor_process_event` (through the internal `app.processor_run_enrollment`) are thin entry points with different context checks;
both call the internal `app.integration_enroll_core`, which does the plain `INSERT` (so the
existing `enrollments_guard` trigger, foreign keys, unique constraint and audit action apply).

#### 14.2.4 Mandatory rules for every new SECURITY DEFINER function

| Rule                                                                                                                                                                                                                                                                                                     | Enforced by                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| **Safe fixed search_path:** `SET search_path = pg_catalog, pg_temp` (`pg_temp` explicitly **last**, so a temporary table created by a caller can never shadow a name) **and** every table, function and type reference is schema-qualified (`public.…`, `app.…`).                                        | test 22d + review checklist |
| **Owner is not a login role:** owner `credentialtrack_rls` (`rolcanlogin = false`); never `credentialtrack_owner` (migration login), never an integration or app login role.                                                                                                                             | test 22d                    |
| `REVOKE ALL … FROM PUBLIC`, then `GRANT EXECUTE` to **one** role.                                                                                                                                                                                                                                        | tests 22a, 22d              |
| **Internal guard/cores are not callable** by `credentialtrack_app` or any integration login role (no grant at all).                                                                                                                                                                                      | test 22c                    |
| **Tenant filter:** every query on a tenant table has `organization_id = v_org` where `v_org` comes **only** from the validated integration context (the integration row loaded by the guard, or the claimed event row) – never from a function argument. No function takes an organization id parameter. | tests 22e, 22f + review     |
| Lookups by id always combine id **and** `organization_id` (an id from another organization behaves like an unknown id).                                                                                                                                                                                  | test 22e                    |
| No dynamic SQL (`EXECUTE format(…)`) in integration functions.                                                                                                                                                                                                                                           | review checklist            |

Note: all 176 existing `SECURITY DEFINER` declarations in the migrations use
`SET search_path = pg_catalog` (checked by grep; none places `pg_temp` last) and schema-qualify their references. They are **not changed** in Stage 13; an
inventory is recorded for Stage 16.

#### 14.2.5 Guards per role

| Role      | Where the tenant comes from                                                                                                                               | Guard (inside the function, same transaction)                                                                                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ingest    | the integration row found by the public id (before HMAC) and by integration id (after HMAC, verified by the Lambda)                                       | integration + organization active; event type allowed; organization copied from the integration row                                                                                                                                   |
| processor | the **claimed event row** (`event_id` + `claim_token` + `status = processing` + lease not expired) → its integration → its organization and acting member | integration + organization active; scope ∈ current integration scopes; acting member active with the mapped permission (`app.has_org_role`) – evaluated with `app.user_id`/`app.org_id` set from the event row                        |
| api       | the authorization snapshot (5.4 check 3) → `withIntegrationDbContext` sets `app.user_id`, `app.org_id`, `app.integration_id`, `app.integration_client_id` | client row active and belongs to the integration; integration + organization active; integration org = `app.current_org_id()`; acting user = `app.current_user_id()`; scope ∈ current scopes; acting member has the mapped permission |

The ingest function trusts that the Lambda verified the HMAC (PostgreSQL cannot); it still never
accepts an organization id, and an inactive integration is refused in the database as well.

#### 14.2.6 New grants for the owner role `credentialtrack_rls`

It already has `SELECT` on `enrollments`, `cohorts`, `certificates`, `UPDATE (status)` on
`cohorts`, `INSERT` on `audit_events` and the all-rows helper policies. New:

- `INSERT ON public.enrollments` (verified needed in 13.1);
- `SELECT`/`INSERT`/`UPDATE`/`DELETE` on the new integration tables (0048–0053) with the standard
  `rls_helper_all` policy (required by the existing `rls-helper-role.test.ts` rule);
- any further `SELECT` a list function needs, **column by column**, listed in the migration header.

Because the owner's helper policies allow all rows, tenant isolation inside these functions rests
on the rules in 14.2.4 and is proven by tests 22e–22f (same model as the existing trusted
functions).

#### 14.2.7 13.1 evidence (local PostgreSQL 17.12, one transaction, rolled back)

A single-role spike validated the building blocks used by all three roles: a login-less owner,
no table grants, one granted SECURITY DEFINER function, enrollment through the existing guard
trigger, and refusal of direct access, web-only functions, foreign tenant context, removed scope
and disabled integration (details: verification report 1.7). The three-role split, the per-role
allow-lists and `pg_temp`-last search paths are **design** – proven by tests 22a–22j in 13.2.

❓ Deployment check: the RDS bootstrap user can create the three roles (verified locally with a
non-superuser `CREATEROLE` simulation in the first 13.1 test).

### 14.3 Audit actions

`integration.created`, `.updated`, `.scopes_changed`, `.disabled`, `.enabled`, `.archived`,
`.acting_member_reassigned`, `.api_client_created`, `.api_secret_rotated`,
`.signing_secret_created`, `.signing_secret_rotated`, `.credential_revoked`, `.event_replayed`,
`.event_dead_lettered`; from 0053 also `.api_secret_rotation_started`, `.api_secret_rotation_reverted`,
`.api_secret_deletion_requested`, `.api_secret_deletion_cancelled` and `.api_secret_operation_closed`.
An event that ends because its integration was archived has no entry of its own: the archive is the
audited action. Business changes made by events keep their existing audit actions with
`actor_user_id` = acting member and `details.integrationId` / `details.eventId`.

---

## 15. IAM permission matrix

| Principal                                                                                                                                                 | Allowed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Explicitly **not** allowed                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **Web task role** (Next.js, ECS)                                                                                                                          | existing S3 statements; `cognito-idp:CreateUserPoolClient`, `UpdateUserPoolClient`, `DeleteUserPoolClient`, `AddUserPoolClientSecret`, `DeleteUserPoolClientSecret`, `ListUserPoolClientSecrets` (action names verified) on **this user pool ARN only**; `kms:GenerateDataKey` on the integration key with conditions `StringEquals kms:EncryptionContext:app = credentialtrack`, `StringEquals kms:EncryptionContext:purpose = webhook-signing-secret`, `ForAllValues:StringEquals kms:EncryptionContextKeys` = the 5 keys | `kms:Decrypt`, `cognito-idp:DescribeUserPoolClient`, `cognito-idp:ListUserPoolClients` (decision C), DynamoDB, Lambda invoke |
| **Cognito clean-up worker role** (**not built**: decided 2026-12-17, a left-over client is removed by hand, [runbook](integration-runbook.md), Section 6) | `cognito-idp:ListUserPoolClients` (find an orphan by its reserved name `ct-<task id>` after an unanswered create) and `cognito-idp:DeleteUserPoolClient` on **this user pool ARN only**; its own DB secret; VPC + logs                                                                                                                                                                                                                                                                                                      | KMS, DynamoDB, every other Cognito action                                                                                    |
| **Ingest Lambda role**                                                                                                                                    | `kms:Decrypt` on the integration key with the same context conditions (+ `kms:EncryptionContextKeys` must equal the 5 keys); `dynamodb:PutItem`, `GetItem`, `UpdateItem` on the edge table; `secretsmanager:GetSecretValue` on **its own** secret `db-integration-ingest` only; VPC + logs (managed policy)                                                                                                                                                                                                                 | `kms:Encrypt`/`GenerateDataKey`, `dynamodb:Scan/Query/DeleteItem`, Cognito                                                   |
| **External API Lambda role**                                                                                                                              | `dynamodb:UpdateItem` on the edge table (rate counters) ❓ restricted with `dynamodb:LeadingKeys` `RL#*`; `secretsmanager:GetSecretValue` on **its own** secret `db-integration-api` only; VPC + logs                                                                                                                                                                                                                                                                                                                       | KMS, Cognito admin, Lambda invoke                                                                                            |
| **Processor Lambda role**                                                                                                                                 | `secretsmanager:GetSecretValue` on **its own** secret `db-integration-processor` only; VPC + logs                                                                                                                                                                                                                                                                                                                                                                                                                           | KMS, DynamoDB, Cognito                                                                                                       |
| **Deployment migration task role** (existing)                                                                                                             | additionally `secretsmanager:GetSecretValue` on the 3 integration DB secrets (to create roles / set passwords)                                                                                                                                                                                                                                                                                                                                                                                                              | –                                                                                                                            |
| **Lambda authorizer role** (planned)                                                                                                                      | logs only (outside the VPC; JWKS fetched over public HTTPS)                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | everything else (no VPC, no DB, no KMS, no DynamoDB, no Cognito API)                                                         |
| **API Gateway**                                                                                                                                           | invoke the ingest, API and authorizer Lambdas (resource-based permissions scoped to this API's source ARN); write access logs                                                                                                                                                                                                                                                                                                                                                                                               | invoke the processor                                                                                                         |
| **EventBridge**                                                                                                                                           | invoke the processor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | —                                                                                                                            |
| **KMS key policy**                                                                                                                                        | account root (administration); no grants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | wildcard principals                                                                                                          |

The processor has **no API Gateway route and no resource policy for API Gateway**, so it cannot be
called from outside.

---

## 16. External API reference (draft)

### 16.1 Scopes

| Scope (`credentialtrack-api/…`) | Acting member must have (existing permission)                                                |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| `events.read`                   | `integrations:manage` 🆕                                                                     |
| `events.replay`                 | `integrations:manage` 🆕                                                                     |
| `members.read`                  | `members:view`                                                                               |
| `enrollments.read`              | `enrollments:view`                                                                           |
| `enrollments.write`             | `learners:enroll`                                                                            |
| `certificates.read`             | `certificates:issue` (owner, admin, coordinator) – resolved in 13.1 from the code, see below |

**How `certificates.read` was resolved (code inspection, not a guess):** the organization-wide
certificate list and detail that these endpoints mirror are the **certificate register**.
`getCertificateRegister()` and `getCertificateDetail()`
(`src/server/training/certificate-register.ts`) both refuse unless
`hasPermission(role, "certificates:issue")`, and the existing route
`GET /api/v1/orgs/[slug]/certificates` declares `permission: "certificates:issue"`. The RLS
policy `certificates_select` (0030) additionally lets **assessors** read rows, but only for the
per-enrollment view (`listEnrollmentCertificates`, `enrollments:view`) – not the organization-wide
register. So the integration endpoints use `certificates:issue` (owner, admin, coordinator); an
assessor cannot be an acting member for this scope. The API returns ids only, never the holder
names/emails the register shows.

### 16.2 Common rules

- `Authorization: Bearer <access token>` on every route except webhooks.
- Responses: existing envelope `{data, meta?}` / `{error:{code,message,requestId}}`; header
  `x-request-id`.
- Lists: cursor paging `?cursor=&limit=` (limit 1–100, default 50) → `meta: {nextCursor}`.
- As built in 13.7, the complete list of codes is in the
  [13.7 plan](stage-13.7-implementation-plan.md), Section 5.
- **Times:** every time in an answer is UTC with milliseconds, e.g. `2026-12-17T09:30:00.000Z`.
- **Certificates:** `status` is `valid` or `revoked`. An expired certificate keeps the status `valid`; the client
  compares `expiresAt` with the current time. The revocation time is not returned.
- Errors: 400 invalid query, 401 missing/invalid/expired token or revoked client, 403 missing scope / integration disabled /
  `integration_needs_reassignment`, 404 not found (also for other tenants' ids), 409, 422, 429, 503.

### 16.3 Endpoints

| Method + path                                       | Body                             | Success                                                           | Idempotency                                             |
| --------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------- |
| `POST /v1/webhooks/{integrationId}`                 | event envelope (Section 8)       | 202 `{eventId,status:"pending"}` / 200 duplicate                  | `X-CT-Delivery-Id` (required)                           |
| `GET /v1/me`                                        | —                                | 200 integration name, organization name, scopes                   | —                                                       |
| `GET /v1/events?status=&type=&cursor=`              | —                                | 200 list (no payloads)                                            | —                                                       |
| `GET /v1/events/{eventId}`                          | —                                | 200 event + attempts (no payload)                                 | —                                                       |
| `POST /v1/events/{eventId}/replay`                  | optional `{expectedReplayCount}` | 202 `{eventId,status:"pending"}`; 409 if not replayable           | `Idempotency-Key` header **required** (changed in 13.7) |
| `GET /v1/members?role=learner&cursor=`              | —                                | 200 `[{memberId, role, status}]` – **no names or emails**         | —                                                       |
| `GET /v1/enrollments?cohortId=&cursor=`             | —                                | 200 list of enrollment ids, cohort, learner id, status, dates     | —                                                       |
| `POST /v1/enrollments`                              | `{cohortId, learnerId}`          | 201 `{enrollmentId,outcome}`; 200 if already enrolled             | `Idempotency-Key` header **required** (1–100 chars)     |
| `GET /v1/certificates?status=&issuedSince=&cursor=` | —                                | 200 list: id, learner id, program id, status, issued/expiry dates | —                                                       |
| `GET /v1/certificates/{certificateId}`              | —                                | 200 one certificate (same fields)                                 | —                                                       |

### 16.4 Examples (fictional data)

```http
POST /v1/enrollments HTTP/1.1
Host: abc123.execute-api.ap-southeast-2.amazonaws.com
Authorization: Bearer eyJraWQiOi...
Idempotency-Key: hr-req-20491
Content-Type: application/json

{"cohortId":"6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30","learnerId":"a83e5f10-7b2c-4d9e-8f61-2c4b9a7d3e15"}
```

```json
{ "data": { "enrollmentId": "0b9d7c52-1e3f-4a6b-8c2d-5e7f9a1b3c4d", "outcome": "created" } }
```

```http
POST /v1/webhooks/int_7Hq2xV9cLm3Rt8Wp5Zk1Ab HTTP/1.1
Content-Type: application/json
X-CT-Timestamp: 1797200000
X-CT-Delivery-Id: dlv_01J9Z6K3QW
X-CT-Signature: v1=5f2c0d…e91a

{"type":"enrollment.requested","data":{"cohortId":"6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30","learnerId":"a83e5f10-7b2c-4d9e-8f61-2c4b9a7d3e15","externalReference":"hr-req-20491"}}
```

```json
{ "data": { "eventId": "0e6a4b21-9c8d-4f7e-a1b2-c3d4e5f60718", "status": "pending" } }
```

```json
{
  "error": {
    "code": "invalid_signature",
    "message": "The request could not be authenticated.",
    "requestId": "req_5Kf2…"
  }
}
```

---

## 17. Security summary

| Requirement                       | How                                                                                                                                                                   |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every event has a verified tenant | tenant = integration's organization, known only after HMAC verification                                                                                               |
| No arbitrary organization ids     | not in paths, query or bodies; strict schemas                                                                                                                         |
| AuthN/AuthZ enforced              | Lambda authorizer (JWT + per-route scope); API Lambda re-checks status, scopes ∩ PostgreSQL, acting member; RLS                                                       |
| Credential revocation             | integration disable, API client revoke, signing-secret revoke: immediate; one Cognito client secret: ≤ 15 min                                                         |
| Webhook signatures                | HMAC-SHA256, constant time, rotation with overlap                                                                                                                     |
| Replay attacks                    | ±5 min timestamp + unique delivery id (DynamoDB fast path, PostgreSQL authoritative)                                                                                  |
| Idempotency scoping               | per integration (therefore per tenant)                                                                                                                                |
| Secrets                           | Cognito holds client secrets; signing secrets KMS-envelope-encrypted; DB password in Secrets Manager                                                                  |
| No sensitive logs                 | Section 8.6; redaction tests                                                                                                                                          |
| Request size and schema           | 64 KB, JSON only, strict Zod                                                                                                                                          |
| Rate limiting                     | per integration (DynamoDB, fail closed for writes) + API Gateway route throttling + reserved concurrency                                                              |
| RLS and tenant isolation          | three login roles (ingest/processor/api), no table grants, disjoint function allow-lists, separate credentials; every function re-checks tenant, acting member, scope |
| Internal endpoints                | processor has no route; DB functions restricted to the integration role                                                                                               |
| Auditable                         | admin actions, replays and dead letters in `audit_events`; full event/attempt history                                                                                 |
| Healthcare data                   | event catalogue excludes personal and clinical data (Section 8.4)                                                                                                     |

---

## 18. Testing strategy

Existing conventions: Vitest; `tests/db` real PostgreSQL with fixture prefixes and advisory
locks for job tests; mocked route tests in `tests/api`; Lambda handler tests in `tests/lambda`;
infra with node:test in `infra/test`. Run from PowerShell on `D:\`.

This table is the original plan, and so are its file names. The tests written so far are in
`tests/integrations` and `tests/db`; the step reports say what each file covers. Tests of the external API
follow in 13.7 and infrastructure tests in 13.8. Tests 25–29 need real AWS and have not been run.

| #   | Test                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Type / file (proposal)                                                                    | AWS needed |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------- |
| 1   | Valid webhook → 202, row `pending`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `tests/integrations/ingest.test.ts` + DB                                                  | no         |
| 2   | Invalid signature / unknown integration → identical 401                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | unit                                                                                      | no         |
| 3   | Expired / future timestamp                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | unit                                                                                      | no         |
| 4   | Replay of a delivery id; same id different body → 409                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | unit + DB                                                                                 | no         |
| 5   | Duplicate after ACCEPTED (fast path, no PostgreSQL call)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | unit with fake edge store                                                                 | no         |
| 6   | 10 concurrent identical deliveries → 1 row, 1 enrollment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `tests/db/inbound-events-concurrency.test.ts`                                             | no         |
| 7   | Worker crash (claim without completion) → reclaimed after lease, one effect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | DB with controlled clock                                                                  | no         |
| 8   | Retry success after transient errors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | DB + fake handler                                                                         | no         |
| 9   | Max attempts → `dead_lettered` + audit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | DB                                                                                        | no         |
| 10  | Permanent failure → `failed`, no retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | DB                                                                                        | no         |
| 11  | Manual replay rules (not `succeeded`, not inactive integration)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | DB                                                                                        | no         |
| 12  | Cross-tenant: other org's cohort/learner → permanent failure; API 404 for other org ids                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `tests/db/cross-tenant-integrations.test.ts`                                              | no         |
| 13  | Unauthorized API: missing/expired/wrong-issuer token, `token_use=id`, user token from the web client (`username` present / `sub ≠ client_id`), missing route scope, scope for another route (cache-key isolation), disabled integration, revoked client, demoted acting member                                                                                                                                                                                                                                                                                                   | authorizer + API handler tests; JWT signed with local test keys (`jose`) and a local JWKS | no         |
| 13b | Revocation semantics: after revoking one client secret a token issued earlier is **still accepted** until expiry (documented behaviour); after disabling the integration or revoking the client row it is refused immediately                                                                                                                                                                                                                                                                                                                                                    | handler tests + DB                                                                        | no         |
| 13c | Scope reduction under cache: authorizer result cached as "allow" for a route, scope then removed in PostgreSQL → next request 403 `insufficient_scope` (API Lambda) **and** the trusted function refuses if called directly                                                                                                                                                                                                                                                                                                                                                      | handler tests + DB                                                                        | no         |
| 14  | Invalid payloads: too large, not JSON, unknown fields, email/organizationId fields, wrong types                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | unit                                                                                      | no         |
| 15  | PostgreSQL down → 503 (ingest), transient (processor)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | mocked + DB (like `db-errors.test.ts`)                                                    | no         |
| 16  | DynamoDB down → duplicate fast path skipped; webhook/API writes 503; reads allowed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | mocked SDK client                                                                         | no         |
| 17  | Consistency cases of Section 9.4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | fake edge store + DB                                                                      | no         |
| 18  | KMS: encryption-context mismatch refused; plaintext never logged; cache respects revocation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | mocked KMS client                                                                         | no         |
| 19  | Acting-member guard blocks removal/demotion; reassignment rules; audit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | DB                                                                                        | no         |
| 20  | Idempotency-Key: same key same request → same response; different request → 422; concurrent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | DB                                                                                        | no         |
| 21  | Retention clean-up: payload purge at 30 d, rows at 180 d, idempotency keys at 24 h                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | DB with clock                                                                             | no         |
| 22  | RLS + grants: new tables forced RLS; app role cannot read secret table; schema-integrity table/FK counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | extend `rls.test.ts`, schema tests                                                        | no         |
| 22a | **Role inventory (each of the 3 roles):** LOGIN, NOBYPASSRLS, NOSUPERUSER, NOINHERIT; member of **no** role (not `credentialtrack_app`, not each other); 0 privileges on every table, view and sequence; executable `app`/`public` functions **equal** its allow-list exactly (set equality – fails on any extra grant or `PUBLIC` EXECUTE)                                                                                                                                                                                                                                      | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22b | **Cross-role denial matrix:** every ingest function as processor/api role, every processor function as ingest/api role, every API function as ingest/processor role → `42501` (3 × 2 combinations, every function); every web-only function (all functions executable by `credentialtrack_app`) → `42501` for all 3 roles; direct SELECT/INSERT/UPDATE/DELETE on every business and integration table → `42501`                                                                                                                                                                  | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22c | **Internal guard and cores not callable:** `app.integration_guard` and `app.integration_enroll_core` → `42501` for the 3 integration roles **and** `credentialtrack_app`; `has_function_privilege` false for every login role                                                                                                                                                                                                                                                                                                                                                    | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22d | **SECURITY DEFINER hygiene (catalog test over all new integration functions):** `prosecdef` true; `proconfig` = `search_path=pg_catalog, pg_temp`; owner = `credentialtrack_rls` with `rolcanlogin = false`; no `PUBLIC` EXECUTE; granted to exactly one role; no function has an organization-id parameter. Informational: inventory of existing definer functions' owners/search paths (no change)                                                                                                                                                                             | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22e | **Real two-organization test:** fixture creates org A and org B (prefixed, cleaned up), each with an integration, API client row, acting admin, cohort, learners, enrollments, certificates and events. Acting as A (each role, each function): B's cohort/learner/certificate/event ids → not found; lists return **only** A rows (counts checked against fixture); enrolling B's learner into A's cohort and A's learner into B's cohort refused; claiming/handling B's event with A's token refused; idempotency keys of A invisible to B; audit rows land in the correct org | `tests/db/cross-tenant-integrations.test.ts`                                              | no         |
| 22f | **Guard refusals per role:** api – revoked client, client of another integration, disabled/archived integration, suspended org, scope removed, acting member demoted/suspended, context org ≠ integration org, missing context; processor – wrong claim token, expired lease, event not `processing`, integration disabled after claim, scope removed after claim; ingest – inactive integration, event type not allowed. Nothing written on refusal                                                                                                                             | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22g | **Reuse of existing rules:** enrollment through `api_enroll_learner` and `processor_process_event` rejected by the existing guard trigger for a closed cohort, archived program, non-learner; duplicate → `already_enrolled`; audit row with `integrationId`; SQL scope→permission→role map equals `permissions.ts` (incl. `certificates.read` → `certificates:issue`)                                                                                                                                                                                                           | DB + unit                                                                                 | no         |
| 22h | **Web role isolation:** `credentialtrack_app` is not a member of any integration role and cannot execute any `ingest_*`/`processor_*`/`api_*` function                                                                                                                                                                                                                                                                                                                                                                                                                           | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22i | **Temp-table shadowing:** an integration role that creates a `pg_temp` table named like a referenced table does not change any function's result                                                                                                                                                                                                                                                                                                                                                                                                                                 | `tests/db/integration-roles.test.ts`                                                      | no         |
| 22j | **Credential separation (infra):** each Lambda's IAM role allows `GetSecretValue` on exactly its own secret ARN; environment variables contain only its own secret ARN; no Lambda can read the app, owner or other integration secrets                                                                                                                                                                                                                                                                                                                                           | `infra/test/integrations.test.ts`                                                         | no         |
| 23  | Logs contain no body, secret, signature, token, email                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | log capture                                                                               | no         |
| 24  | Infra: explicit routes, authorizer + scopes on all non-webhook routes, no `$default`/`{proxy+}`, reserved concurrency, retries 0, IAM conditions, TTL attribute, security group rules                                                                                                                                                                                                                                                                                                                                                                                            | `infra/test/integrations.test.ts`                                                         | no         |
| 25  | **Real** Cognito client-credentials token (no refresh token, 15-min `exp`, claims as expected) accepted by the Lambda authorizer; wrong scope → 403; no header, bad token and expired token → 401                                                                                                                                                                                                                                                                                                                                                                                | after final deploy                                                                        | **yes**    |
| 26  | **Real** KMS encrypt/decrypt with context from both roles; IAM denies the web role `Decrypt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | after final deploy                                                                        | **yes**    |
| 27  | **Real** Lambdas in VPC reach RDS, DynamoDB (gateway endpoint), KMS + Secrets (interface endpoints)                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | after final deploy                                                                        | **yes**    |
| 28  | **Real** API Gateway throttling, 404 for unlisted routes, access-log format                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | after final deploy                                                                        | **yes**    |
| 29  | **Real** Cognito secret rotation APIs on our pool                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | after final deploy                                                                        | **yes**    |

Local development: in-memory `EdgeStore` fake (default); optional DynamoDB Local container
(never touching the user's `saas_*` containers; not used so far). As built: the webhook adapter is a local
route of the web app, `POST /api/integrations/local/webhooks/<publicId>` (refused in production), and
the processor runs with `npm run integrations:processor -- --once` or `--loop`, and one retention clean-up with
`--cleanup`, which cannot be combined with the others.

---

## 19. Deployment requirements (final deployment)

Nothing below is created in Stage 13. Order inside the final deployment: app image + migrations
0048–0057 → integration infrastructure → verification (tests 25–29) → (Stage 15) n8n.

The separate hosting change **Option B** (private load balancer) is written and tested locally but **not
deployed**. It is not part of Stage 13.

| Resource                                                                            | Notes                                                                                                                              | Cost check ❓                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API Gateway HTTP API + stage + access log group + route throttling                  | explicit routes (Section 4)                                                                                                        | per request                                                                                                                                                   |
| Lambda authorizer (outside VPC) + its log group                                     | Section 4.3; no identity sources, cache off (TTL 0)                                                                                | per request (not cached)                                                                                                                                      |
| 3 Lambdas (ingest, API, processor) in isolated subnets, reserved concurrency        | new security group: 5432 → `DbSg`, 443 → endpoints                                                                                 | likely within free tier at dev size                                                                                                                           |
| EventBridge rules `rate(1 minute)`, `rate(1 hour)` → processor, retries 0           |                                                                                                                                    | small                                                                                                                                                         |
| DynamoDB table (on-demand, TTL)                                                     |                                                                                                                                    | per request + storage                                                                                                                                         |
| **DynamoDB gateway endpoint**                                                       | isolated subnets                                                                                                                   | free (verify)                                                                                                                                                 |
| **KMS customer managed key** (rotation on)                                          |                                                                                                                                    | per key-month + requests                                                                                                                                      |
| **KMS interface VPC endpoint**                                                      | ingest Lambda decrypts from isolated subnets                                                                                       | **per hour per AZ – like the Secrets Manager endpoint**                                                                                                       |
| Secrets Manager endpoint security group: allow the new Lambda group                 | lesson from `af66054`                                                                                                              | —                                                                                                                                                             |
| **3 secrets** `credentialtrack/<stage>/db-integration-ingest`, `-processor`, `-api` | one per Lambda DB role (14.2.2); bootstrap creates roles and sets passwords; each Lambda reads only its own                        | **3 × US$0.40/month = US$1.20/month** (+US$0.80 vs one shared secret) + US$0.05 per 10,000 API calls (one call per cold start); list price, recheck at deploy |
| Cognito resource server + scopes (no resource binding)                              | `auth-stack.ts`                                                                                                                    | **per successful M2M token request, no free tier** (no per-client charge since 2025-11)                                                                       |
| Web task role additions                                                             | Section 15                                                                                                                         | —                                                                                                                                                             |
| Migrations 0048–0057                                                                | existing staged migrator                                                                                                           | —                                                                                                                                                             |
| `NEXT_PUBLIC`/server env additions                                                  | `INTEGRATIONS_KMS_KEY_ARN`, `COGNITO_USER_POOL_ID`, `INTEGRATIONS_API_BASE_URL`, `COGNITO_ISSUER` (authorizer; validated with Zod) | —                                                                                                                                                             |

---

## 20. Implementation steps

| Step     | Content                                                                                                                                                                                                                                                                                                                                                                                                                                               | Size |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| **13.1** | Verification (done – see report): M2M authorization = Lambda authorizer; revocation semantics; secret-rotation API/IAM; KMS context conditions; integration DB role. Open: certificate scope permission, AWS checks pending re-login                                                                                                                                                                                                                  | S    |
| **13.2** | ✅ done, pushed: migrations 0048–0053, integrations admin UI (create, credentials shown once, rotate, scopes, disable, archive, reassign), membership guard, durable Cognito clean-up and secret rotation; KMS and Cognito behind interfaces with fakes – see the [report](stage-13.2-implementation-report.md)                                                                                                                                       | L    |
| **13.3** | ✅ done, pushed (no migration, 0049 functions reused): webhook core (signature, timestamp, verifier/schema registries, ingest service), local adapter – see the [report](stage-13.3-implementation-report.md)                                                                                                                                                                                                                                         | L    |
| **13.4** | ✅ done, pushed (no migration): `EdgeStore` interface, in-memory fake, DynamoDB adapter (mocked SDK), duplicate fast path, rate limits, outage policy – see the [report](stage-13.4-implementation-report.md)                                                                                                                                                                                                                                         | M    |
| **13.5** | ✅ done, pushed (migration 0054): real-clock lease check, single atomic `processor_process_event`, T1–T3 worker, error classifier, jitter, `ping` + `enrollment.requested`, local worker command – see the [report](stage-13.5-implementation-report.md)                                                                                                                                                                                              | L    |
| **13.6** | ✅ **done, not deployed.** Gate 0 (payload fix), Gate 1 (0055 replay safety), Gate 1.5 (0056 archive recovery), Gate 2 (read-only event service, 0057), Gate 3 (read-only list and detail pages), Gate 4 (replay, no migration – see the [Gate 4 document](stage-13.6-gate-4-proposal.md)); Gate 5 (clean-up command, final checks). Pushed – see the [report](stage-13.6-implementation-report.md) and the [plan](stage-13.6-implementation-plan.md) | M    |
| **13.7** | ✅ complete and approved 2026-12-17, not deployed; no new migration – see the [plan](stage-13.7-implementation-plan.md): Lambda authorizer (JWT + route scope map) + external API: claim checks, scopes ∩ PostgreSQL, acting-member checks, endpoints, migration 0050 idempotency                                                                                                                                                                     | L    |
| **13.8** | ✅ written, checked offline and pushed, not deployed ([report](stage-13.8-implementation-report.md)): CDK: API Gateway + Lambda authorizer, Lambdas, DynamoDB, KMS key + endpoint, endpoints/SG rules, Cognito resource server, IAM; infra tests; offline synth; cost table. **No deploy.**                                                                                                                                                           | L    |
| **13.9** | ✅ local part done, committed locally (`9896c78`), not pushed yet; ☁️ verification on AWS and deployment pending: final checks, browser checks, integrator guide, runbook – see the [report](stage-13.9-implementation-report.md)                                                                                                                                                                                                                     | M    |

**Status on 2026-12-17**

| Item               | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commits            | 16 commits from `80437b6` to `ee34c9c`, pushed on 2026-12-17; all GitHub checks passed. 13.9: `9896c78`, committed locally, not pushed yet                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Latest full suite  | 179 files, 3,478 tests passed, 0 failed, one worker (2026-12-17, with the uncommitted Stage 15). Details and earlier runs: [13.9 report](stage-13.9-implementation-report.md), [13.6 report](stage-13.6-implementation-report.md)                                                                                                                                                                                                                                                                                                                                                         |
| Browser checks     | Event list and detail (Gate 3): passed for Owner and Admin; access refused for other roles and other organizations; loading, empty and error states, layout and keyboard checked. Replay (Gate 4): 74 checks passed, and a replayed event was finished by the processor with exactly one enrollment. Integration pages (13.9): 85 checks passed, after a fault in both secret rotations was corrected. The checks used **locally created sessions**. The redirect to Cognito and the database lookup were checked, but **real password sign-in was not tested**                           |
| AWS                | Nothing created for Stage 13. KMS, Cognito and DynamoDB were tested with fakes and mocked clients only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Decision D6        | Decided: browser checks use an isolated local copy of the development database with 58 migrations. The development database stays at 48, so the integration pages cannot be used there yet. Migrating it needs a separate approval                                                                                                                                                                                                                                                                                                                                                        |
| Outstanding items  | Not Gate 3 failures: development server instability; "Try again" on 17 older error pages; data loaded twice per request on the event pages and three older pages; real password sign-in not verified. Limitations of the replay: rate limit per server process; a gap of milliseconds between the last access check and the commit (accepted); the API replay was not "naturally idempotent"; solved in 13.7 with a required `Idempotency-Key` ([report](stage-13.6-implementation-report.md), Section 7). Details: [13.6 plan](stage-13.6-implementation-plan.md), Sections 13.7 to 13.9 |
| Not scheduled      | The event processor and the retention clean-up: their schedules are written (13.8) but not deployed. Until then a replayed event stays waiting, and old data stays stored, unless the local command is started by hand. That command needs a login for the processor role, which has none today                                                                                                                                                                                                                                                                                           |
| Hosting (Option B) | Private load balancer change: written locally, not deployed. Not part of Stage 13                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

### 20.1 Packages (D7)

Already present: `@aws-sdk/client-s3`, `@aws-sdk/client-secrets-manager`,
`@aws-sdk/s3-presigned-post`, `jose`, `zod`.

| Package                                     | Needed?               | Why                                                                                                           |
| ------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------- |
| `@aws-sdk/client-dynamodb`                  | **yes**               | edge store                                                                                                    |
| `@aws-sdk/lib-dynamodb`                     | **no** (R1 approved)  | two item types; the low-level client with explicit attribute types is enough and avoids marshalling surprises |
| `@aws-sdk/client-cognito-identity-provider` | **yes**               | app client and client-secret management                                                                       |
| `@aws-sdk/client-kms`                       | **yes** (R1 approved) | D4 (GenerateDataKey, Decrypt)                                                                                 |
| `@aws-sdk/client-lambda`                    | **no** (R1 approved)  | no async invoke (Section 10.6)                                                                                |

Same major version as the existing `@aws-sdk/*` packages. Installed: Cognito and KMS in 13.2, DynamoDB in
13.4 (`package.json`).

---

## 21. Remaining decisions, risks and trade-offs

### 21.1 Decisions R1–R8

| #   | Question                                                                                                                                           | Status                                                                                                                                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | `@aws-sdk/client-kms` yes; `lib-dynamodb` and `client-lambda` dropped                                                                              | **approved**                                                                                                                                                     |
| R2  | No async invoke: processing delay up to ~1 minute                                                                                                  | **approved**                                                                                                                                                     |
| R3  | DynamoDB outage: reads available, protected writes 503                                                                                             | **approved**                                                                                                                                                     |
| R4  | M2M access token lifetime 15 minutes (Cognito allows 5 min – 1 day)                                                                                | **approved**                                                                                                                                                     |
| R5  | Default rate limits (webhooks 120/min, reads 300/min, writes 60/min), configurable                                                                 | **provisionally approved**; atomic counting confirmed by DynamoDB docs, concurrency tested in 13.4 with the fake and a mocked SDK client, not with real DynamoDB |
| R6  | Rotation grace periods 7 days (client secret, signing secret)                                                                                      | **approved**                                                                                                                                                     |
| R7  | Integration DB roles: **three** login roles (ingest / processor / api), separate credentials, no membership, no table grants, disjoint allow-lists | **approved direction** – implemented in 0048–0050; the matrix in 14.2.3 is checked by `tests/db/integration-roles.test.ts`                                       |
| R8  | M2M authorization via API Gateway **Lambda authorizer** (resource binding rejected)                                                                | **approved as the plan**                                                                                                                                         |

### 21.2 Risks and trade-offs

1. **KMS interface endpoint cost:** decrypting from isolated subnets needs another hourly-billed
   endpoint (like Secrets Manager's). Alternative later: share one endpoint strategy or move the
   ingest Lambda's decrypt step – not worth the complexity now.
2. **Two stores at the edge:** DynamoDB adds operational surface; correctness is kept in
   PostgreSQL, and failing closed for writes makes a DynamoDB outage visible as 503s.
3. **Cognito M2M:** billed per token request (no free tier) and new web-role permissions. Per-secret
   revocation is not immediate (≤ 15 min, Section 5.3.1); immediate cut-off is available through
   client revoke or integration disable.
4. **Acting member model:** simple and reuses RLS; the guard adds a new restriction to existing
   member-management flows (users must reassign first).
5. **Lambda ↔ RDS connections:** small reserved concurrency; no RDS Proxy.
6. **Processing latency:** up to ~1 minute (EventBridge granularity).
7. **Webhook intake depends on PostgreSQL and DynamoDB availability** (503 + sender retry).
8. **Scope:** 10 migrations so far (3 were planned), 3 Lambdas, admin UI, CDK – the largest stage so far; delivered in 9
   approval-gated steps.
9. **Retention:** proposal only; regulatory confirmation required before production.
10. **Lambda authorizer is our code on the security path:** it must be small, fully tested
    (test 13), deny on any error, and its route-scope map is checked against the routes by an infra
    test. Benefit: no API Gateway change per integration, and checks we fully control.
