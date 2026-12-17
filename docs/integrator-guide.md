# CredentialTrack integrator guide

For developers who connect another system (for example an HR system) to CredentialTrack.

> **Draft, 2026-12-17.** The API is written and tested locally but not online yet. Values in `<angle brackets>` are given to you
> when it is.

You can connect in two ways. Use one or both.

| You want to                                                             | Use                           |
| ----------------------------------------------------------------------- | ----------------------------- |
| Read members, enrollments, certificates or events; enroll a learner now | The **API** (Sections 2 to 5) |
| Send us a message and let us process it                                 | A **webhook** (Section 6)     |

## 1. What you need

An Owner or Admin of the organization creates the integration under **Settings → Integrations** and gives you:

- for the API: a **client id** and a **client secret**,
- for webhooks: an **integration id** (`int_…`) and a **signing secret** (`whsec_…`).

Secrets are shown once. Keep them in a secret store, never in code or in a browser. An integration belongs to one organization; you never
send an organization id.

## 2. Get an access token

```http
POST https://<cognito-domain>/oauth2/token
Authorization: Basic base64(<client_id>:<client_secret>)
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&scope=credentialtrack-api/members.read credentialtrack-api/enrollments.write
```

Send the token with every API request: `Authorization: Bearer <access_token>`.

**A token works for up to 15 minutes. Keep it and use it again** until shortly before it expires. Do not ask for a new token for every
request. There is no refresh token; ask for a new one the same way. Once it has expired, every request gets **401**.

## 3. Endpoints

Base address: `https://<api-address>`

| Request                                | Scope               | Filters                                                         |
| -------------------------------------- | ------------------- | --------------------------------------------------------------- |
| `GET /v1/me`                           | any                 | Use it to test your connection                                  |
| `GET /v1/members`                      | `members.read`      | `role` (`owner`, `admin`, `coordinator`, `assessor`, `learner`) |
| `GET /v1/enrollments`                  | `enrollments.read`  | `cohortId`                                                      |
| `POST /v1/enrollments`                 | `enrollments.write` |                                                                 |
| `GET /v1/certificates`                 | `certificates.read` | `status` (`valid`, `revoked`), `issuedSince`                    |
| `GET /v1/certificates/{certificateId}` | `certificates.read` |                                                                 |
| `GET /v1/events`                       | `events.read`       | `status`, `type`                                                |
| `GET /v1/events/{eventId}`             | `events.read`       |                                                                 |
| `POST /v1/events/{eventId}/replay`     | `events.replay`     |                                                                 |

- Answers contain **ids, never names or emails**. The `memberId` of a learner is the `learnerId` in other requests.
- **Times** are always UTC with milliseconds, e.g. `2026-12-17T09:30:00.000Z`.
- **Certificates** are `valid` or `revoked`. An expired certificate still has the status `valid`, so compare `expiresAt` with the current
  time. `expiresAt` is `null` if the certificate does not expire.
- There is no endpoint that lists cohorts. Ask the organization for the cohort ids.
- `issuedSince` is a time with a time zone, e.g. `2026-12-01T00:00:00Z`. It looks at the **issue date** only. To find certificates that were
  revoked later, ask for `status=revoked`.

**Pages.** Lists return up to 50 items (`limit`, 1 to 100). Repeat the request with `cursor=<nextCursor>` until `nextCursor` is `null`. The
last page can be empty.

```json
{
  "data": [{ "memberId": "a83e…", "role": "learner", "status": "active" }],
  "meta": { "nextCursor": null }
}
```

## 4. Changing data safely

Both `POST` requests need an `Idempotency-Key` header: 1 to 100 letters, digits or `. _ : -`.

```http
POST /v1/enrollments
Authorization: Bearer <access_token>
Idempotency-Key: hr-req-20491
Content-Type: application/json

{ "cohortId": "6f1c2b7e-3a4d-4c1e-9b2a-1d5e8f7a9c30", "learnerId": "a83e5f10-7b2c-4d9e-8f61-2c4b9a7d3e15" }
```

**201** means enrolled now, **200** means the learner was already enrolled:

```json
{ "data": { "enrollmentId": "0b9d7c52-1e3f-4a6b-8c2d-5e7f9a1b3c4d", "outcome": "created" } }
```

1. Create **one key for each change** and save it before you send the request.
2. No answer, or a **503**? Send the **same request with the same key**. You get the first answer again, with the header
   `Idempotency-Replayed: true`. The change is made once. The order of the JSON fields can differ.
3. Never use a key for a different request. You get **422** `idempotency_key_reused`.
4. Keys are remembered for **24 hours**, counted from the first request. After that the same key **runs the request again**, so check the
   current data first.
5. A refused request (4xx) changed nothing and is not remembered. Correct the problem; you may use the same key again.

