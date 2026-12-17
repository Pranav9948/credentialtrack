# Runbook: integrations

What to do when something goes wrong with webhooks or the external API.

> **Draft, 2026-12-17.** Nothing of this runs on AWS yet. The steps in the app were checked against the code. Steps marked ☁️ were **never
> tried on AWS** and must be rehearsed there once before anyone relies on them. They also need the approval of the account owner.

Pages: **Settings → Integrations** (one integration) and **Settings → Integrations → Events**. Only Owners and Admins can open them.

## 1. A secret has leaked

First decide how fast it must stop.

| What leaked                                    | Do this                                                                            | Works                                                                                        |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| API client secret, **misuse possible**         | **Revoke** the API credential, then **Issue API credential** and send the new one  | At once. The connected system stops until it has the new credential                          |
| API client secret, a short delay is acceptable | **Rotate secret**, switch the system, then **Delete this secret** on the older one | Tokens that already exist still work for up to 15 minutes                                    |
| Signing secret                                 | **Rotate signing secret**, switch the system, then **Revoke** the old version      | At once after Revoke. Without Revoke the old version still works for 7 days                  |
| Not clear what leaked                          | **Disable integration**                                                            | At once for webhooks and API. Waiting events are kept and go on after **Enable integration** |

Afterwards look at the events since the leak, and at the audit log of the organization.

## 2. Planned change of a secret

**API secret:** Rotate secret → copy the new secret (shown once) → the connected system switches → check that it works → Delete this secret on the
**older** one.

**Signing secret:** Rotate signing secret → copy the new secret (shown once) → the connected system switches within 7 days. The old version ends by
itself. At most two versions can exist at the same time.

"Needs attention" next to a secret or under **Clean-up** means that Cognito did not answer several times. Press **Retry**. If it happens again,
read the reason next to it and check Cognito (Section 6).

## 3. An event did not do what was expected

Open **Events** and filter by "Needs attention".

| Status       | Meaning                                    | Do this                                                                    |
| ------------ | ------------------------------------------ | -------------------------------------------------------------------------- |
| **Waiting**  | In the queue. Normally about one minute    | Older than 5 minutes: is the integration disabled? If not, go to Section 5 |
| **Retrying** | Tried again automatically, up to 6 times   | Wait. The page shows the next time                                         |
| **Failed**   | A permanent problem, e.g. learner inactive | Read the reason, correct it in the app, then **Replay event**              |
| **Gave up**  | All 6 attempts were used                   | Find the cause first (Section 5), then **Replay event**                    |

- A replay never enrolls a learner twice.
- A cancelled or completed cohort cannot be opened again. Use another cohort; the connected system must send a new request.
- Nothing in the list? The webhook was refused. The sender sees the status code; the [integrator guide](integrator-guide.md) explains it.

## 4. The connected system reports errors

| It gets            | Most likely                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------- |
| 401 from a webhook | Wrong signing secret, its clock is more than 5 minutes off, or the integration is disabled                 |
| 401 from the API   | Token expired, or the API credential was revoked                                                           |
| 403 from the API   | Scope missing, or the integration, the organization or its acting member is not active                     |
| 429                | Too many requests. It must wait as long as `Retry-After` says                                              |
| 503                | Our side. Section 5. It can repeat the request with the same key or delivery id without doing things twice |

Ask for the `requestId` or the delivery id. Never ask for a secret or a token.

## 5. Nothing works ☁️

Look at the CloudWatch logs of the Lambdas. The log holds codes and ids, never secrets or names.

| Log text                                                | Cause and next step                                                                                         |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| "The webhook intake cannot start", "… API cannot start" | A setting or the password is missing, or Secrets Manager is not reachable                                   |
| "Ingest database unavailable"                           | Database down, too many connections, or a wrong password (Section 7). Check the state of the database first |
| "Key service unavailable; webhook not verified"         | KMS or its network endpoint. Nothing is stored; senders get 503 and try again                               |
| "Edge store unavailable; webhook refused"               | DynamoDB or its permission                                                                                  |
| "Signing secret could not be decrypted"                 | This one secret. Rotate it (Section 2)                                                                      |

**After a database outage** nothing has to be repaired by hand: accepted events are stored in the database, half-finished ones are taken up again, and
refused webhooks are sent again by the sender. Check "Needs attention" afterwards and replay what gave up.

## 6. A left-over client in Cognito ☁️

It can appear when Cognito did not answer while a credential was created. Nobody ever saw its secret, so it is untidy but not dangerous.

1. In the app: **Clean-up** shows "Check an unfinished credential". Write down the time.
2. In Cognito, look for an app client whose name starts with `ct-`.
3. Compare its client id with **all** client ids the app knows. Delete it **only** if the app does not know it. If you are not sure, leave it.

> [!WARNING]
> Deleting a client that is in use stops that integration. It cannot be undone; a new credential must be issued.

## 7. Change a database password of a Lambda ☁️

There are three logins: webhook, API and processor. Change **one at a time**. Expect some 503 answers for a few minutes.

1. Write a new password into that Lambda's secret in Secrets Manager.
2. Run the migration task. It gives the database login the new password.
3. Force the Lambda to start fresh, for example by publishing it again. A running copy remembers the **old** password until then.
4. Check: send a `ping`, call `GET /v1/me`, or watch one run of the processor.

Between steps 2 and 3 new connections can fail. Senders repeat their webhooks; waiting events stay stored.

## 8. Still missing

- No alarm reports these problems by itself yet. Until Stage 16, somebody has to look.
- Steps marked ☁️ must be rehearsed during the 13.9 checks on AWS.
