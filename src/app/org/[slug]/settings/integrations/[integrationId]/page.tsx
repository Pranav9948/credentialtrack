import Link from "next/link";
import { after } from "next/server";
import { Suspense } from "react";
import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { automationFeaturesEnabled } from "@/server/automation/features";
import {
  cleanupOnPageView,
  getClientSecretStatus,
  getIntegration,
  type ApiClientInfo,
  type ClientSecretStatus,
  type IntegrationDetail,
  type SecretOperationInfo,
} from "@/server/integrations/admin";
import { ACCESS_TOKEN_MINUTES, MAX_CLIENT_SECRETS } from "@/server/integrations/cognito";
import { getIntegrationServices } from "@/server/integrations/config";
import {
  MAX_ENDPOINTS_PER_INTEGRATION,
  OUTGOING_EVENTS,
  listWebhookEndpoints,
  type WebhookEndpointItem,
} from "@/server/integrations/webhook-endpoints";
import { OrgPageSkeleton } from "../../../_training/org-skeleton";
import { orNotFound } from "../../../_training/ui";
import { ActionForm } from "../action-form";
import {
  archiveIntegrationAction,
  finishRotationAction,
  issueApiCredentialAction,
  issueSigningSecretAction,
  reassignIntegrationAction,
  retryCleanupAction,
  retrySecretOperationAction,
  revokeApiCredentialAction,
  revokeSigningSecretAction,
  rotateApiSecretAction,
  setIntegrationStatusAction,
  syncApiClientsAction,
  updateIntegrationAction,
} from "../actions";
import { eventsHref } from "../events/event-format";
import { formatTime } from "../format";
import { IntegrationForm } from "../integration-form";
import { IntegrationStatusBadge, NotConfiguredNotice, SectionCard } from "../parts";
import { createWebhookEndpointAction } from "./webhooks/actions";
import { EndpointForm } from "./webhooks/endpoint-form";
import { EndpointStatusBadge, eventOptions, webhookHref } from "./webhooks/parts";

export const metadata = { title: "Integration" };

export default function IntegrationPage({
  params,
}: PageProps<"/org/[slug]/settings/integrations/[integrationId]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading integration…" />}>
        <Integration params={params} />
      </Suspense>
    </main>
  );
}

const muted = "text-sm text-[var(--ui-text-muted)]";
const small = "text-xs text-[var(--ui-text-subtle)]";

async function Integration({
  params,
}: {
  params: Promise<{ slug: string; integrationId: string }>;
}) {
  const { slug, integrationId } = await params;
  const access = await requireOrgPermission(
    slug,
    "integrations:manage",
    `/org/${slug}/settings/integrations/${integrationId}`,
  );
  // Another organization's integration (or an unknown id) is "not found".
  const detail = await orNotFound(getIntegration(access, integrationId));
  const activeClients = detail.apiClients.filter((c) => c.status === "active");
  const secretStatus = await getClientSecretStatus(
    access,
    integrationId,
    activeClients.map((c) => c.cognitoClientId),
  );
  const configured = getIntegrationServices() !== null;
  // Outgoing webhooks (Stage 15.8) only while AUTOMATION_FEATURES is on: not even loaded otherwise.
  const endpoints = automationFeaturesEnabled()
    ? await listWebhookEndpoints(access, integrationId)
    : null;
  after(() => cleanupOnPageView(access));

  const orgSlug = access.org.slug;
  const id = detail.integration.id;
  const bind = <A extends unknown[], R>(fn: (slug: string, id: string, ...rest: A) => R) =>
    fn.bind(null, orgSlug, id) as (...rest: A) => R;
  const archived = detail.integration.status === "archived";

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={orgSlug} name={access.org.name} role={access.role} current="settings" />

      <div>
        <Link
          href={`/org/${orgSlug}/settings/integrations`}
          className="text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
        >
          ← Integrations
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h2 className="text-xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
            {detail.integration.name}
          </h2>
          <IntegrationStatusBadge status={detail.integration.status} />
        </div>
        <p className={`mt-1 ${muted}`}>
          Integration ID <code className="font-mono">{detail.integration.publicId}</code> · acts as{" "}
          {detail.actingUserName ?? "an owner or admin"} · created{" "}
          {formatTime(detail.integration.createdAt)}
        </p>
        <Link
          href={eventsHref(orgSlug, { integration: id })}
          className="mt-2 inline-block text-sm font-medium text-brand-700 hover:underline dark:text-brand-300"
        >
          View events of this integration →
        </Link>
      </div>

      {!configured && !archived && <NotConfiguredNotice />}

      <SectionCard
        id="integration-details"
        title="Details"
        description={
          archived
            ? "Archived integrations cannot be changed."
            : "Removing a scope takes effect at once: CredentialTrack refuses it on the next API call."
        }
      >
        <IntegrationForm
          action={bind(updateIntegrationAction)}
          submitLabel="Save changes"
          pendingLabel="Saving…"
          disabled={archived}
          initial={{
            name: detail.integration.name,
            scopes: detail.integration.scopes,
            eventTypes: detail.integration.eventTypes,
          }}
        />
      </SectionCard>

      <ApiCredentials
        detail={detail}
        secretStatus={secretStatus}
        configured={configured}
        bind={bind}
      />

      <SigningSecrets detail={detail} configured={configured} bind={bind} />

      {endpoints && (
        <OutgoingWebhooks detail={detail} endpoints={endpoints} slug={orgSlug} bind={bind} />
      )}

      {detail.cleanupTasks.length > 0 && <CleanupTasks detail={detail} bind={bind} />}

      {!archived && <Lifecycle detail={detail} bind={bind} />}
    </div>
  );
}

