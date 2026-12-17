# Stage 13.2 follow-up – durable API secret rotation (implemented as migration 0053)

| Item      | Value                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------ |
| Status    | Approved 2026-12-14 (decisions 1–3); **implemented and committed locally**. Not pushed, not deployed               |
| Date      | 2026-12-14; status updated 2026-12-15                                                                              |
| Migration | `0053_integration_api_secret_ops` – applied to the **test database only** (commit `8c9e932`; service in `0bb7ba3`) |
| New IAM   | none (uses `ListUserPoolClientSecrets` / `DeleteUserPoolClientSecret`, already granted)                            |

> [!NOTE]
> **How to read this document.** Sections 1–4 are the original proposal and are kept for the reasons
> behind the design. "Today" in Section 1 means before 0053. Section 5 is the design that was built.
> Where they differ, Section 5 is right: the table is called `integration_api_secret_ops`, the list
> function `integration_api_secret_op_list`, and the outcome of an undone add is `reverted`.

## 1. The problem

API client secrets live in **Cognito**; PostgreSQL only records the audit trail. Today:

| Step                       | Cognito action               | PostgreSQL write                         | Gap                                                                                                                                                                                                                               |
| -------------------------- | ---------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Rotate (add a secret)      | `AddUserPoolClientSecret`    | audit `secret_added` in the same request | If the audit cannot be saved and the compensating delete also fails, an unrecorded secret stays in Cognito (now reported, but not repaired automatically). If Cognito does not answer, we do not know whether a secret was added. |
| Finish (delete old secret) | `DeleteUserPoolClientSecret` | audit `old_secret_deleted` (same txn)    | If Cognito deletes the secret and then the commit fails, the deletion happened but **no audit entry exists**. A PostgreSQL rollback cannot undo the Cognito deletion.                                                             |

A rollback can never reverse a Cognito call. So the fix is to **record the intent in PostgreSQL
before calling Cognito**, and finish or repair it afterwards. This is the same pattern as the
approved clean-up of Cognito clients (0051).

## 2. Design: an operation record written before every Cognito secret change

New table `integration_api_secret_operations`. Only `SECURITY DEFINER` functions touch it. The
app role can only call those functions; the table has forced RLS and the `rls_helper_all` policy,
like 0051. It never holds a secret value, only Cognito's secret **IDs**, which are not secret.

| Column                                                                              | Meaning                                                                                       |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `id`, `organization_id`, `integration_id`                                           | as usual; FK to the integration (cascade)                                                     |
| `api_client_id`                                                                     | FK to `integration_api_clients(id)` (cascade)                                                 |
| `kind`                                                                              | `add` or `delete`                                                                             |
| `state`                                                                             | `pending` → `done`, or `needs_attention` after 10 failed attempts                             |
| `outcome`                                                                           | `added`, `add_reverted`, `deleted`, `already_gone`, `not_deleted`, `client_revoked`           |
| `known_secret_ids text[]`                                                           | `add` only: the secret IDs that existed **before** the add (from `ListUserPoolClientSecrets`) |
| `secret_id`                                                                         | `delete`: the secret to delete; `add`: the new secret's id once known                         |
| `attempts`, `next_attempt_at`, `lease_token`, `lease_expires_at`, `last_error_code` | retries, as in 0051                                                                           |
| `requested_by_user_id`, `created_at`, `completed_at`                                |                                                                                               |

**One open operation per API client** (partial unique index on `api_client_id WHERE state <> 'done'`).
This serialises rotations of the same credential, so a recovery can never confuse two operations.

### 2.1 Rotate (add a secret)

1. `begin` transaction: checks Owner/Admin and the active client, inserts the operation
   (`pending`, `known_secret_ids` = current Cognito list), and writes the audit entry
   **`integration.api_secret_rotation_started`**. It commits **before** Cognito is called.
2. Cognito `AddUserPoolClientSecret`.
3. `finish(added, new secret id)`: marks it `done` and writes the audit entry
   **`integration.api_secret_rotated` {phase: secret_added}** in the same transaction.
   Only now is the secret shown.
4. If step 3 fails, the request deletes the new secret at once and records `add_reverted`. It
   reports "No new secret was issued". If anything in this step fails, the operation stays
   `pending` for the recovery runner (section 2.3).

### 2.2 Finish rotation (delete the old secret)

