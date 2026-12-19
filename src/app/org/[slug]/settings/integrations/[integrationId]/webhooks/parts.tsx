import { Badge } from "@/components/badges";
import type {
  DeliveryStatus,
  DisabledReason,
  EndpointStatus,
} from "@/server/integrations/webhook-endpoints";
import { OUTGOING_EVENTS } from "@/server/integrations/webhook-endpoints";
import type { EventOption } from "./endpoint-form";

/** Shared pieces of the outgoing webhook pages (Stage 15.8). Server components only. */

export const webhookHref = (slug: string, integrationId: string, endpointId: string) =>
  `/org/${slug}/settings/integrations/${integrationId}/webhooks/${endpointId}`;

/** The event checkboxes: every catalogue event, marked when the integration lacks its scope. */
export function eventOptions(scopes: readonly string[]): EventOption[] {
  return Object.entries(OUTGOING_EVENTS).map(([value, info]) => ({
    value,
    label: info.label,
    missingScope: info.scope && !scopes.includes(info.scope) ? info.scope : null,
  }));
}

const DISABLED_REASON: Record<DisabledReason, string> = {
  by_admin: "disabled by an admin",
  gone: "the receiver answered 410 Gone",
  too_many_failures: "disabled after 5 failed deliveries in a row",
};

export function EndpointStatusBadge({
  status,
  reason,
}: {
  status: EndpointStatus;
  reason: DisabledReason | null;
}) {
  if (status === "active") {
    return (
      <Badge tone="success" dot>
        Active
      </Badge>
    );
  }
  return (
    <Badge tone={reason === "by_admin" ? "neutral" : "danger"} dot>
      Disabled{reason ? ` – ${DISABLED_REASON[reason]}` : ""}
    </Badge>
  );
}

const DELIVERY: Record<
  DeliveryStatus,
  { label: string; tone: "success" | "info" | "warning" | "danger" | "neutral" }
> = {
  pending: { label: "Waiting", tone: "info" },
  sending: { label: "Sending", tone: "info" },
  retrying: { label: "Retrying", tone: "warning" },
  succeeded: { label: "Delivered", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  dead_lettered: { label: "Gave up", tone: "danger" },
};

export function DeliveryStatusBadge({ status }: { status: DeliveryStatus }) {
  const d = DELIVERY[status];
  return (
    <Badge tone={d.tone} dot>
      {d.label}
    </Badge>
  );
}

/** Error codes of the delivery log (0060: claim, automation_record_delivery_result, B7). */
const DELIVERY_ERRORS: Record<string, string> = {
  timeout: "No answer within 10 seconds",
  network_error: "Network error",
  dns_error: "Host name not found",
  tls_error: "TLS (certificate) problem",
  connection_refused: "Connection refused",
  response_too_large: "Answer too large",
  address_refused: "Address refused (private or reserved network)",
  redirect_refused: "The receiver answered with a redirect (not followed)",
  gone: "The receiver answered 410 Gone",
  endpoint_changed: "Cancelled: the address was changed",
  integration_archived: "Cancelled: the integration was archived",
  expired: "Not sent within 72 hours",
  lease_expired: "The sender did not report back in time",
  not_allowed: "No longer allowed for this integration",
};

/** A readable text for a delivery error code (http_503 -> "The receiver answered HTTP 503"). */
export function deliveryErrorLabel(code: string): string {
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `The receiver answered HTTP ${http[1]}`;
  return DELIVERY_ERRORS[code] ?? "Delivery failed";
}
