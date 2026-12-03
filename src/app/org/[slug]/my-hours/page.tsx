import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { getMyHourLedgers } from "@/server/training/ledger";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { LedgerTable, LedgerTotalsSummary, RevokedTable } from "../_training/ledger-ui";
import { Badge, Section } from "../_training/ui";

export const metadata = { title: "My approved hours" };

/**
 * The learner's own approved-hours ledger (Stage 10.6). Learners only (records:view-own);
 * everything shown is the caller's own data. Read only.
 */
export default function MyApprovedHoursPage({ params }: PageProps<"/org/[slug]/my-hours">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading your hours…</p>}>
        <MyApprovedHours params={params} />
      </Suspense>
    </main>
  );
}

async function MyApprovedHours({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myApprovedHours,
    `/org/${slug}/my-hours`,
  );
  const ledgers = await getMyHourLedgers(access);
  const s = access.org.slug;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-hours" />
      <p className="text-sm text-zinc-600 dark:text-zinc-400">
        Your approved training hours, in date order. Only approved hours count toward your progress;
        if an approval is taken back, the entry stays here marked as revoked. To log hours, go to{" "}
        <Link href={`/org/${s}/my-training`} className="underline">
          My training
        </Link>
        .
      </p>

      {ledgers.length === 0 && (
        <p className="text-sm text-zinc-500">You are not enrolled in any cohort yet.</p>
      )}

      {ledgers.map((l) => (
        <Section
          key={l.enrollmentId}
          title={`${l.program?.name ?? "Program"} — ${l.cohort?.name ?? "Cohort"}`}
        >
          <p className="text-sm">
            Enrollment <Badge>{l.status}</Badge>
          </p>
          {l.available ? (
            <>
              <LedgerTotalsSummary totals={l.totals} />
              <LedgerTable
                entries={l.entries}
                noReviewerLabel="(former staff member)"
                historyHref={(id) => `/org/${s}/my-hours/${id}`}
              />
              {/* Stage 10.6: revoked approvals, separate and never counted. */}
              <h3 className="mt-2 text-sm font-semibold">Revoked approvals</h3>
              <RevokedTable
                entries={l.revoked}
                noPersonLabel="(former staff member)"
                historyHref={(id) => `/org/${s}/my-hours/${id}`}
              />
            </>
          ) : (
            <p className="text-sm text-zinc-500">Hours for this enrollment are not available.</p>
          )}
        </Section>
      ))}
    </div>
  );
}
