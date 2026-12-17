import Link from "next/link";
import { Suspense } from "react";
import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getEvent, type EventDetail } from "@/server/integrations/events";
import { ServiceUnavailable, isServiceUnavailable } from "../../../../_training/certificate-ui";
import { OrgPageSkeleton } from "../../../../_training/org-skeleton";
import { orNotFound } from "../../../../_training/ui";
import { formatTime } from "../../format";
import { SectionCard } from "../../parts";
import {
  EVENT_STATUS,
  attemptsText,
  auditText,
  eventsPath,
  groupAttempts,
  missingName,
  outcomeOf,
  pausedText,
  replayState,
  resultText,
} from "../event-format";
import { BackLink, EventStatusBadge } from "../event-ui";
import { ReplayEvent } from "./replay-event";

export const metadata = { title: "Integration event" };

/** One inbound event with its attempts (Stage 13.6 Gate 3) and its replay (Gate 4). */
export default function EventPage({
  params,
}: PageProps<"/org/[slug]/settings/integrations/events/[eventId]">) {
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <Suspense fallback={<OrgPageSkeleton label="Loading event…" />}>
        <Event params={params} />
      </Suspense>
    </main>
  );
}

async function Event({ params }: { params: Promise<{ slug: string; eventId: string }> }) {
  const { slug, eventId } = await params;
  // Owners and admins only (integrations:manage); everyone else gets the access-denied page.
  const access = await requireOrgPermission(
    slug,
    "integrations:manage",
    `${eventsPath(slug)}/${eventId}`,
  );
  const s = access.org.slug;

  let event: EventDetail | null = null;
  try {
    // Another organization's event, an unknown id and an invalid id are all "not found".
    event = await orNotFound(getEvent(access, eventId));
  } catch (error) {
    if (!isServiceUnavailable(error)) throw error;
  }

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="settings" />
      {event ? (
        <Detail slug={s} event={event} />
      ) : (
        <>
          <BackLink href={eventsPath(s)}>Events</BackLink>
          <ServiceUnavailable what="Events" />
        </>
      )}
    </div>
  );
}

const small = "text-xs text-[var(--ui-text-subtle)]";
const link = "font-medium text-brand-700 hover:underline dark:text-brand-300";

function Detail({ slug, event: e }: { slug: string; event: EventDetail }) {
  const paused = pausedText(e);
  const result = resultText(e.result);

  return (
    <>
      <div>
        <BackLink href={eventsPath(slug)}>Events</BackLink>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h2 className="text-xl font-semibold tracking-tight break-words text-[var(--ui-text)]">
            {e.type}
          </h2>
          <EventStatusBadge status={e.status} />
        </div>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          {[EVENT_STATUS[e.status].meaning, e.reason, paused].filter(Boolean).join(" ")}
        </p>
      </div>

      <SectionCard id="event-summary" title="Summary">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Event ID" mono>
            {e.id}
          </Field>
          <Field label="Delivery ID" mono>
            {e.deliveryId}
          </Field>
          <Field label="Integration">
            <Link href={`/org/${slug}/settings/integrations/${e.integration.id}`} className={link}>
              {e.integration.name}
            </Link>
            {e.integration.status !== "active" && ` (${e.integration.status})`}
          </Field>
          <Field label="Attempts">{attemptsText(e)}</Field>
          <Field label="Received">{formatTime(e.receivedAt)}</Field>
          <Field label="Completed">{formatTime(e.completedAt)}</Field>
          <Field label="Last processing">{formatTime(e.lastProcessedAt)}</Field>
          <Field label="Next retry">{formatTime(e.nextRetryAt)}</Field>
        </dl>
      </SectionCard>

      {/* Always shown: it also holds the message after a replay. */}
      <SectionCard id="event-replay" title="Replay">
        <ReplayEvent
          slug={slug}
          eventId={e.id}
          replayCount={e.replayCount}
          state={replayState(e)}
        />
      </SectionCard>

      {e.request && (
        <SectionCard id="event-request" title="What was asked">
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Learner">
              {e.request.learner
                ? e.request.learner.name || "(no name)"
                : missingName(e.dataDeletedAt)}
            </Field>
            <Field label="Cohort">
              {e.request.cohort ? (
                <Link href={`/org/${slug}/cohorts/${e.request.cohort.id}`} className={link}>
                  {e.request.cohort.name}
                </Link>
              ) : (
                missingName(e.dataDeletedAt)
              )}
            </Field>
          </dl>
        </SectionCard>
      )}

      {result && (
        <SectionCard id="event-result" title="Result">
          <p className="text-sm text-[var(--ui-text)]">{result}</p>
        </SectionCard>
      )}

      <SectionCard id="event-attempts" title="Attempt history">
        {e.history.length === 0 && (
          <p className="text-sm text-[var(--ui-text-muted)]">There are no attempts to show.</p>
        )}
        {groupAttempts(e.history).map((g) => (
          <div key={g.replayNo} className="flex flex-col gap-2">
            <h4 className="text-sm font-medium text-[var(--ui-text)]">{g.title}</h4>
            <ul className="flex flex-col gap-2">
              {g.attempts.map((a) => {
                const outcome = outcomeOf(a);
                return (
                  <li
                    key={a.attemptNo}
                    className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-control border border-[var(--ui-border)] px-4 py-3 text-sm"
                  >
                    <span className="text-[var(--ui-text)]">Attempt {a.attemptNo}</span>
                    <Badge tone={outcome.tone} dot>
                      {outcome.label}
                    </Badge>
                    <span className={small}>
                      Started {formatTime(a.startedAt)}
                      {a.finishedAt && ` · finished ${formatTime(a.finishedAt)}`}
                    </span>
                    {a.reason && (
                      <span className="w-full text-[var(--ui-text-muted)]">{a.reason}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
        {e.moreHistory && (
          <p className={small}>Only the newest {e.history.length} attempts are shown.</p>
        )}
      </SectionCard>

      {e.audit.length > 0 && (
        <SectionCard id="event-audit" title="Audit">
          <ul className="flex flex-col gap-2 text-sm">
            {e.audit.map((a, i) => (
              <li key={i} className="flex flex-wrap items-baseline gap-x-3 text-[var(--ui-text)]">
                <span className="[overflow-wrap:anywhere]">{auditText(a)}</span>
                <span className={small}>{formatTime(a.at)}</span>
              </li>
            ))}
          </ul>
          {e.moreAudit && (
            <p className={small}>Only the newest {e.audit.length} entries are shown.</p>
          )}
        </SectionCard>
      )}
    </>
  );
}

function Field({
  label,
  mono = false,
  children,
}: {
  label: string;
  mono?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium text-[var(--ui-text-subtle)]">{label}</dt>
      <dd
        className={`mt-1 text-sm [overflow-wrap:anywhere] text-[var(--ui-text)] ${mono ? "font-mono" : ""}`}
      >
        {children}
      </dd>
    </div>
  );
}
