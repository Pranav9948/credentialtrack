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
- Sections 9 and 10 were rehearsed once, on 2026-12-20, in a separate throwaway stage (cost about US$0.33, everything deleted
  afterwards). They have not been run against `dev` or `prod`. Section 11 lists what the rehearsal taught.

## 9. The integrations stack was deleted ☁️

In `dev` (the live environment) and `prod`, deleting `CredentialTrack-Integrations-<stage>` keeps 12 resources (`RETAINED_STAGES` in
`infra/lib/integration-stack.ts`). Everything else is gone: Lambdas, roles, the API and its address, the endpoints, the edge table, the
schedules, the web container's integration permissions and the automation app client.

| Kept                                          | Identifier for the import     |
| --------------------------------------------- | ----------------------------- |
| KMS key (signing secrets)                     | `KeyId`                       |
| 4 database passwords in Secrets Manager       | `Id` (the secret's ARN)       |
| 6 log groups `/credentialtrack/<stage>/…`     | `LogGroupName`                |
| Cognito resource server `credentialtrack-api` | `UserPoolId` and `Identifier` |

AWS supports importing all four types (CloudFormation
[resource type support](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/resource-import-supported-resources.html); the
identifiers are each type's `primaryIdentifier`, checked with `aws cloudformation describe-type` on 2026-12-20).

**While the stack is missing:** webhooks and the external API do not answer, nothing is processed, and the integration pages cannot create
secrets or clients. Stored events and the database are not affected.

1. **Delete nothing by hand.** A plain `cdk deploy` would fail on the fixed names (passwords, log groups, resource server) and would make a
   **new** key, which cannot open the stored signing secrets.
2. Write down the identifiers above (key: KMS console or the `KmsKeyArn` value in the web container's settings).
3. Synthesize with the same nine `-c` settings as before and note the logical ids of the 12 resources in the template.
   The logical ids are pinned by a test (`RETAINED_LOGICAL_IDS` in `infra/test/integrations.test.ts`), so they only change if that test
   was changed on purpose.

4. Import them (in `infra/`). `mapping.json` maps each logical id to its identifier, for example `{"<KeyLogicalId>": {"KeyId": "…"}}`:

   ```sh
   npx cdk import CredentialTrack-Integrations-<stage> --app "npx tsx bin/integrations.ts" -c … --resource-mapping mapping.json
   ```

   The import creates the stack with only these resources. `cdk import` is a preview feature of the CDK CLI: read its output before
   confirming.

5. Deploy the rest: `cdk diff`, then `cdk deploy`. Nothing in the 12 resources may be replaced: stop if the diff shows a replacement.
6. Update the API address (new value of `ApiUrl`) in the web container and tell every integrator. The key ARN does not change.
7. The automation app client is new: Section 10.
8. Check: a `ping` webhook, `GET /v1/me` with an existing integration client, one processor run, and one integration page that creates a
   secret.

The database passwords did not change, so the database logins work without the migration task.

## 10. The automation app client was recreated ☁️

The automation app client (`credentialtrack-<stage>-automation`, used by n8n) is **not** kept. After a new deployment it has a new id and a
new secret. The Automation Lambda and the authorizer get the new id from the stack by themselves; n8n does not.

1. Read the new client secret once and write it straight into n8n's own secret store. Never print it in a terminal, log or ticket.
2. Change the client id in n8n's credential for the Automation API.
3. Start one n8n workflow by hand and check `GET /automation/v1/health` (200). Tokens of the old client no longer work.

The same steps apply to a planned change of this secret. Until n8n runs on AWS (Stage 15.11/15.12), there is nothing to update.

## 11. Lessons from the rehearsal (2026-12-20)

- **Look before you import.** Make the import change set with `--no-execute` first and read it in the CloudFormation console: it must
  list exactly the 12 resources, all as `Import`. Only then execute it.
- **Run the CDK and the tests from `D:\…` with a capital drive letter.** The rehearsal used that throughout; a lowercase `d:\` breaks the
  test runner on this machine.
- **The import also changes tags.** After an import, CloudFormation adds its stack tags, so the secrets show `TagResource` and
  `UpdateSecret` events. The secret **values** do not change. Check that with the secret's version id, never by reading the value.
- **Deleting takes a while.** After a stack with Lambdas inside the VPC is deleted, AWS needs about 22 minutes to release their network
  interfaces. The security groups and subnets cannot be deleted before that. Wait; do not delete the interfaces by hand.
- **The new client secret appears once.** Read it straight into n8n's store (Section 10). The rehearsal held it in memory only and never
  printed it.

### If the first deployment of the stack fails

A first `cdk deploy` that fails rolls back, but the 12 resources with `Retain` **stay behind**, outside any stack. The next deploy then
fails on the same fixed names, or makes a new KMS key next to the old one.

1. Do not deploy again straight away. List what survived (the names in Section 9; the KMS key has no alias, find it by its description
   `CredentialTrack <stage>: webhook signing secrets`).
2. If nothing has used them yet, you can delete them, but only with approval: a KMS key waits 30 days (`pendingWindow`) before it is gone, and a
   secret needs `--force-delete-without-recovery` or its name stays taken for up to 30 days.
3. Otherwise import them as in Section 9, steps 3–5, and deploy the rest.
