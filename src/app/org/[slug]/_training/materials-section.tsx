import type { Material } from "@/server/training/materials";
import { ActionForm } from "./action-form";
import { archiveMaterialAction, updateMaterialAction } from "./actions";
import {
  STATUS_LABELS,
  canOpen,
  fileTypeLabel,
  formatBytes,
  rejectionMessage,
} from "./material-format";
import { MaterialUploader } from "./material-uploader";
import { Badge, Field, Section, listClass } from "./ui";

/**
 * Stage 9.6: a course's learning materials, for staff. Everyone with the page sees the list and
 * can open available/archived files; managers can edit, archive, replace and add. Nothing here
 * contains a storage key or a download link: "Open" goes to /org/{slug}/materials/{id}/open,
 * which checks access again and only then redirects to a short-lived link.
 */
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
    <Section title="Materials">
      {materials.length === 0 ? (
        <p className="text-sm text-zinc-500">No materials yet.</p>
      ) : (
        <ul className={listClass}>
          {materials.map((m) => (
            <li key={m.id} className="flex flex-col gap-2 p-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <p>
                    <span className="font-medium">{m.title}</span>{" "}
                    <Badge>{STATUS_LABELS[m.status]}</Badge>
                  </p>
                  <p className="text-xs text-zinc-500">
                    {m.fileName} · {fileTypeLabel(m.mimeType)} · {formatBytes(m.sizeBytes)}
                    {m.moduleId && ` · Module: ${moduleNames.get(m.moduleId) ?? "—"}`}
                    {" · "}added {m.createdAt.toISOString().slice(0, 10)}
                  </p>
                  {m.description && (
                    <p className="text-sm text-zinc-600 dark:text-zinc-400">{m.description}</p>
                  )}
                  {m.status === "rejected" && (
                    <p className="text-sm text-red-700">{rejectionMessage(m.rejectionReason)}</p>
                  )}
                  {(m.status === "pending_upload" || m.status === "processing") && (
                    <p className="text-sm text-zinc-500">
                      Not available yet. Unfinished uploads are cleaned up after 30 minutes.
                    </p>
                  )}
                </div>
                {canOpen(m.status, true) && (
                  <a
                    href={`/org/${slug}/materials/${m.id}/open`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-sm underline"
                  >
                    Open
                  </a>
                )}
              </div>
              {canManage &&
                (m.status === "available" ||
                  m.status === "archived" ||
                  m.status === "pending_upload") && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-zinc-500">Manage</summary>
                    <div className="mt-2 flex flex-col gap-4">
                      <ActionForm
                        action={updateMaterialAction.bind(null, slug, m.id)}
                        submitLabel="Save"
                        variant="subtle"
                        className="flex flex-wrap items-end gap-3"
                      >
                        <Field
                          label="Title"
                          name="title"
                          required
                          maxLength={200}
                          defaultValue={m.title}
                        />
                        <Field
                          label="Description"
                          name="description"
                          maxLength={2000}
                          defaultValue={m.description}
                          optional
                        />
                      </ActionForm>
                      {m.status === "available" && (
                        <>
                          <ActionForm
                            action={archiveMaterialAction.bind(null, slug, m.id)}
                            submitLabel="Archive"
                            variant="danger"
                            confirmText="Archive this material? Learners will no longer be able to open it."
                          />
                          <div>
                            <p className="mb-2 font-medium">Replace with a new version</p>
                            <MaterialUploader
                              slug={slug}
                              mode={{ kind: "replace", materialId: m.id, currentTitle: m.title }}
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
        <details className="text-sm" open={materials.length === 0}>
          <summary className="cursor-pointer font-medium">Add a material</summary>
          <div className="mt-3">
            <MaterialUploader slug={slug} mode={{ kind: "create", courseId, modules }} />
          </div>
        </details>
      )}
      {canManage && courseArchived && (
        <p className="text-sm text-zinc-500">Unarchive this course to add materials.</p>
      )}
    </Section>
  );
}
