import { Badge } from "@/components/badges";

/** Small shared pieces of the integrations pages (Stage 13.2). */
export function IntegrationStatusBadge({ status }: { status: "active" | "disabled" | "archived" }) {
  const tone = status === "active" ? "success" : status === "disabled" ? "warning" : "neutral";
  const label = status === "active" ? "Active" : status === "disabled" ? "Disabled" : "Archived";
  return (
    <Badge tone={tone} dot>
      {label}
    </Badge>
  );
}

export function NotConfiguredNotice() {
  return (
    <p
      role="note"
      className="rounded-control border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-200"
    >
      Integration credentials are not configured on this server, so API credentials and signing
      secrets cannot be issued right now. You can still create, change, disable and archive
      integrations and revoke existing credentials.
    </p>
  );
}

export function SectionCard({
  id,
  title,
  description,
  children,
}: {
  id: string;
  title: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="ui-card">
      <div className="border-b border-[var(--ui-border)] px-5 py-4 sm:px-6">
        <h3 id={id} className="font-semibold text-[var(--ui-text)]">
          {title}
        </h3>
        {description && <p className="mt-1 text-sm text-[var(--ui-text-muted)]">{description}</p>}
      </div>
      <div className="flex flex-col gap-4 px-5 py-5 sm:px-6">{children}</div>
    </section>
  );
}
