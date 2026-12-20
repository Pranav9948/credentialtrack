import Link from "next/link";
import { Suspense } from "react";
import { PageHeader, PageSkeleton } from "@/components/page-header";
import { requireUserSession } from "@/server/auth/current-user";
import { CreateOrgForm } from "./create-org-form";

export const metadata = { title: "Create organization" };

const NEXT_STEPS = [
  {
    title: "You become the owner",
    text: "Owners manage settings, people and other owners.",
  },
  {
    title: "Invite your team",
    text: "Add admins, coordinators, assessors and learners by e-mail. They accept after signing in.",
  },
  {
    title: "Build your training",
    text: "Create programs, courses and cohorts, then enroll learners.",
  },
];

export default function NewOrganizationPage() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
      <div className="flex flex-col gap-8">
        <div className="flex flex-col gap-4">
          <Link
            href="/orgs"
            className="self-start text-sm font-medium text-[var(--ui-text-muted)] hover:text-[var(--ui-text)] hover:underline"
          >
            ← Organizations
          </Link>
          <PageHeader
            eyebrow="New organization"
            title="Create an organization"
            description="For example, a training provider or a hospital education team. Each organization keeps its own people, training records and certificates."
          />
        </div>

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] lg:items-start">
          <section aria-labelledby="org-details-title" className="ui-card p-5 sm:p-7">
            <h2 id="org-details-title" className="mb-5 text-lg font-semibold text-[var(--ui-text)]">
              Organization details
            </h2>
            <Suspense fallback={<PageSkeleton blocks={["h-64"]} />}>
              <Gate />
            </Suspense>
          </section>

          <aside
            aria-labelledby="next-steps-title"
            className="rounded-card border border-[var(--ui-border)] bg-[var(--ui-surface-muted)] p-5 sm:p-6"
          >
            <h2 id="next-steps-title" className="text-base font-semibold text-[var(--ui-text)]">
              What happens next
            </h2>
            <ol className="mt-4 flex flex-col gap-4">
              {NEXT_STEPS.map((step, i) => (
                <li key={step.title} className="flex gap-3">
                  <span
                    aria-hidden="true"
                    className="flex size-7 shrink-0 items-center justify-center rounded-full bg-brand-700 text-xs font-semibold text-white tabular-nums dark:bg-brand-300 dark:text-brand-950"
                  >
                    {i + 1}
                  </span>
                  <div className="flex flex-col gap-0.5">
                    <p className="text-sm font-medium text-[var(--ui-text)]">{step.title}</p>
                    <p className="text-sm text-[var(--ui-text-muted)]">{step.text}</p>
                  </div>
                </li>
              ))}
            </ol>
          </aside>
        </div>
      </div>
    </main>
  );
}

async function Gate() {
  await requireUserSession("/orgs/new");
  return <CreateOrgForm />;
}
