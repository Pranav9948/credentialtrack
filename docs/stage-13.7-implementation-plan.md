# Stage 13.7 – External API and idempotent replay: implementation plan

|                   |                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Date              | 2026-12-17                                                                                                                                 |
| Basis             | [Stage 13 design](stage-13-integrations-design.md), Sections 4, 5.4, 9.3, 11.3, 16 and 18; the functions of migrations 0050, 0054 and 0055 |
| Database change   | **None needed.** No new migration, role or grant (Section 3)                                                                               |
| Not in this stage | AWS resources, Lambda wiring, deployment (13.8); integrator guide (13.9)                                                                   |

## 1. Exact scope

1. **Authorizer logic:** checks the Cognito access token and the route's scope. No database access.
2. **External API service:** nine routes, access checks on every request, rate limits, safe errors and logs.
3. **Idempotent writes:** `Idempotency-Key` for replay and enrollment.
4. **Two Lambda entry files** with injected dependencies. They are source code only; nothing is wired or deployed.
5. **Tests:** unit tests, and tests on real PostgreSQL as the real API role.

There is no local HTTP route for this API. The API database role has no login on a developer machine, and the local Cognito
fake issues no tokens. The tests run the real service and the real authorizer instead.

## 2. Files

| File                                                                                                                 | Purpose                                                 |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `src/server/integrations/api/routes.ts`                                                                              | Route table: route key → scope, read or write           |
| `src/server/integrations/api/errors.ts`                                                                              | Error codes, messages, mapping of database errors       |
| `src/server/integrations/api/access.ts`                                                                              | Decides access from the PostgreSQL snapshot             |
| `src/server/integrations/api/authorizer.ts`                                                                          | Token checks with `jose` (already installed)            |
| `src/server/integrations/api/store.ts`                                                                               | PostgreSQL calls as the API role; the write transaction |
| `src/server/integrations/api/service.ts`                                                                             | Validation, order of checks, responses                  |
| `src/lambda/integration-authorizer.ts`, `src/lambda/integration-api.ts`                                              | Lambda entry files (wired in 13.8)                      |
| `tests/integrations/api-*.test.ts`, `tests/lambda/integration-*.test.ts`, `tests/db/integration-api-service.test.ts` | Tests                                                   |
| `docs/stage-13-integrations-design.md`                                                                               | Corrections to 10.3, 16.2 and 16.3; step status         |

## 3. Database changes and migrations

**None are needed.** How each open question is solved with the existing functions:

| #   | Question                                  | Solution                                                                                                                                                                                                                                         |
| --- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Client loses the first response           | Key, replay and stored answer are saved in **one transaction**. The same key returns the stored answer, or runs the request if nothing was saved                                                                                                 |
| 2   | Same key must not replay again            | The key's primary key lets one request through. A simultaneous request waits for it, then gets its stored answer                                                                                                                                 |
| 3   | Same key, different request               | The key stores method, path and a hash of the request. Any difference: **422** `idempotency_key_reused`                                                                                                                                          |
| 4   | New key, event already waiting or running | The replay function locks the event and refuses: **409** `event_not_replayable`. The key is not stored                                                                                                                                           |
| 5   | Check access before a stored answer       | `api_idempotency_begin` locks the integration but does not check the route's scope. So the access snapshot is read **again in the same transaction**, and the route's scope and role are checked, before any stored answer is returned           |
| 6   | Re-check after the event lock             | The snapshot is read once more after the replay function returns, while the event is still locked. A suspended organization or any other refusal rolls everything back                                                                           |
| 7   | HTTP responses                            | Section 5                                                                                                                                                                                                                                        |
| 8   | 24-hour retention                         | **Keep 24 hours.** It covers normal retries. After that a key counts as new: a replay still runs only if the event has failed again. For enrollment, a withdrawn learner could be enrolled again, so clients must not reuse a key after 24 hours |
| 9   | `updatedSince` against issue date         | The API parameter is named **`issuedSince`**, which is what the SQL does. Certificates have no "last updated" column, so `updatedSince` would silently miss revocations. Clients find those with `status=revoked`                                |

**One more case.** An event is replayed, processed, and fails again. A client with old information and a new key could then
replay it a second time. The optional body field `expectedReplayCount` prevents this: the request is refused with **409**
`event_changed` if another replay happened first. It needs the `events.read` scope, because that is how a client learns the number.

**Optional later (needs approval, not proposed now):** a true `updatedSince` filter would need a migration 0058 that replaces
`app.api_list_certificates` and filters on the later of `issued_at` and `revoked_at`.

## 4. Security and concurrency

- **Order:** authorizer → route → token expiry → snapshot and token scope from PostgreSQL → rate limit → validation → database function, which checks again.
- **Identity** comes only from the authorizer's result and the snapshot. Never from headers, path, query or body.
- **Token:** RS256 only, our issuer, at most 15 minutes old, `token_use=access`, `client_id` equal to `sub`, no user name. The
  expiry is exact; only the issue time may differ by 60 seconds.
- **Expiry is checked twice:** by the authorizer, and by the API on every request. The authorizer passes `expiresAt` on. A
  result that was kept somewhere can therefore never outlive its token.
