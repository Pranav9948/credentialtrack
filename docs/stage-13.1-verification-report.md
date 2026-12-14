# Stage 13.1 – Verification Report (Integrations)

| Item     | Value                                                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Date     | 2026-12-14                                                                                                                              |
| Scope    | Verification only – no code, migrations, packages, AWS resources, deployments or commits                                                |
| Design   | [`stage-13-integrations-design.md`](stage-13-integrations-design.md) (revision 3)                                                       |
| Evidence | **A** = official AWS documentation · **B** = tested (local / existing environment) · **C** = assumption needing a later deployment test |

## 1. Results by topic

### 1.1 Cognito client credentials (M2M)

| #   | Finding                                                                                                                                                                                                                                                  | Evidence                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| 1   | **Resource binding is not available for client credentials.** Resource indicators were announced for the authorization code and implicit grants. The token endpoint lists no `resource` parameter for `client_credentials`. **Removed from the design.** | A                        |
| 2   | M2M access tokens contain `sub` = `client_id` (the app client id), `token_use = access`, `iss`, `exp`, `iat`, `jti`, `scope`; **no `username`, no `cognito:groups`, no `aud`** (`aud` appears only with resource binding).                               | A                        |
| 3   | Client-credentials grants return **access tokens only – no refresh token.**                                                                                                                                                                              | A                        |
| 4   | The revocation endpoint (`RevokeToken`) accepts **refresh tokens only**, so M2M access tokens cannot be revoked at Cognito; they stay valid until `exp`.                                                                                                 | A                        |
| 5   | Tokens identify the app client, not the secret used. **Revoking one client secret cannot invalidate tokens already obtained with it** (≤ 15 min window with R4).                                                                                         | A (inference from 2 + 4) |
| 6   | Access-token validity is configurable per app client from **5 minutes to 1 day** → 15 minutes (R4) is valid.                                                                                                                                             | A                        |
| 7   | A client-credentials app client must have a secret and **cannot also** allow authorization-code or implicit grants → separate clients per integration, the web client is unaffected.                                                                     | A                        |
| 8   | Pre token generation trigger V3_0 can customize M2M access tokens, but **`aud`, `client_id`, `iss`, `exp`, `iat`, `jti` cannot be changed** → not usable to create a fixed audience.                                                                     | A                        |
| 9   | M2M client credentials is a feature of **Lite, Essentials and Plus** (our pool: Essentials). Pricing: **no per-app-client charge since 2025-11**; billed per successful token request; **no free tier** for M2M.                                         | A                        |
| 10  | A real token from a real M2M client on our pool (claims, 15-min `exp`, no refresh token).                                                                                                                                                                | **C** – test 25          |

### 1.2 Client-secret rotation

| #   | Finding                                                                                                                                                                            | Evidence        |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 11  | APIs `AddUserPoolClientSecret`, `DeleteUserPoolClientSecret`, `ListUserPoolClientSecrets`; IAM actions `cognito-idp:` + same names (Write, Write, List), resource type `userpool`. | A               |
| 12  | Up to **2 secrets** per client; the **last secret cannot be deleted**; a 3rd → `LimitExceededException`; `List…` returns ids and dates, **never values**.                          | A               |
| 13  | Add/Delete fail with `InvalidInputException` for clients whose secret is **managed by Secrets Manager** → our clients use a Cognito-generated secret.                              | A               |
| 14  | The installed AWS CLI (2.36.18) includes all three commands (local help only, no AWS call).                                                                                        | B (local)       |
| 15  | Whether the rotation APIs require a specific feature plan – **not stated** in the pages found.                                                                                     | **C** – test 29 |

### 1.3 API Gateway authorizer

| #   | Finding                                                                                                                                                                                                          | Evidence             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 16  | HTTP API **JWT authorizer** checks `aud` (or `client_id` if no `aud`) against a **fixed** audience list → each new integration would need an API change. Rejected.                                               | A                    |
| 17  | Route **authorization scopes** are used with **JWT** authorizers; with a Lambda authorizer (`CUSTOM`) the authorizer must check scopes itself.                                                                   | A                    |
| 18  | HTTP API **Lambda authorizers**: payload 1.0/2.0, **simple responses** (`isAuthorized` + context), identity sources from headers/query/context; a missing identity source → **401 without invoking** the Lambda. | A                    |
| 19  | Result caching up to 3600 s, keyed by the identity sources; by default a cached result applies to **all routes** of the API. Adding **`$context.routeKey`** as an identity source makes the cache per route.     | A                    |
| 20  | Conclusion: **Lambda REQUEST authorizer** (outside the VPC, identity sources `Authorization` + `$context.routeKey`, TTL 300 s) is feasible with no API change per integration.                                   | A (design)           |
| 21  | Real behaviour: 401 without invocation, per-route cache isolation, throttling, 404 for unlisted routes.                                                                                                          | **C** – tests 25, 28 |

