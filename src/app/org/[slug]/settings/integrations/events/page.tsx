import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import {
  EVENT_PAGE_SIZES,
  listEvents,
  parseEventQuery,
  type EventIntegration,
  type EventList,
  type EventQuery,
} from "@/server/integrations/events";
import { ServiceUnavailable, isServiceUnavailable } from "../../../_training/certificate-ui";
import { OrgPageSkeleton } from "../../../_training/org-skeleton";
import { EVENT_OPTIONS } from "../catalogue";
import {
  STATUS_OPTIONS,
  eventRangeText,
  eventsHref,
  eventsPath,
  hasEventFilters,
} from "./event-format";
import { BackLink, EventTable } from "./event-ui";

export const metadata = { title: "Integration events" };

/**
 * Inbound webhook events (Stage 13.6 Gate 3), read-only. Filtering and paging happen in the
 * event service, which checks the role again in the database. The filters are a plain GET form,
 * so every view has its own address.
 */
export default function EventsPage({
  params,
  searchParams,
}: PageProps<"/org/[slug]/settings/integrations/events">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading events…" />}>
        <Events params={params} searchParams={searchParams} />
      </Suspense>
    </main>
  );
}

async function Events({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { slug } = await params;
  // Owners and admins only (integrations:manage); everyone else gets the access-denied page.
  const access = await requireOrgPermission(slug, "integrations:manage", eventsPath(slug));
  const { query, invalid } = parseEventQuery(await searchParams);
  const s = access.org.slug;

  let data: EventList | null = null;
  try {
    data = await listEvents(access, query);
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
  }

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="settings" />

      <div>
        <BackLink href={`/org/${s}/settings/integrations`}>Integrations</BackLink>
        <h2 className="mt-2 text-xl font-semibold tracking-tight text-[var(--ui-text)]">Events</h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          Webhook events that connected systems sent to this organization, newest first. Times are
          in UTC.
        </p>
      </div>

      {data ? (
        <Results
          slug={s}
          // An unknown integration was not applied: do not repeat it in the links.
          query={data.integrationIgnored ? { ...query, integration: undefined } : query}
          messages={[
            ...Object.values(invalid),
            ...(data.integrationIgnored ? ["Unknown integration."] : []),
          ]}
          data={data}
        />
      ) : (
        <ServiceUnavailable what="Events" />
      )}
    </div>
  );
}

function Results({
  slug,
  query,
  messages,
  data,
}: {
  slug: string;
  query: EventQuery;
  messages: string[];
  data: EventList;
}) {
  const filtered = hasEventFilters(query);
  const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
  return (
    <>
      {messages.length > 0 && (
        <div
          role="alert"
          className="rounded-control border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-100"
        >
          <p className="font-medium">Some filters were not valid and were ignored:</p>
          <ul className="mt-1 list-disc pl-5">
            {messages.map((m) => (
              <li key={m}>{m}</li>
            ))}
          </ul>
        </div>
      )}

      <Filters
        // A new key for every address, so the fields always show the filters in use.
        key={eventsHref(slug, query)}
        slug={slug}
        query={query}
        integrations={data.integrations}
        canReset={filtered || messages.length > 0}
      />

      <section aria-labelledby="events-title" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 id="events-title" className="text-lg font-semibold text-[var(--ui-text)]">
            {filtered ? "Matching events" : "All events"}
          </h3>
          <p className="text-sm text-[var(--ui-text-subtle)]" aria-live="polite">
            {eventRangeText(data)}
          </p>
        </div>

        {data.limited && (
          <p role="note" className="text-sm text-[var(--ui-text-muted)]">
            There are older events that this list does not reach. Use the filters to find them.
          </p>
        )}

        {data.items.length === 0 ? (
          <div className="ui-card flex flex-col items-center gap-3 border-dashed px-6 py-14 text-center text-sm text-[var(--ui-text-muted)]">
            {filtered ? (
              <>
                <p>No events match these filters.</p>
                <Link href={eventsPath(slug)} className="ui-btn ui-btn-secondary text-sm">
                  Clear filters
                </Link>
              </>
            ) : (
              <p>No events yet. Events appear here when a connected system sends a webhook.</p>
            )}
          </div>
        ) : (
          <EventTable slug={slug} items={data.items} />
        )}

        {pages > 1 && (
          <nav aria-label="Pages" className="flex flex-wrap items-center gap-2 text-sm">
            {data.page > 1 && (
              <Link
                href={eventsHref(slug, { ...query, page: data.page - 1 })}
                className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm"
              >
                ← Previous
              </Link>
            )}
            <span className="px-2 text-[var(--ui-text-subtle)] tabular-nums">
              Page {data.page} of {pages}
            </span>
            {data.page < pages && (
              <Link
                href={eventsHref(slug, { ...query, page: data.page + 1 })}
                className="ui-btn ui-btn-secondary min-h-9 px-3 text-sm"
              >
                Next →
              </Link>
            )}
          </nav>
        )}
      </section>
    </>
  );
}

const label = "flex min-w-0 flex-col gap-1.5 text-xs font-medium text-[var(--ui-text-subtle)]";
const input = "ui-input w-full py-1.5";

function Filters({
  slug,
  query,
  integrations,
  canReset,
}: {
  slug: string;
  query: EventQuery;
  integrations: EventIntegration[];
  canReset: boolean;
}) {
  return (
    <form
      method="get"
      action={eventsPath(slug)}
      role="search"
      aria-label="Filter events"
      className="ui-card flex flex-col gap-4 p-4 sm:p-5"
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <label className={label}>
          Status
          <select name="status" defaultValue={query.status} className={input}>
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Integration
          <select
            name="integration"
            defaultValue={query.integration?.toLowerCase() ?? ""}
            className={input}
          >
            <option value="">All integrations</option>
            {integrations.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
                {i.status === "active" ? "" : ` (${i.status})`}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Event type
          <select name="type" defaultValue={query.type ?? ""} className={input}>
            <option value="">All types</option>
            {EVENT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Received from
          <input name="from" type="date" defaultValue={query.from ?? ""} className={input} />
        </label>
        <label className={label}>
          Received to
          <input name="to" type="date" defaultValue={query.to ?? ""} className={input} />
        </label>
        <label className={label}>
          Per page
          <select name="pageSize" defaultValue={String(query.pageSize)} className={input}>
            {EVENT_PAGE_SIZES.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="text-xs text-[var(--ui-text-subtle)]">
        Dates are calendar days in UTC and include both ends.
      </p>
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--ui-border)] pt-4">
        <button type="submit" className="ui-btn ui-btn-primary min-h-10 text-sm">
          Apply filters
        </button>
        {canReset && (
          <Link href={eventsPath(slug)} className="ui-btn ui-btn-ghost min-h-10 text-sm">
            Reset filters
          </Link>
        )}
      </div>
    </form>
  );
}