- **No cache at the gateway:** AWS lets an authorizer answer 401 itself only without identity sources, and a cache needs one. So
  nothing is reused for another route, caller or time. The price is one authorizer call for each request.
- **Other organizations' ids** give the same 404 as unknown ids.
- **Locks:** integration (shared), then event. This is the order the web replay uses. Waiting is limited to 5 seconds; then 503.
- **Time limits:** first access check 3 seconds, other statements 10 seconds, no answer from the network 12 seconds. All give 503.
- **Broken connection:** the request gets 503. The connection is closed and not used again, and PostgreSQL rolls the open
  transaction back. Nothing is saved, so the same key works afterwards.
- **Remaining gap:** milliseconds between the last check and the commit, as accepted for the web replay. The processor checks again before it changes anything.
- **Unclear commit:** 503. The client repeats the request with the **same key**, which is safe in both cases.
- **Logs:** ids, codes and a short hash of the key. An unexpected error adds its kind (`errorCategory`), class (`errorType`) and
  code (`errorCode`, `dbCode`). Never tokens, bodies, keys, secrets, personal data or the text of an error.
- **Replay can enroll:** replaying an `enrollment.requested` event can create an enrollment. The processor still requires that the
  integration has `enrollments.write`.
- **Refused requests are not counted** by our rate limit, because it needs a known integration. Throttling at the gateway (13.8)
  must cover them.

## 5. API contract

Success: `{ "data": …, "meta"?: { "nextCursor": … } }`. Error: `{ "error": { "code", "message", "requestId", "fields"? } }`.
Every answer has `x-request-id`.

| Route                                  | Success                                                              | Notes                                                                  |
| -------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `GET /v1/me`                           | 200                                                                  | Scopes that both the token and the integration have                    |
| `GET /v1/events`                       | 200 list                                                             | `status`, `type`, `cursor`, `limit`                                    |
| `GET /v1/events/{eventId}`             | 200                                                                  | With attempts; never the payload                                       |
| `POST /v1/events/{eventId}/replay`     | **202** `{eventId, status:"pending"}`                                | `Idempotency-Key` **required**; body optional: `{expectedReplayCount}` |
| `GET /v1/members`                      | 200 list                                                             | `role`, `cursor`, `limit`; ids only, no names or emails                |
| `GET /v1/enrollments`                  | 200 list                                                             | `cohortId`, `cursor`, `limit`                                          |
| `POST /v1/enrollments`                 | **201** created, **200** already enrolled: `{enrollmentId, outcome}` | `Idempotency-Key` **required**; body `{cohortId, learnerId}`           |
| `GET /v1/certificates`                 | 200 list                                                             | `status`, `issuedSince`, `cursor`, `limit`                             |
| `GET /v1/certificates/{certificateId}` | 200                                                                  |                                                                        |

A repeated request gets the **same status and content** as the first (the order of the JSON fields can differ), plus the header `Idempotency-Replayed: true`. Only successes
are stored. A refused request saved nothing, so the same key may be used again.

| Status   | Codes                                                                                                                                  |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 400      | `invalid_request` (query, cursor, missing or invalid key, body is not JSON)                                                            |
| 401      | `invalid_token` (expired token, unknown or revoked client)                                                                             |
| 403      | `insufficient_scope`, `integration_disabled`, `organization_suspended`, `integration_needs_reassignment`, `event_type_not_allowed`     |
| 404      | `not_found`, `cohort_not_found`, `learner_not_found`                                                                                   |
| 409      | `event_not_replayable`, `event_changed`, `event_payload_purged`, `event_replay_limit`, `enrollment_not_allowed`, `request_in_progress` |
| 413, 415 | `payload_too_large`, `unsupported_media_type`                                                                                          |
| 422      | `invalid_body`, `idempotency_key_reused`                                                                                               |
| 429, 503 | `rate_limited`, `temporarily_unavailable` (both with `Retry-After`)                                                                    |
| 500      | `internal_error`                                                                                                                       |

### Authentication and authorization

| Case                                                                                    | Status  | Who answers                                     |
| --------------------------------------------------------------------------------------- | ------- | ----------------------------------------------- |
| Token missing, malformed, invalid, expired, not a machine token                         | **401** | API Gateway, in its own short format            |
| Token good, but without the scope of this route                                         | **403** | API Gateway, in its own short format            |
| Token expired since the authorizer checked it; client unknown or revoked                | **401** | API, `invalid_token`                            |
| Scope removed in CredentialTrack, integration or organization not active, acting member | **403** | API, with the code above                        |
| Id of another organization                                                              | **404** | API, `not_found`, the same as an unknown id     |
| The token could not be checked (keys not available)                                     | **5xx** | API Gateway. Neither 401 nor 403: token unknown |

The exact answers of API Gateway must be checked on real AWS (design test 25).

### Decision: no authorizer cache (approved 2026-12-17)