### 1.4 KMS envelope encryption

| #   | Finding                                                                                                                                           | Evidence                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 22  | `kms:EncryptionContext:<key>` conditions work for `GenerateDataKey` and `Decrypt`; a request **without** that context pair does not match (deny). | A                                                                                        |
| 23  | `ForAllValues:StringEquals kms:EncryptionContextKeys` restricts the **set** of allowed context keys (blocks extra keys) → used for both roles.    | A                                                                                        |
| 24  | Context values must use characters allowed in policies – our values are fixed words and UUIDs, which qualify.                                     | A                                                                                        |
| 25  | Decrypt fails unless the **exact same** encryption context is supplied.                                                                           | A                                                                                        |
| 26  | Real IAM evaluation (web role denied `Decrypt`; mismatched context denied).                                                                       | **C** – test 26 (an `iam simulate-custom-policy` dry run was planned but blocked, see 2) |

### 1.5 DynamoDB rate counting (R5)

| #   | Finding                                                                                                                                                                                  | Evidence                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 27  | `UpdateItem` is atomic per item and always works on the latest version; `ADD` on a Number is an atomic counter; a `ConditionExpression` with the update is evaluated atomically with it. | A                                                           |
| 28  | Empirical: 50+ parallel increments against one key never exceed the limit.                                                                                                               | **C** – 13.4 (DynamoDB Local or mocked) and deployment test |

### 1.6 Database role and RLS (R7) – tested

Local PostgreSQL **17.12**, script run as the local admin inside **one transaction that was rolled
back** (verified: test roles absent afterwards). Output contained only counts and booleans.

| Test | Result | Detail                                                                                                                           |
| ---- | ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| T1   | PASS   | non-superuser `CREATEROLE` (RDS-master simulation) **cannot** create a `BYPASSRLS` role (`42501`)                                |
| T2   | PASS   | it **can** create `credentialtrack_integration` and grant it `credentialtrack_app` (with ADMIN OPTION on app)                    |
| T3   | PASS   | new role: `rolbypassrls=false`, `rolsuper=false`, `rolinherit=true`                                                              |
| T4   | PASS   | with acting-member context the role saw **exactly** its org's cohorts (2/2) → policies `TO credentialtrack_app` apply to members |
| T5   | PASS   | no context → 0 rows                                                                                                              |
| T6   | PASS   | foreign organization id → 0 rows                                                                                                 |
| T7   | PASS   | integration role can execute an integration-only function                                                                        |
| T8   | PASS   | `credentialtrack_app` is **denied** that function (`42501`)                                                                      |
| T9   | PASS   | membership is one-way (app role is not a member of the integration role)                                                         |
| T10  | INFO   | the integration role inherits 100 non-public functions and 14 writable tables from the app role                                  |

Limits of this test: the local data has cohorts in only **one** organization, so T6 used a
non-existent organization id; a two-tenant fixture test is part of tests 12/22 in 13.2–13.3. RDS
specifics (ADMIN OPTION of the bootstrap user) are **C**.

**Outcome:** the membership approach was **rejected** by the owner because of T10. Replaced by
the least-privilege design in 1.7.

### 1.7 Least-privilege integration role (R7 revised) – tested

Same method: local PostgreSQL 17.12, one transaction, rolled back, only counts/booleans/SQLSTATEs
printed. Spike: role `credentialtrack_integration` **without** membership and **without** table
grants, a stand-in integrations table, and one trusted function
`app.ct_spike_integration_enroll` (SECURITY DEFINER, owner `credentialtrack_rls`,
`search_path = pg_catalog`, PUBLIC revoked, EXECUTE only to the integration role) plus the one extra
owner grant `INSERT ON enrollments`.

