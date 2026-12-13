import { Badge } from "@/components/badges";
import type { MaterialStatus } from "@/server/db/schema";
import type { Material } from "@/server/training/materials";
import { ActionForm } from "./action-form";
import { archiveMaterialAction, updateMaterialAction } from "./actions";
import { EmptyState, Panel, PanelFooter } from "./detail-ui";
import {
  STATUS_LABELS,
  canOpen,
  fileTypeLabel,
  formatBytes,
  isVideoMaterial,
  rejectionMessage,
} from "./material-format";
import { MaterialUploader } from "./material-uploader";
import { MaterialVideo } from "./material-video";
import { Field, formatDate } from "./ui";

/**
 * Stage 9.6: a course's learning materials, for staff. Everyone with the page sees the list and
 * can open available/archived files; managers can edit, archive, replace and add. Nothing here
 * contains a storage key or a download link: "Open" goes to /org/{slug}/materials/{id}/open,
 * which checks access again and only then redirects to a short-lived link.
 */
const STATUS_TONES: Record<MaterialStatus, "success" | "neutral" | "info" | "warning" | "danger"> =
  {
    available: "success",
    archived: "neutral",
    pending_upload: "info",
    processing: "warning",
    rejected: "danger",
  };

const disclosure =
  "flex min-h-10 cursor-pointer list-none items-center gap-2 text-sm font-medium text-brand-700 dark:text-brand-300 [&::-webkit-details-marker]:hidden";

export function MaterialsSection({
  slug,
  courseId,
  materials,
  modules,
  moduleNames,
  canManage,
  courseArchived,
}: {
  slug: string;
  courseId: string;
  materials: Material[];
  modules: { id: string; name: string }[];
  moduleNames: ReadonlyMap<string, string>;
  canManage: boolean;
  courseArchived: boolean;
}) {
  return (
    <Panel
      id="materials"
      title="Learning materials"
      count={materials.length}
      description="Files learners can open: documents, images and MP4 videos."
    >
      {materials.length === 0 ? (
        <EmptyState icon="my-report" title="No materials yet">
          {canManage && !courseArchived
            ? "Add the course's first file below. Learners can open it once it has been checked."
            : "No learning materials have been added to this course yet."}
        </EmptyState>
      ) : (
        <ul className="divide-y divide-[var(--ui-border)]">
          {materials.map((m) => (
            <li key={m.id} className="flex flex-col gap-3 px-5 py-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium break-words text-[var(--ui-text)]">{m.title}</span>
                    <Badge tone={STATUS_TONES[m.status]} dot>
                      {STATUS_LABELS[m.status]}
                    </Badge>
                  </p>
                  <p className="mt-1 text-xs break-words text-[var(--ui-text-subtle)]">
                    {m.fileName} · {fileTypeLabel(m.mimeType)} · {formatBytes(m.sizeBytes)}
                    {m.moduleId && ` · Module: ${moduleNames.get(m.moduleId) ?? "—"}`}
                    {" · "}added{" "}
                    <time dateTime={m.createdAt.toISOString()} className="tabular-nums">
                      {formatDate(m.createdAt)}
                    </time>
                  </p>
                  {m.description && (
                    <p className="mt-1 text-sm break-words text-[var(--ui-text-muted)]">
                      {m.description}
                    </p>
                  )}
                  {m.status === "rejected" && (
                    <p className="mt-1 text-sm text-red-700 dark:text-red-300">
                      {rejectionMessage(m.rejectionReason)}
                    </p>
                  )}
                  {(m.status === "pending_upload" || m.status === "processing") && (
                    <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
                      Not available yet. Unfinished uploads are cleaned up after 30 minutes.
                    </p>
                  )}
                </div>
                {canOpen(m.status, true) && (
                  <a
                    href={`/org/${slug}/materials/${m.id}/open`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ui-btn ui-btn-secondary min-h-8 shrink-0 self-start px-2.5 text-xs"
                  >
                    {isVideoMaterial(m.mimeType) ? "Download" : "Open"}
                  </a>
                )}
              </div>
              {canOpen(m.status, true) && isVideoMaterial(m.mimeType) && (
                <MaterialVideo slug={slug} materialId={m.id} title={m.title} />
              )}
              {canManage &&
                (m.status === "available" ||
                  m.status === "archived" ||
                  m.status === "pending_upload") && (
                  <details className="group rounded-card border border-[var(--ui-border)]">
                    <summary className={`${disclosure} px-3`}>
                      <span
                        aria-hidden="true"
                        className="transition-transform group-open:rotate-90"
                      >
                        ›
                      </span>
                      Manage
                      <span className="sr-only"> {m.title}</span>
                    </summary>
                    <div className="flex flex-col gap-5 border-t border-[var(--ui-border)] px-3 py-4">
                      <ActionForm
                        action={updateMaterialAction.bind(null, slug, m.id)}
                        submitLabel="Save"
                        variant="brandSecondary"
                        feedback="panel"
                        className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end sm:[&>[role=status]]:col-span-2"
                      >
                        <div className="grid gap-3 sm:grid-cols-2">
                          <Field
                            appearance="ui"
                            label="Title"
                            name="title"
                            required
                            maxLength={200}
                            defaultValue={m.title}
                          />
                          <Field
                            appearance="ui"
                            label="Description"
                            name="description"
                            maxLength={2000}
                            defaultValue={m.description}
                            optional
                          />
                        </div>
                      </ActionForm>
                      {m.status === "available" && (
                        <>
                          <div className="flex flex-col gap-2 border-t border-[var(--ui-border)] pt-4">
                            <p className="text-sm font-medium text-[var(--ui-text)]">
                              Replace with a new version
                            </p>
                            <MaterialUploader
                              slug={slug}
                              mode={{ kind: "replace", materialId: m.id, currentTitle: m.title }}
                            />
                          </div>
                          <div className="flex flex-col gap-2 border-t border-[var(--ui-border)] pt-4 sm:flex-row sm:items-center sm:justify-between">
                            <p className="text-sm text-[var(--ui-text-muted)]">
                              Archiving hides this file from learners.
                            </p>
                            <ActionForm
                              action={archiveMaterialAction.bind(null, slug, m.id)}
                              submitLabel="Archive"
                              submitAriaLabel={`Archive ${m.title}`}
                              variant="brandDanger"
                              feedback="panel"
                              className="flex flex-col gap-2 sm:items-end"
                              confirm={{
                                title: "Archive this material?",
                                description: <p>Learners will no longer be able to open it.</p>,
                                confirmLabel: "Archive material",
                                pendingLabel: "Archiving…",
                              }}
                            />
                          </div>
                        </>
                      )}
                    </div>
                  </details>
                )}
            </li>
          ))}
        </ul>
      )}
      {canManage && !courseArchived && (
        <PanelFooter id="add-material" title="Add a material">
          <MaterialUploader slug={slug} mode={{ kind: "create", courseId, modules }} />
        </PanelFooter>
      )}
      {canManage && courseArchived && (
        <p className="border-t border-[var(--ui-border)] px-5 py-4 text-sm text-[var(--ui-text-muted)]">
          Unarchive this course to add materials.
        </p>
      )}
    </Panel>
  );
}
