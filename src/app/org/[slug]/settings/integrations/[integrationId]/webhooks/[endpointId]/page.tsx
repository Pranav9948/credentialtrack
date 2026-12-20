import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { automationFeaturesEnabled } from "@/server/automation/features";
import { getIntegration } from "@/server/integrations/admin";
import { getIntegrationServices } from "@/server/integrations/config";
import {
  DELIVERY_LIST_LIMIT,
  OUTGOING_EVENTS,
  getWebhookEndpoint,
  type DeliveryInfo,
  type EndpointSecretInfo,
} from "@/server/integrations/webhook-endpoints";
import { OrgPageSkeleton } from "../../../../../_training/org-skeleton";
import { orNotFound } from "../../../../../_training/ui";
import { ActionForm } from "../../../action-form";
import { formatTime } from "../../../format";
import { IntegrationStatusBadge, NotConfiguredNotice, SectionCard } from "../../../parts";
import {
  issueEndpointSecretAction,
  replayWebhookDeliveryAction,
  revokeEndpointSecretAction,
  sendWebhookTestAction,
  setWebhookEndpointActiveAction,
  updateWebhookEndpointAction,
} from "../actions";
import { EndpointForm } from "../endpoint-form";
import {
  DeliveryStatusBadge,
  EndpointStatusBadge,
  deliveryErrorLabel,
  eventOptions,
} from "../parts";

export const metadata = { title: "Webhook endpoint" };

export default function WebhookEndpointPage({
  params,
}: PageProps<"/org/[slug]/settings/integrations/[integrationId]/webhooks/[endpointId]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading webhook endpoint…" />}>
        <Endpoint params={params} />
      </Suspense>
    </main>
  );
}

const muted = "text-sm text-[var(--ui-text-muted)]";
const small = "text-xs text-[var(--ui-text-subtle)]";

type Bound = <A extends unknown[], R>(
  fn: (slug: string, integrationId: string, endpointId: string, ...rest: A) => R,
) => (...rest: A) => R;

async function Endpoint({
  params,
}: {
  params: Promise<{ slug: string; integrationId: string; endpointId: string }>;
}) {
  const { slug, integrationId, endpointId } = await params;
  // Outgoing webhooks (Stage 15.8) do not exist while AUTOMATION_FEATURES is off.
  if (!automationFeaturesEnabled()) notFound();
  const access = await requireOrgPermission(
    slug,
    "integrations:manage",
    `/org/${slug}/settings/integrations/${integrationId}/webhooks/${endpointId}`,
  );
  // Another organization's or integration's endpoint (or an unknown id) is "not found".
  const integration = await orNotFound(getIntegration(access, integrationId));
  const detail = await orNotFound(getWebhookEndpoint(access, integrationId, endpointId));
  const configured = getIntegrationServices() !== null;
  const orgSlug = access.org.slug;
  const bind: Bound = <A extends unknown[], R>(
    fn: (slug: string, integrationId: string, endpointId: string, ...rest: A) => R,
  ) => fn.bind(null, orgSlug, integrationId, endpointId) as (...rest: A) => R;

  const { endpoint, secrets, deliveries } = detail;
  const live = secrets.filter((s) => s.status !== "revoked");
  const hasActiveSecret = live.some((s) => s.status === "active");
  const integrationActive = integration.integration.status === "active";
  const canPing =
    integrationActive &&
    endpoint.status === "active" &&
    endpoint.eventTypes.includes("webhook.ping") &&
    hasActiveSecret;
  const integrationHref = `/org/${orgSlug}/settings/integrations/${integrationId}`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={orgSlug} name={access.org.name} role={access.role} current="settings" />

      <div className="min-w-0">
        <Link
          href={integrationHref}
          className="text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
        >
          ← {integration.integration.name}
        </Link>
        <h2 className="mt-2 text-xl font-semibold tracking-tight text-[var(--ui-text)]">
          Outgoing webhook endpoint
        </h2>
        <p className="mt-1 font-mono text-sm break-all text-[var(--ui-text)]">{endpoint.url}</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <EndpointStatusBadge status={endpoint.status} reason={endpoint.disabledReason} />
          {!integrationActive && <IntegrationStatusBadge status={integration.integration.status} />}
          <span className={small}>
            Created {formatTime(endpoint.createdAt)}
            {endpoint.consecutiveFailures > 0 && (
              <> · {endpoint.consecutiveFailures} failed deliveries in a row</>
            )}
          </span>
        </div>
      </div>

      {!configured && <NotConfiguredNotice />}

      <SectionCard
        id="endpoint-details"
        title="Address and events"
        description="Changing the address cancels deliveries still waiting for the old address (they can be sent again). The address is checked again on every save."
      >
        <EndpointForm
          action={bind(updateWebhookEndpointAction)}
          events={eventOptions(integration.integration.scopes)}
          initial={{ url: endpoint.url, eventTypes: endpoint.eventTypes }}
          submitLabel="Save changes"
          pendingLabel="Checking the address…"
        />
      </SectionCard>

      <Secrets secrets={secrets} configured={configured} bind={bind} />

      <SectionCard
        id="endpoint-test"
        title="Send a test"
        description="Queues one webhook.ping message (at most 5 per hour). It is sent by the delivery service and appears in the log below."
      >
        <ActionForm
          action={bind(sendWebhookTestAction)}
          label="Send test"
          pendingLabel="Queuing…"
          available={canPing}
        />
        {!canPing && (
          <p className={small}>
            {!hasActiveSecret
              ? "Create a signing secret first."
              : !endpoint.eventTypes.includes("webhook.ping")
                ? "Add the Test event under Address and events to send tests."
                : "The endpoint and its integration must be active."}
          </p>
        )}
      </SectionCard>

      <SectionCard
        id="endpoint-status"
        title="Status"
        description="A disabled endpoint receives nothing; deliveries wait (up to 72 hours) and are sent when it is enabled again. CredentialTrack disables an endpoint by itself after 5 failed deliveries in a row or a 410 Gone answer."
      >
        <ActionForm
          action={bind(setWebhookEndpointActiveAction)}
          hidden={{ intent: endpoint.status === "active" ? "disable" : "enable" }}
          label={endpoint.status === "active" ? "Disable endpoint" : "Enable endpoint"}
          pendingLabel={endpoint.status === "active" ? "Disabling…" : "Enabling…"}
          confirmText={
            endpoint.status === "active"
              ? "Disable this endpoint? Nothing is sent to it until it is enabled again."
              : undefined
          }
        />
      </SectionCard>

      <Deliveries deliveries={deliveries} bind={bind} />
    </div>
  );
}

