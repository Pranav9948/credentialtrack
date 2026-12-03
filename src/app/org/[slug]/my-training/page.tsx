import Link from "next/link";
import { Suspense } from "react";
import { OrgNav } from "@/components/org-nav";
import { requireOrgPermission } from "@/server/authz/org-access";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { listMyMaterials, type LearnerMaterial } from "@/server/training/materials";
import { getMyTrainingData } from "@/server/training/views";
import { fileTypeLabel, formatBytes } from "../_training/material-format";
import { HOUR_CATEGORY_LABELS, HOUR_CATEGORY_OPTIONS } from "../_training/hours-format";
import { inputClass } from "../_training/ui-classes";
import { ActionForm } from "../_training/action-form";
import { editHoursAction, logHoursAction, withdrawHoursAction } from "../_training/actions";
import { Badge, Field, Section, formatDate, formatMinutes, listClass } from "../_training/ui";

export const metadata = { title: "My training" };

export default function MyTrainingPage({ params }: PageProps<"/org/[slug]/my-training">) {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
      <Suspense fallback={<p className="text-zinc-500">Loading…</p>}>
        <MyTraining params={params} />
      </Suspense>
    </main>
  );
}

async function MyTraining({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  // records:view-own (learners). Everything shown is the caller's own data (service + RLS).
  const access = await requireOrgPermission(
    slug,
    TRAINING_PAGE_PERMISSIONS.myTraining,
    `/org/${slug}/my-training`,
  );
  const items = await getMyTrainingData(access);
  // Stage 9.6: only what RLS lets this learner see (app.learner_can_view_material). No links
  // or keys here - "Open" checks access again every time.
  const myMaterials = await listMyMaterials(access);
  const s = access.org.slug;
  const today = new Date().toISOString().slice(0, 10);

  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={s} name={access.org.name} role={access.role} current="my-training" />
      <p className="text-sm">
        <Link href={`/org/${s}/my-progress`} className="underline">
          See your progress toward each program&apos;s requirements →
        </Link>
      </p>

      {items.length === 0 && (
        <p className="text-sm text-zinc-500">You are not enrolled in any cohort yet.</p>
      )}

      <LearnerMaterials slug={s} materials={myMaterials} />

      {items.map((e) => (
        <Section
          key={e.id}
          title={`${e.program?.name ?? "Program"} — ${e.cohort?.name ?? "Cohort"}`}
        >
          <div className="text-sm text-zinc-600 dark:text-zinc-400">
            <p>
              Enrollment <Badge>{e.status}</Badge>
              {e.cohort && (
                <>
                  {" "}
                  · Cohort {e.cohort.startDate} → {e.cohort.endDate}{" "}
                  <Badge>{e.cohort.status}</Badge>
                </>
              )}
            </p>
            <p>
              Enrolled {formatDate(e.enrolledAt)}
              {e.completedAt && ` · completed ${formatDate(e.completedAt)}`}
              {e.withdrawnAt && ` · withdrawn ${formatDate(e.withdrawnAt)}`}
            </p>
            {e.hours && (
              <p className="font-medium text-zinc-900 dark:text-zinc-100">
                Approved: {formatMinutes(e.hours.totals.approvedMinutes)} · Pending:{" "}
                {formatMinutes(e.hours.totals.pendingMinutes)}
              </p>
            )}
          </div>

          {e.canLog && (
            <ActionForm
              action={logHoursAction.bind(null, s, e.id)}
              submitLabel="Log hours"
              className="flex flex-wrap items-end gap-3 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800"
            >
              <Field label="Date" name="activityDate" type="date" required defaultValue={today} />
              <Field label="Minutes" name="minutes" type="number" required min={1} max={720} />
              <Field label="What did you do?" name="description" required maxLength={1000} />
              <CategoryPicker />
              {e.reviewerOptions.length > 0 && (
                <label className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">
                    Reviewer <span className="text-zinc-500">(optional)</span>
                  </span>
                  <select name="reviewerUserId" defaultValue="" className={inputClass}>
                    <option value="">No preference</option>
                    {e.reviewerOptions.map((r) => (
                      <option key={r.userId} value={r.userId}>
                        {r.name || "Trainer"}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </ActionForm>
          )}

          {e.hours && e.hours.entries.length > 0 && (
            <ul className={listClass}>
              {e.hours.entries.map((h) => (
                <li key={h.id} className="flex flex-col gap-2 p-4 text-sm">
                  <p>
                    {h.activityDate} · {formatMinutes(h.minutes)} ·{" "}
                    {HOUR_CATEGORY_LABELS[h.category]} <Badge>{h.status}</Badge>{" "}
                    <Link href={`/org/${s}/my-hours/${h.id}`} className="text-xs underline">
                      History
                    </Link>
                  </p>
                  <p className="whitespace-pre-wrap text-zinc-600 dark:text-zinc-400">
                    {h.description}
                  </p>
                  {h.status === "submitted" && (
                    <p className="text-zinc-500">
                      Reviewer:{" "}
                      {e.reviewerOptions.find((r) => r.userId === h.assignedReviewerUserId)?.name ??
                        "Unassigned"}
                    </p>
                  )}
                  {h.reviewNote && (
                    <p className={h.status === "rejected" ? "text-red-700" : "text-zinc-500"}>
                      {h.status === "rejected" ? "Rejected: " : "Reviewer note: "}
                      {h.reviewNote}
                    </p>
                  )}
                  {h.status === "revoked" && (
                    <p className="text-red-700">
                      Approval revoked: {h.revocationReason} (these hours no longer count)
                    </p>
                  )}
                  {h.status === "submitted" && (
                    <div className="flex flex-wrap items-end gap-3">
                      <ActionForm
                        action={editHoursAction.bind(null, s, h.id)}
                        submitLabel="Save changes"
                        variant="subtle"
                        className="flex flex-wrap items-end gap-3"
                      >
                        <Field
                          label="Date"
                          name="activityDate"
                          type="date"
                          required
                          defaultValue={h.activityDate}
                        />
                        <Field
                          label="Minutes"
                          name="minutes"
                          type="number"
                          required
                          min={1}
                          max={720}
                          defaultValue={h.minutes}
                        />
                        <Field
                          label="Description"
                          name="description"
                          required
                          maxLength={1000}
                          defaultValue={h.description}
                        />
                        <CategoryPicker defaultValue={h.category} />
                      </ActionForm>
                      <ActionForm
                        action={withdrawHoursAction.bind(null, s, h.id)}
                        submitLabel="Withdraw"
                        variant="danger"
                        confirmText="Withdraw this entry? It will no longer be reviewed."
                      />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          {e.hours === null && (
            <p className="text-sm text-zinc-500">Hours for this enrollment are not available.</p>
          )}
        </Section>
      ))}
    </div>
  );
}

/** Stage 9.6: the learning materials this learner may open, grouped by program. */
function LearnerMaterials({ slug, materials }: { slug: string; materials: LearnerMaterial[] }) {
  const byProgram = new Map<string, { name: string; items: LearnerMaterial[] }>();
  for (const m of materials) {
    const group = byProgram.get(m.programId) ?? { name: m.programName, items: [] };
    group.items.push(m);
    byProgram.set(m.programId, group);
  }
  return (
    <Section title="Course materials">
      {materials.length === 0 ? (
        <p className="text-sm text-zinc-500">No materials are available to you yet.</p>
      ) : (
        [...byProgram.values()].map((group) => (
          <div key={group.name} className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">{group.name}</h3>
            <ul className={listClass}>
              {group.items.map((m) => (
                <li key={m.id} className="flex flex-wrap items-start justify-between gap-4 p-3">
                  <div>
                    <p className="font-medium">{m.title}</p>
                    <p className="text-xs text-zinc-500">
                      {m.fileName} · {fileTypeLabel(m.mimeType)} · {formatBytes(m.sizeBytes)}
                    </p>
                    {m.description && (
                      <p className="text-sm text-zinc-600 dark:text-zinc-400">{m.description}</p>
                    )}
                  </div>
                  <a
                    href={"/org/" + slug + "/materials/" + m.id + "/open"}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm underline"
                  >
                    Open
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </Section>
  );
}

/** Stage 10.2: the kind of training time (submitted entries only; default "Other"). */
function CategoryPicker({ defaultValue = "other" }: { defaultValue?: string }) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">Category</span>
      <select name="category" defaultValue={defaultValue} className={inputClass}>
        {HOUR_CATEGORY_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