type Bind = <A extends unknown[], R>(
  fn: (slug: string, id: string, ...rest: A) => R,
) => (...rest: A) => R;

function ApiCredentials({
  detail,
  secretStatus,
  configured,
  bind,
}: {
  detail: IntegrationDetail;
  secretStatus: Record<string, ClientSecretStatus>;
  configured: boolean;
  bind: Bind;
}) {
  const archived = detail.integration.status === "archived";
  const active = detail.apiClients.filter((c) => c.status === "active");
  const revoked = detail.apiClients.filter((c) => c.status === "revoked");
  const canIssue = configured && !archived && detail.integration.scopes.length > 0;

  return (
    <SectionCard
      id="integration-api-credentials"
      title="API credentials"
      description={
        <>
          A client ID and secret the system uses to get short-lived access tokens (valid{" "}
          {ACCESS_TOKEN_MINUTES} minutes). At most two can be active, so one can replace the other.
          Secrets are shown once, when they are created.
        </>
      }
    >
      {active.length === 0 ? (
        <p className={muted}>No active API credentials.</p>
      ) : (
        <ul className="flex flex-col gap-4">
          {active.map((client) => (
            <ActiveClient
              key={client.apiClientId}
              client={client}
              status={secretStatus[client.cognitoClientId]}
              operation={detail.secretOperations.find(
                (op) => op.cognitoClientId === client.cognitoClientId,
              )}
              configured={configured}
              bind={bind}
            />
          ))}
        </ul>
      )}

      {!archived && (
        <div className="flex flex-wrap gap-4">
          {canIssue ? (
            <ActionForm
              action={bind(issueApiCredentialAction)}
              label="Issue API credential"
              pendingLabel="Issuing…"
              variant="primary"
            />
          ) : (
            detail.integration.scopes.length === 0 && (
              <p className={small}>Choose at least one API scope to issue API credentials.</p>
            )
          )}
          {active.length > 0 && configured && (
            <ActionForm
              action={bind(syncApiClientsAction)}
              label="Retry sync"
              pendingLabel="Syncing…"
            />
          )}
        </div>
      )}

      {revoked.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-[var(--ui-text-muted)]">
            Revoked API credentials ({revoked.length})
          </summary>
          <ul className="mt-2 flex flex-col gap-1">
            {revoked.map((client) => (
              <li key={client.apiClientId} className={small}>
                <code className="font-mono">{client.cognitoClientId}</code> · revoked{" "}
                {formatTime(client.revokedAt)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </SectionCard>
  );
}

function ActiveClient({
  client,
  status,
  operation,
  configured,
  bind,
}: {
  client: ApiClientInfo;
  status: ClientSecretStatus | undefined;
  /** An unfinished secret change: no other secret change until it is finished. */
  operation: SecretOperationInfo | undefined;
  configured: boolean;
  bind: Bind;
}) {
  const secrets = status?.status === "ok" ? status.secrets : null;
  const rotating = secrets !== null && secrets.length >= MAX_CLIENT_SECRETS;
  const canChange = configured && !operation;
  const hidden = { clientId: client.cognitoClientId };

  return (
    <li className="flex flex-col gap-3 rounded-control border border-[var(--ui-border)] px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <code className="font-mono text-sm break-all text-[var(--ui-text)]">
          {client.cognitoClientId}
        </code>
        <Badge tone="success" dot>
          Active
        </Badge>
        {rotating && <Badge tone="warning">Rotation in progress</Badge>}
      </div>
      <p className={small}>Created {formatTime(client.createdAt)}</p>

      {operation && <SecretOperation operation={operation} bind={bind} />}

      {status?.status === "unavailable" && (
        <p className={small}>The credential service could not be reached to list its secrets.</p>
      )}
      {secrets && (
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium text-[var(--ui-text)]">
            Client secrets ({secrets.length})
          </p>
          {rotating && (
            <p className={small}>
              Both secrets work. When the system uses the new secret, delete the old one to finish
              the rotation. Tokens already obtained with the deleted secret stay valid for up to{" "}
              {ACCESS_TOKEN_MINUTES} minutes.
            </p>
          )}
          <ul className="flex flex-col gap-2">
            {secrets.map((secret, index) => (
              <li key={secret.secretId} className="flex flex-wrap items-center gap-3 text-sm">
                <span>
                  Secret created {formatTime(secret.createdAt)}
                  {rotating && (
                    <span className={`ml-2 ${small}`}>
                      ({isNewest(secrets, index) ? "newer" : "older"})
                    </span>
                  )}
                </span>
                {rotating && canChange && (
                  <ActionForm
                    action={bind(finishRotationAction)}
                    hidden={{ ...hidden, secretId: secret.secretId }}
                    label="Delete this secret"
                    pendingLabel="Deleting…"
                    variant="danger"
                    confirmText="Delete this client secret? The system can no longer get tokens with it."
                  />
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap gap-4">
        {/* Always rendered: after a rotation it still shows the new secret (see ActionForm). */}
        <ActionForm
          action={bind(rotateApiSecretAction)}
          hidden={hidden}
          label="Rotate secret"
          pendingLabel="Adding a new secret…"
          available={canChange && secrets !== null && !rotating}
        />
        <ActionForm
          action={bind(revokeApiCredentialAction)}
          hidden={hidden}
          label="Revoke"
          pendingLabel="Revoking…"
          variant="danger"
          confirmText="Revoke this API credential? CredentialTrack refuses it immediately. This cannot be undone."
        />
      </div>
    </li>
  );
}

function SecretOperation({ operation, bind }: { operation: SecretOperationInfo; bind: Bind }) {
  const attention = operation.state === "needs_attention";
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-control border border-[var(--ui-border)] px-3 py-2 text-sm">
      <span className="text-[var(--ui-text)]">
        {operation.kind === "add" ? "Adding a new secret" : "Deleting a secret"} is not finished
      </span>
      <Badge tone={attention ? "danger" : "info"} dot>
        {attention ? "Needs attention" : "Completing automatically"}
      </Badge>
      <span className={small}>
        {operation.state === "pending" && <>next check {formatTime(operation.nextAttemptAt)}</>}
        {operation.lastErrorCode && (
          <>
            {operation.state === "pending" && " · "}
            {TASK_ERRORS[operation.lastErrorCode] ?? "The last attempt failed."}
          </>
        )}
      </span>
      {attention && (
        <ActionForm
          action={bind(retrySecretOperationAction)}
          hidden={{ operationId: operation.operationId }}
          label="Retry"
          pendingLabel="Retrying…"
        />
      )}
    </div>
  );
}

function isNewest(secrets: { createdAt: Date | null }[], index: number): boolean {
  const times = secrets.map((s) => s.createdAt?.getTime() ?? 0);
  return times[index] === Math.max(...times);
}

function SigningSecrets({
  detail,
  configured,
  bind,
}: {
  detail: IntegrationDetail;
  configured: boolean;
  bind: Bind;
}) {
  const archived = detail.integration.status === "archived";
  const live = detail.signingSecrets.filter((s) => s.status !== "revoked");
  const hasActive = live.some((s) => s.status === "active");

  return (
    <SectionCard
      id="integration-signing-secrets"
      title="Webhook signing secrets"
      description="The sending system signs each webhook with this secret. After a rotation the previous secret keeps working for 7 days. The secret is shown once, when it is created."
    >
      {detail.signingSecrets.length === 0 ? (
        <p className={muted}>No signing secrets yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {detail.signingSecrets.map((secret) => (
            <li
              key={secret.secretId}
              className="flex flex-wrap items-center gap-3 rounded-control border border-[var(--ui-border)] px-4 py-3 text-sm"
            >
              <span className="font-medium text-[var(--ui-text)]">Version {secret.version}</span>
              <Badge
                tone={
                  secret.status === "active"
                    ? "success"
                    : secret.status === "retiring"
                      ? "warning"
                      : "neutral"
                }
                dot
              >
                {secret.status === "active"
                  ? "Active"
                  : secret.status === "retiring"
                    ? "Retiring"
                    : "Revoked"}
              </Badge>
              <span className={small}>
                Created {formatTime(secret.createdAt)}
                {secret.status === "retiring" && (
                  <> · stops working {formatTime(secret.retireAt)}</>
                )}
                {secret.status === "revoked" && <> · revoked {formatTime(secret.revokedAt)}</>}
              </span>
              {secret.status !== "revoked" && !archived && (
                <ActionForm
                  action={bind(revokeSigningSecretAction)}
                  hidden={{ secretId: secret.secretId }}
                  label="Revoke"
                  pendingLabel="Revoking…"
                  variant="danger"
                  confirmText="Revoke this signing secret? Webhooks signed with it are refused immediately."
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {/* Always rendered: after a rotation it still shows the new secret (see ActionForm). */}
      <ActionForm
        action={bind(issueSigningSecretAction)}
        label={hasActive ? "Rotate signing secret" : "Create signing secret"}
        pendingLabel="Creating…"
        variant="primary"
        available={!archived && configured && live.length < 2}
      />
      {!archived && live.length >= 2 && (
        <p className={small}>
          Two signing secrets exist already. Revoke one before creating another.
        </p>
      )}
    </SectionCard>
  );
}

function OutgoingWebhooks({
  detail,
  endpoints,
  slug,
  bind,
}: {
  detail: IntegrationDetail;
  endpoints: WebhookEndpointItem[];
  slug: string;
  bind: Bind;
}) {
  const active = detail.integration.status === "active";
  const full = endpoints.length >= MAX_ENDPOINTS_PER_INTEGRATION;
  return (
    <SectionCard
      id="integration-outgoing-webhooks"
      title="Outgoing webhooks"
      description={
        <>
          CredentialTrack sends signed messages (ids and codes only, never names or e-mails) to the
          receiving system when the chosen events happen. Each endpoint has its own signing secret.
          At most {MAX_ENDPOINTS_PER_INTEGRATION} endpoints per integration. The receiver guide
          explains how to check the signature.
        </>
      }
    >
      {endpoints.length === 0 ? (
        <p className={muted}>No outgoing webhook endpoints yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {endpoints.map((endpoint) => (
            <li
              key={endpoint.id}
              className="flex flex-col gap-2 rounded-control border border-[var(--ui-border)] px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <code className="font-mono text-xs break-all text-[var(--ui-text)]">
                  {endpoint.url}
                </code>
                <span className="flex flex-wrap items-center gap-2">
                  <EndpointStatusBadge status={endpoint.status} reason={endpoint.disabledReason} />
                  <span className={small}>
                    {endpoint.eventTypes.length} event{endpoint.eventTypes.length === 1 ? "" : "s"}:{" "}
                    {endpoint.eventTypes.map((t) => OUTGOING_EVENTS[t]?.label ?? t).join(", ")}
                  </span>
                </span>
              </div>
              <Link
                href={webhookHref(slug, detail.integration.id, endpoint.id)}
                className="ui-btn ui-btn-secondary shrink-0 self-start sm:self-center"
                aria-label={`Manage endpoint ${endpoint.url}`}
              >
                Manage
              </Link>
            </li>
          ))}
        </ul>
      )}
      {active && !full && (
        <details className="rounded-control border border-[var(--ui-border)] px-4 py-3">
          <summary className="cursor-pointer text-sm font-medium text-[var(--ui-text)]">
            Add an endpoint
          </summary>
          <div className="mt-4">
            <EndpointForm
              action={bind(createWebhookEndpointAction)}
              events={eventOptions(detail.integration.scopes)}
              initial={{ url: "", eventTypes: ["webhook.ping"] }}
              submitLabel="Add endpoint"
              pendingLabel="Checking the address…"
              resetOnSuccess
            />
          </div>
        </details>
      )}
      {active && full && (
        <p className={small}>
          This integration has {MAX_ENDPOINTS_PER_INTEGRATION} endpoints, the maximum.
        </p>
      )}
      {!active && <p className={small}>Endpoints can be added while the integration is active.</p>}
    </SectionCard>
  );
}

const TASK_ERRORS: Record<string, string> = {
  cognito_throttled: "The credential service was busy.",
  cognito_unavailable: "The credential service did not answer.",
  cognito_access_denied: "The server is not allowed to delete the credential.",
  lease_expired: "An attempt did not finish in time.",
  cognito_no_answer: "The credential service did not answer.",
  record_failed: "The change could not be recorded.",
  recovery_error: "The last attempt failed.",
};

function CleanupTasks({ detail, bind }: { detail: IntegrationDetail; bind: Bind }) {
  return (
    <SectionCard
      id="integration-cleanup"
      title="Clean-up"
      description="Revoked or unused API credentials still to be removed from the credential service. They are already refused by CredentialTrack; this only tidies up. Attempts are retried automatically."
    >
      <ul className="flex flex-col gap-2">
        {detail.cleanupTasks.map((task) => (
          <li
            key={task.taskId}
            className="flex flex-wrap items-center gap-3 rounded-control border border-[var(--ui-border)] px-4 py-3 text-sm"
          >
            <span className="text-[var(--ui-text)]">
              {task.kind === "delete"
                ? "Remove a revoked credential"
                : "Check an unfinished credential"}
            </span>
            <Badge tone={task.state === "needs_attention" ? "danger" : "info"} dot>
              {task.state === "needs_attention" ? "Needs attention" : "Pending"}
            </Badge>
            <span className={small}>
              {task.attempts} attempt{task.attempts === 1 ? "" : "s"}
              {task.state === "open" && <> · next {formatTime(task.nextAttemptAt)}</>}
              {task.lastErrorCode && (
                <> · {TASK_ERRORS[task.lastErrorCode] ?? "The last attempt failed."}</>
              )}
            </span>
            {task.state === "needs_attention" && (
              <ActionForm
                action={bind(retryCleanupAction)}
                hidden={{ taskId: task.taskId }}
                label="Retry"
                pendingLabel="Retrying…"
              />
            )}
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

function Lifecycle({ detail, bind }: { detail: IntegrationDetail; bind: Bind }) {
  const active = detail.integration.status === "active";
  return (
    <SectionCard
      id="integration-lifecycle"
      title="Status and ownership"
      description="The integration acts with the permissions of one owner or admin, recorded in the audit log."
    >
      <ActionForm
        action={bind(setIntegrationStatusAction)}
        hidden={{ intent: active ? "disable" : "enable" }}
        label={active ? "Disable integration" : "Enable integration"}
        pendingLabel={active ? "Disabling…" : "Enabling…"}
        confirmText={
          active
            ? "Disable this integration? Its webhooks and API calls are refused until it is enabled again."
            : undefined
        }
      />

      <ActionForm
        action={bind(reassignIntegrationAction)}
        label="Change acting member"
        pendingLabel="Saving…"
      >
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium text-[var(--ui-text)]">Acts as</span>
          <select
            name="actingUserId"
            defaultValue={detail.integration.actingUserId}
            className="ui-input"
          >
            {detail.managers.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.name} ({m.role === "owner" ? "Owner" : "Admin"})
              </option>
            ))}
          </select>
        </label>
      </ActionForm>

      <div className="flex flex-col gap-2 border-t border-[var(--ui-border)] pt-4">
        <p className="text-sm font-medium text-[var(--ui-text)]">Archive integration</p>
        <p className={small}>
          Final: revokes every API credential and signing secret and stops all processing. It cannot
          be undone.
        </p>
        <ActionForm
          action={bind(archiveIntegrationAction)}
          label="Archive"
          pendingLabel="Archiving…"
          variant="danger"
        >
          <label className="flex flex-col gap-1.5 text-sm">
            <span className="text-[var(--ui-text-muted)]">
              Type <strong>archive</strong> to confirm
            </span>
            <input name="confirm" autoComplete="off" className="ui-input" />
          </label>
        </ActionForm>
      </div>
    </SectionCard>
  );
}