| Test  | Result         | Detail                                                                                                                                                       |
| ----- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| I1    | PASS           | 0 privileges on tables/views in `public` and `app`                                                                                                           |
| I2    | PASS           | not a member of `credentialtrack_app`                                                                                                                        |
| I3    | INFO           | executable `app` functions: **1** (the granted one); **0** `app` functions executable via `PUBLIC`                                                           |
| I4    | INFO           | `SECURITY DEFINER` functions executable via `PUBLIC`: **none**                                                                                               |
| P1    | PASS           | enrollment created through the trusted function – the existing `enrollments_guard` trigger (incl. `FOR SHARE` on the cohort), FK and audit insert all worked |
| N1–N5 | PASS (`42501`) | direct `SELECT` cohorts, `SELECT` users (names/emails), `INSERT` enrollments, `INSERT` audit_events, `SELECT` integrations table                             |
| N6    | PASS (`42501`) | a web-only `SECURITY DEFINER` function granted to `credentialtrack_app`                                                                                      |
| C1–C3 | PASS (`42501`) | foreign organization context, different acting user, missing integration context                                                                             |
| C4    | PASS (`42501`) | scope removed from the integration in PostgreSQL → refused immediately                                                                                       |
| C5    | PASS (`42501`) | integration disabled → refused                                                                                                                               |
| Clean | PASS           | role, table, function and the extra grant all gone after rollback                                                                                            |

Findings:

- `app.enrollments_guard` is **not** SECURITY DEFINER and locks the cohort with `FOR SHARE`, which
  in PostgreSQL also needs UPDATE privilege and the UPDATE policy. A table-grant design would have
  forced `UPDATE` on `cohorts` for the integration role; running the insert inside a function owned
  by `credentialtrack_rls` (which already has `UPDATE (status)` on cohorts) avoids that.
- `credentialtrack_rls` has all-rows helper policies, so **tenant isolation inside integration
  functions is enforced by the function code** (guard + `organization_id` filters) and must be
  proven by tests 22a–22e – the same model as the existing trusted functions.
- The full allow-list of 14.2.2 is a design; only the enrollment path and the guard checks were
  exercised in this spike.

## 2. Existing-environment (AWS) checks – not run

All planned read-only checks failed before reaching AWS: **the local AWS login session has
expired** (`aws login` is interactive). Nothing was sent to or changed in AWS. Pending, all
read-only and free:

| Check                                                                                                   | Purpose                                                          |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `ec2 describe-vpc-endpoint-services` for `com.amazonaws.ap-southeast-2.kms` and `.dynamodb`             | confirm KMS interface + DynamoDB gateway endpoints and their AZs |
| `cognito-idp describe-user-pool` (tier, domain) and `list-resource-servers`                             | Essentials tier, domain present, no existing resource server     |
| `apigatewayv2 get-apis`, `dynamodb list-tables`, `dynamodb describe-limits`, `kms list-aliases` (count) | confirm still empty and quotas                                   |
| `iam simulate-custom-policy` with KMS context keys                                                      | dry-run of the encryption-context conditions (creates nothing)   |

Regional availability of HTTP APIs, Lambda authorizers, KMS, DynamoDB and Cognito M2M in
`ap-southeast-2` is therefore **assumed (C)**: all are long-standing services in that region, but it
has not been confirmed by a call in this account.

## 3. Design changes made (revision 3)

1. Section 4.3 rewritten: **Lambda authorizer is the planned approach**; resource binding,
   pre-token `aud`, runtime JWT-audience updates and a shared client are listed as rejected with reasons.
2. Route table: non-webhook routes use `CUSTOM` (Lambda authorizer); scope enforced by the
   authorizer's `routeKey → scope` map, checked by an infra test.
3. Section 5.2: `resource` parameter removed; no refresh token; integrators must cache tokens (billing).
4. New Section 5.3.1: revocation semantics table – integration disable / client revoke / signing
   secret revoke **immediate**; one client secret revoke **not immediate (≤ 15 min)**.
5. Sections 5.4, 13 (#8), 14.2 (R7 result), 15 (authorizer role, verified IAM action names,
   `kms:EncryptionContextKeys` for the web role), 17, 18 (tests 13, 13b, 25), 19, 20, 20.1, 21
   updated accordingly.

### 3.1 Owner decisions after revision 3 (applied)

1. **Authorization (5.4):** the API Lambda checks on every request, uncached: API client status,
   integration status, organization status, **route scope ∈ the integration's current allowed
   scopes in PostgreSQL**, acting-member status and role permission. The trusted database function
   re-checks the same inside the business transaction. A scope removed in PostgreSQL is refused at
   the next request despite the 300 s authorizer cache (test 13c).
2. **R7:** separate least-privilege `credentialtrack_integration` role – no membership in
   `credentialtrack_app`, no table grants, EXECUTE only on an allow-list of trusted functions
   (design 14.2; evidence 1.7; tests 22a–22e). **Superseded by 3.2** (three roles).
