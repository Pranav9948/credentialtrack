import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { hasPermission } from "@/server/authz/permissions";
import { listPrograms } from "@/server/training/programs";
import { listMyTrainerCohorts } from "@/server/training/trainers";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { ActionForm } from "../_training/action-form";
import { createProgramAction } from "../_training/actions";
import { Badge, Field, Section, listClass } from "../_training/ui";

export const metadata = { title: "Programs" };

export default function ProgramsPage({ params }: PageProps<"/org/[slug]/programs">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <Programs params={params} />
      </Suspense>
    </main>
  );
}

async function Programs({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.programs,
    `/org/${slug}/programs`,
  );
  const [programs, myCohorts] = await Promise.all([
    listPrograms(access, "all"),
    listMyTrainerCohorts(access),
  ]);
  const canManage = hasPermission(access.role, "programs:manage");
  const base = `/org/${access.org.slug}`;

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={access.org.slug} name={access.org.name} role={access.role} current="programs" />

      {myCohorts.length > 0 && (
        <Section title="My cohorts (trainer)">
          <ul className={listClass}>
            {myCohorts.map((m) => (
              <li
                key={m.assignmentId}
                className="flex items-center justify-between gap-4 p-3 text-sm"
              >
                <Link href={`${base}/cohorts/${m.cohort.id}`} className="hover:underline">
                  <span className="font-medium">{m.program.name}</span> — {m.cohort.name}{" "}
                  <span className="text-zinc-500">
                    ({m.cohort.startDate} → {m.cohort.endDate})
                  </span>
                </Link>
                <span className="flex items-center gap-3">
                  <Badge>{m.cohort.status}</Badge>
                  <Link href={`${base}/cohorts/${m.cohort.id}/hours`} className="underline">
                    Review hours
                  </Link>
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Programs">
        {programs.length === 0 ? (
          <p className="text-sm text-zinc-500">No programs yet.</p>
        ) : (
          <ul className={listClass}>
            {programs.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-4 p-4">
                <div>
                  <Link href={`${base}/programs/${p.id}`} className="font-medium hover:underline">
                    {p.name}
                  </Link>
                  {p.code && <span className="ml-2 text-sm text-zinc-500">{p.code}</span>}
                  {p.description && (
                    <p className="text-sm text-zinc-600 dark:text-zinc-400">{p.description}</p>
                  )}
                </div>
                <Badge>{p.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {canManage && (
        <Section title="New program">
          <ActionForm
            action={createProgramAction.bind(null, access.org.slug)}
            submitLabel="Create program"
            className="flex max-w-md flex-col gap-3"
          >
            <Field label="Name" name="name" required maxLength={200} />
            <Field label="Code" name="code" maxLength={50} optional />
            <Field
              label="Description"
              name="description"
              type="textarea"
              maxLength={2000}
              optional
            />
          </ActionForm>
        </Section>
      )}
    </div>
  );
}
