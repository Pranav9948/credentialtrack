import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getEnrollmentHourLedger } from "@/server/training/ledger";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { LedgerTable, LedgerTotalsSummary, RevokedTable } from "../../../_training/ledger-ui";
import { Badge, Section, orNotFound } from "../../../_training/ui";

export const metadata = { title: "Approved hours ledger" };

/**
 * One learner's approved-hours ledger (Stage 10.6). Staff only (enrollments:view, like the
 * learner progress page); read only. Revoked approvals stay visible but never count.
 */
export default function HoursLedgerPage({
  params,
}: PageProps<"/org/[slug]/enrollments/[enrollmentId]/hours">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading ledger…</p>}>
        <HoursLedger params={params} />
      </Suspense>
    </main>
  );
}

async function HoursLedger({
  params,
}: {
  params: Promise<{ slug: string; enrollmentId: string }>;
}) {
  const { slug, enrollmentId } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.hoursLedger,
    `/org/${slug}/enrollments/${enrollmentId}/hours`,
  );
  const l = await orNotFound(getEnrollmentHourLedger(access, enrollmentId));
  const s = access.org.slug;
  const learner = l.enrollment.learner;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="cohorts" />

      <div>
        <Link
          href={`/org/${s}/enrollments/${l.enrollment.id}/progress`}
          className="text-sm text-zinc-500 hover:underline"
        >
          ← Learner progress
        </Link>
        <h2 className="mt-1 text-xl font-semibold">
          Approved hours: {learner ? learner.name || "(no name)" : "(former member)"}{" "}
          <Badge>{l.enrollment.status}</Badge>
        </h2>
        <p className="text-sm text-zinc-500">
          {l.program.name} · {l.cohort.name}
        </p>
      </div>

      <Section title="Totals">
        <LedgerTotalsSummary totals={l.totals} />
      </Section>

      <Section title="Approved hours">
        <LedgerTable entries={l.entries} historyHref={(id) => `/org/${s}/hours/${id}/history`} />
      </Section>

      {/* Stage 10.6: revoked approvals, separate and never counted. */}
      <Section title="Revoked approvals">
        <RevokedTable entries={l.revoked} historyHref={(id) => `/org/${s}/hours/${id}/history`} />
      </Section>
    </div>
  );
}