**Replaying a failed event** answers **202**: the event waits for processing. Follow it with `GET /v1/events/{eventId}`. Only events with
the status `failed` or `dead_lettered` can be replayed. Recommended: read the event first and send its number back as
`{ "expectedReplayCount": 0 }`. If the event was replayed in the meantime, you get **409** `event_changed` and nothing happens. This needs
the `events.read` scope too. Replaying an `enrollment.requested` event can enroll the learner.

## 5. Errors

```json
{ "error": { "code": "invalid_body", "message": "…", "requestId": "…", "fields": ["learnerId"] } }
```

`fields` comes only with 400 and with 422 `invalid_body`. `_` stands for a field that we do not know.

Use `code` in your program, not `message`. Give us the `requestId` (also in the `x-request-id` header) when you need help.

| Status   | Meaning                                                                                                               | What to do                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 400      | The request is wrong: a filter, the `Idempotency-Key` header, or JSON that cannot be read. `fields` names the problem | Correct it. Do not repeat it unchanged                    |
| 413, 415 | The body is larger than 64 KB, or the `Content-Type` is not `application/json`                                        | Correct it. Do not repeat it unchanged                    |
| 422      | `invalid_body`: a field is missing, unknown or wrong; `fields` names it. `idempotency_key_reused`: see Section 4      | Correct it. Do not repeat it unchanged                    |
| 401      | The token is missing, not valid or expired, or this client was revoked                                                | Get a new token once; then ask the organization           |
| 403      | The token is good, but a scope is missing, or the integration or organization is not active                           | A new token does not help. Ask the organization           |
| 404      | Unknown id, or an id of another organization. For an enrollment the code is `cohort_not_found` or `learner_not_found` | Check the id                                              |
| 409      | Not possible in the current state, e.g. `event_not_replayable`, `enrollment_not_allowed`                              | Read the current data first                               |
| 429      | Too many requests                                                                                                     | Wait for the seconds in `Retry-After`                     |
| 500      | A problem on our side                                                                                                 | Contact us with the `requestId`                           |
| 503      | Temporarily not available                                                                                             | Wait for `Retry-After`, then repeat with the **same key** |

Normal limits per integration and minute: 300 reads, 60 changes, 120 webhooks.

**Always look at the status first.** If a request is refused at the entrance, the answer is only `{ "message": "…" }`, **without** the `error` object above
and possibly without `Retry-After`. This can be a 401 for the token, a 403 for a missing scope, a 404 for an unknown address, a 429 when very many
requests arrive at once, or a short problem on our side (500 or 503). After a 429 or 503 without `Retry-After`, wait a few seconds, and longer each time.

## 6. Webhooks

```http
POST https://<api-address>/v1/webhooks/<integration id>
Content-Type: application/json
X-CT-Timestamp: 1797500000
X-CT-Delivery-Id: hr-20491
X-CT-Signature: v1=<signature>

{"type":"enrollment.requested","data":{"cohortId":"…","learnerId":"…","externalReference":"hr-req-20491"}}
```

| Event type             | `data`                                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ping`                 | `{}`. Changes nothing. Use it for tests                                                                           |
| `enrollment.requested` | `cohortId`, `learnerId`, optional `externalReference` (1 to 64 letters, digits, `_` or `-`; **no personal data**) |

**Signature:** HMAC-SHA256 over `<timestamp>.<delivery id>.<body>`, written as hexadecimal. The key is the whole signing secret, including
`whsec_`. Sign exactly the bytes you send.

```js
import { createHmac } from "node:crypto";

export function signedHeaders(secret, deliveryId, body) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${timestamp}.${deliveryId}.${body}`)
    .digest("hex");
  return {
    "Content-Type": "application/json",
    "X-CT-Timestamp": String(timestamp),
    "X-CT-Delivery-Id": deliveryId,
    "X-CT-Signature": `v1=${signature}`,
  };
}
```

| Status        | Meaning                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------- |
| 202           | Accepted. It is processed afterwards; use the `eventId` to follow it                              |
| 200           | We already had this delivery. Nothing is done twice                                               |
| 401           | Signature, timestamp (more than 5 minutes off) or integration not valid                           |
| 409           | This delivery id was used for a different body                                                    |
| 413, 415, 422 | The body is too large (64 KB), not JSON (also when the JSON cannot be read), or not a valid event |
| 429, 503      | Try again later with the **same delivery id** and a **new timestamp and signature**               |

The answer to an accepted webhook, and to a refused one:

```json
{ "data": { "eventId": "5c0e…", "status": "pending" } }
```

```json
{ "error": { "code": "invalid_payload", "message": "…", "fields": ["data"] } }
```

The status is `duplicate` for a delivery we already had. Webhook errors have no `requestId`; give us the delivery id and the time when you need
help. `fields` comes only with 422. With 429 and 503, wait for `Retry-After`.

**Changing the signing secret:** for a time, the old and the new secret both work. Switch to the new one before the old one ends.