|              |                                                                                                                                                                                                           |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Decision** | No identity sources, cache time 0. The 300 seconds of the design were a proposal                                                                                                                          |
| **Why**      | AWS allows an authorizer to answer 401 itself only without identity sources, and a cache needs one. Without a cache, no result can outlive its token or be used for another route or caller               |
| **Cost**     | One more short Lambda call for every request, also for requests without a token. Lambda list price: about US$0.20 per million calls plus a small amount for the running time. To be checked again in 13.8 |
| **Speed**    | Every request waits for the authorizer, usually some milliseconds, longer after a cold start. To be measured on AWS                                                                                       |
| **Limit**    | Throttling at the gateway (13.8) must also cover requests without a valid token                                                                                                                           |

### Idempotency and replay count

- The key belongs to one integration and stands for method, real path and content. It lives 24 hours from the first request.
- Same key and request: the stored answer. Different request: 422. Simultaneous requests: one runs, the others wait for its answer.
- After 24 hours the key counts as new and the request **runs again**. A replay then needs an event that failed again.
- `expectedReplayCount` also protects that case: if the event was replayed since, the answer is 409 `event_changed` and nothing
  changes.

### Times and certificate status

- Every time is UTC with milliseconds: `2026-12-17T09:30:00.000Z`. Microseconds from PostgreSQL are cut off.
- A certificate is `valid` or `revoked`. An **expired** certificate stays `valid`; the client looks at `expiresAt`. The time of the
  revocation is not returned.

**Changed from the design:** replay is not "naturally idempotent" and requires a key; `updatedSince` becomes `issuedSince`; enrollment
returns `outcome` instead of `status`, because an existing enrollment may already be completed and the SQL does not return its status; the member list says `memberId` instead of `learnerId`, because it
holds all roles (the id of a learner is the `learnerId` for an enrollment). After the review: no gateway cache, and 401 instead of
403 for a bad token.

## 6. Tests and acceptance criteria

| #   | Criterion                                                                                                                                 | Where    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| A1  | Design test 13: every bad token is refused; a scope for one route never opens another                                                     | unit     |
| A2  | 13b, 13c: revoked client, disabled integration or removed scope is refused on the next request, also with a still valid authorizer result | unit, DB |
| A3  | 16: without the edge store, writes get 503 and reads work                                                                                 | unit     |
| A4  | 20: same key → same answer, one replay, one audit entry; different request → 422; simultaneous requests → one effect                      | DB       |
| A5  | New key on a waiting or running event → 409, nothing changed, key not stored                                                              | DB       |
| A6  | No stored answer after the scope was removed                                                                                              | DB       |
| A7  | Organization suspended while the request waits for the event → 403, everything rolled back                                                | DB       |
| A8  | 12: another organization's ids → 404; lists hold only the caller's rows                                                                   | DB       |
| A9  | 23: no token, key, body or email in the logs                                                                                              | unit, DB |
| A10 | Type check, lint, format, migration check, full suite with one worker                                                                     | gate     |

## 7. Dependencies and risks

| Item                                         | Effect                                                              |
| -------------------------------------------- | ------------------------------------------------------------------- |
| Real Cognito token and API Gateway behaviour | Only testable after deployment (design tests 25 to 28)              |
| API role has no login                        | Tests switch role for their session only. The login comes with 13.8 |
| A full last page returns a cursor            | The next page can be empty. Documented for clients                  |
| Rate limits use the in-memory store in tests | DynamoDB comes with 13.8                                            |

## 8. Status on 2026-12-17

✅ **Complete. Approved on 2026-12-17. Not deployed.** All local acceptance criteria pass.

An independent review found five problems. All are fixed, and each has a permanent test:

| #      | Problem                                                                   | Solution                                                                                       |
| ------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **M1** | A database connection that broke during a request ended the whole process | The store listens for it, answers 503 and closes the connection. The same key works afterwards |
| **M2** | A bad or expired token got 403 instead of 401                             | 401 for the token, 403 for the scope (Section 5)                                               |
| **L1** | A kept authorizer result could outlive its token                          | No gateway cache, and the API checks the expiry itself on every request                        |
| **L2** | The first access check had no time limit                                  | 3 seconds, then 503                                                                            |
| **L3** | Logs did not say what kind of unexpected error happened                   | Safe kind, class and code; never the text                                                      |
| –      | Two time formats in one answer                                            | One format everywhere                                                                          |

| Check             | Result                                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1 to A9          | Pass: 159 tests for 13.7 (123 before the review), 28 of them on real PostgreSQL as the API role                                                                  |
| A10, full suite   | One run with one worker: 174 files, 3,390 tests passed, none failed or skipped                                                                                   |
| A10, other checks | Type check, formatting and migration check pass. Lint: 0 errors, 2 older warnings                                                                                |
| Deliberate breaks | The code was broken in 35 ways, in memory only. The tests noticed all 35                                                                                         |
| Original crash    | Repeated with the bundled Lambda: the connection was closed during a request, the answer was 503 and the process kept running                                    |
| **AWS only**      | Still to be checked after the first deployment (design tests 25 to 28), see the next row                                                                         |
| Not tested        | Real Cognito tokens, API Gateway (the real 401 and 403 answers) and DynamoDB: they need AWS. No new production build of the web app: it does not use these files |
| Not changed       | Migrations, roles, packages, AWS, hosting files, development database                                                                                            |