3. Approved: Lambda authorizer with `jose`, 300 s cache keyed by token + `routeKey`, PostgreSQL
   queue/retry authority, EventBridge processing (~1 min), DynamoDB edge rate limits only, 15-min
   tokens, 7-day grace, default rate limits (subject to concurrency testing), the documented
   revocation behaviour, packages `@aws-sdk/client-kms`, `@aws-sdk/client-dynamodb`,
   `@aws-sdk/client-cognito-identity-provider` (not `client-lambda`, not `lib-dynamodb`).

### 3.2 Owner decisions after revision 3.1 (applied in revision 3.2)

1. **Three login roles** replace the single integration role: `credentialtrack_integration_ingest`,
   `_processor`, `_api`. No membership in `credentialtrack_app` or in each other, no table/view/
   sequence privileges, disjoint function allow-lists (design 14.2.3), common owner
   `credentialtrack_rls` (NOLOGIN) and internal guard not callable by any login role.
2. **Separate credentials:** three Secrets Manager secrets, each readable only by its own Lambda
   (design 14.2.2). Cost: 3 × US$0.40/month = **US$1.20/month** (+US$0.80 vs one secret) plus
   US$0.05 per 10,000 API calls – list price from the public pricing page, recheck at deployment.
3. **SECURITY DEFINER rules:** fixed `search_path = pg_catalog, pg_temp` (pg_temp last), schema-
   qualified references, non-login owner, no organization-id parameters, explicit organization
   filter from validated context (design 14.2.4). Existing functions: grep of the migrations shows
   all 176 existing `SECURITY DEFINER` declarations use `search_path = pg_catalog`; not changed.
4. **Tests:** 22a–22j – per-role inventory, 3 × 2 cross-role denial matrix, guard not callable,
   catalog hygiene, real two-organization test, guard refusals per role, rule reuse, web-role
   isolation, temp-table shadowing, credential separation (infra).

### 3.3 `certificates.read` mapping – resolved from code

| Evidence (inspected)                                                                                | Permission                                                        |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `getCertificateRegister()` – `src/server/training/certificate-register.ts` (organization-wide list) | `certificates:issue`                                              |
| `getCertificateDetail()` – same file (single certificate in the register)                           | `certificates:issue`                                              |
| Route `GET /api/v1/orgs/[slug]/certificates` – `org.permission`                                     | `certificates:issue`                                              |
| `listEnrollmentCertificates()` – `certificates.ts` (per enrollment only)                            | `enrollments:view`                                                |
| RLS `certificates_select` (0030)                                                                    | owner, admin, coordinator, **assessor** rows (+ own learner rows) |

**Decision:** `certificates.read` → `certificates:issue` (owner, admin, coordinator) because the
integration endpoints are organization-wide list/detail, i.e. the register. The broader RLS row
access for assessors serves the per-enrollment view and is not used. (Evidence B – code inspection.)

## 4. Sources

- Cognito resource indicators (auth code + implicit): https://aws.amazon.com/about-aws/whats-new/2025/10/amazon-cognito-resource-indicators-protection-oauth-2-0-resources/
- Token endpoint: https://docs.aws.amazon.com/cognito/latest/developerguide/token-endpoint.html
- OAuth 2.0 grants: https://docs.aws.amazon.com/cognito/latest/developerguide/federation-endpoints-oauth-grants.html
- Access token claims (M2M): https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-access-token.html
- Pre token generation: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html
- Token revocation: https://docs.aws.amazon.com/cognito/latest/developerguide/token-revocation.html
- Client secret lifecycle: https://aws.amazon.com/about-aws/whats-new/2026/02/amazon-cognito-client-secret-lifecycle
- App clients: https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-settings-client-apps.html
- Cognito IAM actions: https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazoncognitouserpools.html
- Feature plans: https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-sign-in-feature-plans.html
- M2M pricing change: https://aws.amazon.com/about-aws/whats-new/2025/11/amazon-cognito-removes-machine-machine-app-client-price-dimension/
- HTTP API Lambda authorizer: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-lambda-authorizer.html
- HTTP API JWT authorizer: https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html
- Routes API (authorization scopes): https://docs.aws.amazon.com/apigatewayv2/latest/api-reference/apis-apiid-routes.html
- KMS condition keys: https://docs.aws.amazon.com/kms/latest/developerguide/conditions-kms.html
- KMS encryption context: https://docs.aws.amazon.com/kms/latest/developerguide/encrypt_context.html
- Secrets Manager pricing: https://aws.amazon.com/secrets-manager/pricing/
- DynamoDB concurrent updates: https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/BestPractices_ImplementingVersionControl.html
