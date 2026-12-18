import Link from "next/link";
import { OrgNav } from "@/components/org-nav";
import type { PublicStatus } from "@/server/assistant/public-answer";
import { hasPermission, type MemberRole } from "@/server/authz/permissions";
import { AskForm } from "./ask-form";
import { DISABLED, NOT_SAVED, PRIVACY_NOTE } from "./format";

/**
 * Stage 14.6: the assistant page as each member sees it. Display only: page.tsx checks the
 * membership; the route and PostgreSQL check everything again for each question.
 */
export function AssistantView({
  slug,
  name,
  role,
  status,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  status: PublicStatus;
}) {
  const canSettle = hasPermission(role, "assistant:review");
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="assistant" />

      <div className="max-w-3xl">
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">
          Ask the assistant
        </h2>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          The assistant answers only from training material that staff have approved and that you
          are allowed to open, and it names its sources. It does not give medical advice and does
          not answer questions about certificates.
        </p>
      </div>

      {status.enabled ? (
        <div className="flex max-w-3xl flex-col gap-6">
          <section
            aria-labelledby="assistant-privacy"
            className="rounded-control border border-[var(--ui-border)] px-4 py-3 text-sm text-[var(--ui-text-muted)]"
          >
            <h3 id="assistant-privacy" className="font-semibold text-[var(--ui-text)]">
              Privacy
            </h3>
            <p className="mt-1">{PRIVACY_NOTE}</p>
            <p className="mt-1">{NOT_SAVED}</p>
          </section>
          <AskForm slug={slug} initial={status} />
        </div>
      ) : (
        <section aria-labelledby="assistant-off" className="ui-card max-w-3xl px-5 py-6 sm:px-6">
          <h3 id="assistant-off" className="font-semibold text-[var(--ui-text)]">
            {DISABLED}
          </h3>
          <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
            {canSettle
              ? "Owners and admins can turn it on. Approve the materials it may use first."
              : "Ask an owner or admin of your organization if you would like to use it."}
          </p>
          {canSettle && (
            <Link
              href={`/org/${slug}/assistant-materials`}
              className="ui-btn ui-btn-secondary mt-4"
            >
              Open the assistant settings
            </Link>
          )}
        </section>
      )}
    </div>
  );
}