1. `begin`: operation `delete` with `secret_id`, plus the audit entry
   **`integration.api_secret_deletion_requested`**. It commits **before** Cognito is called. From
   this point the audit trail shows that the deletion was requested, even if everything after it
   fails.
2. Cognito `DeleteUserPoolClientSecret`.
3. `finish(deleted)` plus the audit entry **`integration.api_secret_rotated` {phase: old_secret_deleted}**.
4. If Cognito clearly refuses (for example, "last secret"), the result is `finish(not_deleted)`
   plus an audit entry saying so. If there is no answer or the commit fails, the operation stays
   `pending`.

### 2.3 Recovery runner (idempotent)

This runs where clean-up already runs: after a page view, from a Retry button, and later in the
13.8 worker. It claims due `pending` operations with a lease, then:

| Operation | What the runner checks in Cognito (`ListUserPoolClientSecrets`)           | Action                                                                                                                  |
| --------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `add`     | secrets **not** in `known_secret_ids` (and not a recorded `added` secret) | Delete them (they were never shown to anyone) → `add_reverted` + audit `integration.api_secret_rotation_reverted`.      |
| `delete`  | is `secret_id` still present?                                             | Present → delete again. Absent → `already_gone`. Either way `done` + the **completion audit** (with `recovered: true`). |
| any       | the client was revoked meanwhile                                          | `client_revoked`, done (the whole client is deleted by the 0051 clean-up).                                              |

Failures back off (1 m, 5 m, 15 m, 1 h, 6 h). After 10 attempts the operation is marked
`needs_attention` and the page shows it with a Retry button.

**Why this closes the gaps:** every Cognito change is preceded by a committed record and a
"requested" audit entry. Every completion is written by a step that can be repeated safely.
Deleting a secret that is already gone counts as done, and an unrecorded new secret is found by
comparing against the IDs saved before the add. The audit trail can therefore no longer miss a
deletion that happened.

## 3. What changes

| Area      | Change                                                                                                                                                                                                                                                   |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Migration | `0053`: the table, its indexes and checks, and these functions: `integration_api_secret_op_begin`, `_finish`, `_ops_claim`, `_op_fail`, `_op_retry`, `_ops_list`. All definer, rls-owned, app-only, with Owner/Admin and organization checks, like 0051. |
| Audit     | Written **by the database functions** in the same transaction as the state change, instead of by the service (a change to decision D4, which needs your approval). Details hold IDs and phases only.                                                     |
| Service   | `rotateApiCredentialSecret` and `finishApiCredentialRotation` use begin → Cognito → finish. `runCognitoCleanup` also runs secret operations.                                                                                                             |
| UI        | Shows "Rotation in progress / needs attention". Rotate and Finish are disabled while an operation is open.                                                                                                                                               |
| Tests     | DB tests for every row in sections 2.1–2.3, the commit failing after a Cognito delete, an unanswered add, concurrency (one open operation per client), cross-tenant refusal, and no secret values in rows, audit or logs.                                |
| IAM       | none new; the 13.8 worker role gets `ListUserPoolClientSecrets` + `DeleteUserPoolClientSecret` on this user pool only.                                                                                                                                   |

## 4. Decisions (all approved 2026-12-14)

1. Approve migration `0053` (applied to the test database only, until the final deployment).
2. Approve moving these audit entries into the database functions (a change to D4).
3. Confirm the automatic removal of an **unrecorded** new secret (section 2.3, `add`). It is safe
   because such a secret was never shown, so nobody can be using it.

## 5. Exact design (approved; migration 0053)

### 5.1 Table `integration_api_secret_ops`