function Secrets({
  secrets,
  configured,
  bind,
}: {
  secrets: EndpointSecretInfo[];
  configured: boolean;
  bind: Bound;
}) {
  const live = secrets.filter((s) => s.status !== "revoked");
  const hasActive = live.some((s) => s.status === "active");
  return (
    <SectionCard
      id="endpoint-secrets"
      title="Signing secret"
      description="Every request carries an X-CT-Signature made with this secret. Nothing is sent before a secret exists. After a rotation both secrets sign for 7 days. A secret is shown once, when it is created."
    >
      {secrets.length === 0 ? (
        <p className={muted}>No signing secret yet. Nothing is sent to this endpoint.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {secrets.map((secret) => (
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
                  <> · stops signing {formatTime(secret.retireAt)}</>
                )}
                {secret.status === "revoked" && <> · revoked {formatTime(secret.revokedAt)}</>}
              </span>
              {secret.status !== "revoked" && (
                <ActionForm
                  action={bind(revokeEndpointSecretAction)}
                  hidden={{ secretId: secret.secretId }}
                  label="Revoke"
                  pendingLabel="Revoking…"
                  variant="danger"
                  confirmText="Revoke this signing secret? It stops signing requests at once."
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {/* Always rendered: after a rotation it still shows the new secret (see ActionForm). */}
      <ActionForm
        action={bind(issueEndpointSecretAction)}
        label={hasActive ? "Rotate signing secret" : "Create signing secret"}
        pendingLabel="Creating…"
        variant="primary"
        available={configured && live.length < 2}
      />
      {live.length >= 2 && (
        <p className={small}>
          Two signing secrets exist already. Revoke one before creating another.
        </p>
      )}
    </SectionCard>
  );
}

function Deliveries({ deliveries, bind }: { deliveries: DeliveryInfo[]; bind: Bound }) {
  return (
    <SectionCard
      id="endpoint-deliveries"
      title="Delivery log"
      description={`The latest ${DELIVERY_LIST_LIMIT} deliveries: status and codes only, never the message itself. Up to 8 tries over about 45 hours. A failed delivery can be sent again (same delivery ID, at most 5 times).`}
    >
      {deliveries.length === 0 ? (
        <p className={muted}>No deliveries yet.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {deliveries.map((d) => (
            <li
              key={d.id}
              className="flex flex-col gap-2 rounded-control border border-[var(--ui-border)] px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex min-w-0 flex-col gap-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-[var(--ui-text)]">
                    {OUTGOING_EVENTS[d.eventType]?.label ?? d.eventType}
                  </span>
                  <DeliveryStatusBadge status={d.status} />
                </span>
                <span className={small}>
                  {formatTime(d.createdAt)} · try {d.attempts} of {d.maxAttempts}
                  {d.replayCount > 0 && <> · sent again {d.replayCount}×</>}
                  {d.lastHttpStatus !== null && <> · HTTP {d.lastHttpStatus}</>}
                  {d.lastErrorCode && <> · {deliveryErrorLabel(d.lastErrorCode)}</>}
                  {d.status === "retrying" && <> · next try {formatTime(d.nextAttemptAt)}</>}
                </span>
                <span className={small}>
                  Delivery ID <code className="font-mono break-all">{d.id}</code>
                </span>
              </div>
              {(d.status === "failed" || d.status === "dead_lettered") && d.replayCount < 5 && (
                <ActionForm
                  action={bind(replayWebhookDeliveryAction)}
                  hidden={{ deliveryId: d.id }}
                  label="Send again"
                  pendingLabel="Queuing…"
                />
              )}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