| Column                                                                  | Type / rule                                                                                                                                   |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                                    | uuid PK                                                                                                                                       |
| `organization_id`, `integration_id`                                     | FK → `integrations(organization_id, id)` ON DELETE CASCADE                                                                                    |
| `api_client_id`                                                         | FK → `integration_api_clients(id)` ON DELETE CASCADE (always taken from the client row of that org + integration)                             |
| `cognito_client_id`                                                     | copy, `^[A-Za-z0-9_+]{1,128}$`                                                                                                                |
| `kind`                                                                  | `add` \| `delete`                                                                                                                             |
| `state`                                                                 | `pending` \| `needs_attention` \| `done`                                                                                                      |
| `outcome`                                                               | NULL until done. `add`: `added` \| `reverted` \| `client_revoked`. `delete`: `deleted` \| `already_gone` \| `not_deleted` \| `client_revoked` |
| `known_secret_ids`                                                      | text[] NOT NULL, 1–2 Cognito secret **IDs** that existed when the operation began (checked format, no values)                                 |
| `secret_id`                                                             | `delete`: the secret to delete (NOT NULL). `add`: the new secret's ID, set only with outcome `added`                                          |
| `attempts`                                                              | 0–10 (the request's own attempt counts as 1)                                                                                                  |
| `next_attempt_at`, `lease_token`, `lease_expires_at`, `last_error_code` | as in 0051                                                                                                                                    |
| `requested_by_user_id`                                                  | FK users ON DELETE SET NULL                                                                                                                   |
| `created_at`, `completed_at`                                            |                                                                                                                                               |

Indexes: `(organization_id, integration_id)`, `(api_client_id)`, `(requested_by_user_id)`, due index
`(next_attempt_at) WHERE state = 'pending'`, and **unique `(api_client_id) WHERE state <> 'done'`**.
Privileges as in 0051: no grant for `credentialtrack_app`; forced RLS, `rls_helper_all` for the
`credentialtrack_rls` role.

### 5.2 States and transitions

```
begin ──► pending (leased by the request, 2 min)
pending ──finish (valid, unexpired lease)──► done
pending ──fail (lease)──► pending (lease released, backoff 1m/5m/15m/1h/6h)
pending ──claim (no lease or expired lease, due, attempts < 10)──► pending (runner lease, attempts + 1)
pending ──fail at attempts ≥ 10, or expired lease at attempts ≥ 10──► needs_attention
needs_attention ──retry (Owner/Admin)──► pending (attempts 0, due now)
pending | needs_attention ──claim, client revoked meanwhile──► done (client_revoked)
done: final (finish again with the same outcome is a no-op; a different outcome is refused)
```

### 5.3 Functions (SECURITY DEFINER, owner `credentialtrack_rls`, `search_path = pg_catalog, pg_temp`, EXECUTE for `credentialtrack_app` only, Owner/Admin and organization checked first)

| Function                                                                                                                                                             | Returns                                                                                                       | Purpose                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration_api_secret_op_begin(p_org_id uuid, p_integration_id uuid, p_cognito_client_id text, p_kind text, p_current_secret_ids text[], p_target_secret_id text)` | `TABLE (op_id uuid, lease_token uuid)`                                                                        | Records the request **before** Cognito is called, with its "requested" audit entry. Locks the client row; refuses archived integrations, inactive clients, a second open operation, a stale secret list, 2 secrets for `add`, a missing target or the last secret for `delete`. |
| `integration_api_secret_op_finish(p_org_id uuid, p_op_id uuid, p_lease_token uuid, p_outcome text, p_secret_id text, p_recovered boolean)`                           | `void`                                                                                                        | Marks done and writes the **completion audit entry in the same transaction**. Needs the holder's unexpired lease. Idempotent for the same outcome.                                                                                                                              |
| `integration_api_secret_op_fail(p_org_id uuid, p_op_id uuid, p_lease_token uuid, p_error_code text)`                                                                 | `text` (new state)                                                                                            | Releases the lease with backoff; `needs_attention` at 10 attempts.                                                                                                                                                                                                              |
| `integration_api_secret_ops_claim(p_org_id uuid, p_limit integer)`                                                                                                   | `TABLE (op_id, integration_id, cognito_client_id, kind, secret_id, protected_secret_ids text[], lease_token)` | First closes open operations of revoked clients (`client_revoked` + audit), then leases due operations of this organization (`FOR UPDATE SKIP LOCKED`).                                                                                                                         |
| `integration_api_secret_op_retry(p_org_id uuid, p_op_id uuid)`                                                                                                       | `void`                                                                                                        | `needs_attention` → `pending`.                                                                                                                                                                                                                                                  |
| `integration_api_secret_op_list(p_org_id uuid, p_integration_id uuid)`                                                                                               | `TABLE (op_id, cognito_client_id, kind, state, attempts, next_attempt_at, last_error_code, created_at)`       | Unfinished operations, for the admin page.                                                                                                                                                                                                                                      |
| `integration_api_secret_recorded_ids(p_api_client_id uuid)` (internal, nobody may execute)                                                                           | `text[]`                                                                                                      | Secret IDs **recorded** for a client: added by a completed `add` and not deleted by a completed `delete` since.                                                                                                                                                                 |

Audit actions (details hold IDs, phase and result only):
`integration.api_secret_rotation_started`, `integration.api_secret_deletion_requested` (begin);
`integration.api_secret_rotated` {phase `secret_added` | `old_secret_deleted`, result, recovered},
`integration.api_secret_rotation_reverted`, `integration.api_secret_deletion_cancelled` (finish);
`integration.api_secret_operation_closed` (claim, client revoked). The service no longer writes
rotation audit entries itself (decision 2).

### 5.4 Answers to the review questions

| Question                                   | Answer                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Concurrent rotations                       | `begin` locks the client row (`FOR UPDATE`) and refuses when an unfinished operation exists; the partial unique index is the backstop. Add and delete of the same credential are therefore strictly one after the other. `needs_attention` also blocks until retried.                                                                                                       |
| Request vs recovery runner                 | `begin` leases the operation to the request for 2 minutes (every Cognito call has a 10 s timeout). The runner only claims operations without a lease or with an expired one; `finish` needs the holder's unexpired lease. So the runner never acts while the request is still working, and a late request can no longer finish (it then reports failure; nothing is shown). |
| Uncertain Cognito outcome                  | The request calls `fail` (or simply loses its lease). The runner then **lists the secrets** and decides from the facts: `add` → delete every unrecorded secret, then `reverted`; `delete` → target absent → `already_gone`, present → delete → `deleted` (Cognito "last secret" → `not_deleted`).                                                                           |
| Recorded vs unrecorded secrets             | Protected = `known_secret_ids` (all secrets that existed at begin) ∪ `integration_api_secret_recorded_ids` (secrets recorded by completed adds). Only secrets **outside** this set are removed – they can only come from this unfinished operation, which never showed its secret. `begin` refuses a secret list that lacks a recorded secret (stale list).                 |
| Never deleting an existing recorded secret | The `add` recovery deletes only unprotected IDs; `delete` touches only the one explicitly requested and audited `secret_id`, never the last secret, and never while another operation is open.                                                                                                                                                                              |
| Missing completion audit                   | The completion audit is written by `finish` in the same transaction as `state = done`, so a `done` operation always has it. If `finish` never committed, the operation stays `pending` and the runner finishes it with `recovered: true`, which writes the entry.                                                                                                           |
| Already-deleted Cognito secret             | `already_gone` = success (completion audit with `result: already_gone`).                                                                                                                                                                                                                                                                                                    |
| Values never stored                        | Only IDs: the table has no column for a value; tests scan rows and audit entries for every issued value.                                                                                                                                                                                                                                                                    |

### 5.5 Implementation notes (2026-12-14)

- **Service order** (`src/server/integrations/admin.ts`): permission and client checks → list the
  client's secret IDs (Cognito) → `begin` → Cognito call (outside any transaction) → `finish`.
  `finish` is tried twice (a repeat with the same outcome is a no-op, so a lost commit
  acknowledgement is harmless).
- **Unrecorded new secret, request side**: deleted again only after `integration_api_secret_op_list`
  shows the operation still open (this request holds the lease, so nobody can mark it `added`
  meanwhile). If the state cannot be read, the request does **not** delete; the runner decides.
- **Recovery runner**: `runCognitoCleanup` now claims client deletions (0051) and then secret
  operations (0053); the summary has a new `repaired` count. Runs after revoke/archive, on page view
  (once a minute per organization) and on Retry. The 13.8 worker will call the same steps.
- **Admin page**: an unfinished change is shown per credential ("Completing automatically" or
  "Needs attention" with Retry); Rotate and Delete are hidden until it is finished.
- **ID-list validation corrected during testing**: the first version checked the joined list
  (`"a,b"`) with one pattern, which accepted a single ID containing a comma and, in the table
  check, a NULL element. `begin` now checks every ID on its own and the table check uses a pattern
  per list length with NULLs rendered as empty (rejected). The test database received the
  corrected constraint and function in place (0053 is not applied anywhere else).
- **Tests**: `tests/db/integration-api-secret-ops.test.ts` (database functions directly) and the
  "rotation: recorded secret operations (0053)" block in `tests/db/integrations-admin.test.ts`
  (service, fake Cognito, recovery runner).

### 5.6 Status and limits (2026-12-15)

- The recovery runner runs inside the web app: after revoke or archive, on page view and on Retry.
  The separate worker for this is part of Stage 13.8 and does not exist yet.
- Cognito was tested with the in-memory fake and a mocked SDK client. The real secret-rotation calls
  on our user pool are checked only after the final deployment (test 29 of the design).
