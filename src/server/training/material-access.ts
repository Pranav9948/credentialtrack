import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import { auditEvents, materials, type MemberRole } from "@/server/db/schema";
import { UnavailableError } from "@/server/errors";
import { getFileStorage } from "@/server/storage/config";
import type { DownloadLink, FileStorage } from "@/server/storage/file-storage";
import { isStorageKey } from "@/server/storage/keys";
import { dbContext, type OrgActor } from "./common";

/**
 * Opening a material (Stage 9.5). Checked again on EVERY open - a link handed out earlier is
 * never proof of access now:
 *
 *   1. the row must be visible to the caller under RLS (staff: the organization's materials;
 *      learners: only through app.learner_can_view_material - available, program/course/module
 *      active, ACTIVE or COMPLETED enrollment, current membership)
 *   2. its status must be openable: staff "available" or "archived"; learners "available"
 *   3. app.material_storage_key() must return the key (the same database check once more)
 *   4. only then a 5-minute download link is created (local signed token / CloudFront signed URL)
 *
 * Every outcome is audited in the caller's organization (material.accessed /
 * material.access_denied) - never the link, the key or file contents. A refusal looks the same
 * whether the material does not exist, belongs to another organization or is not open to the
 * caller ("not found"). Files are always offered as downloads (Content-Disposition: attachment).
 */
const STAFF: readonly MemberRole[] = ["owner", "admin", "coordinator", "assessor"];

export type OpenResult = { ok: true; link: DownloadLink } | { ok: false };

export async function openMaterial(
  actor: OrgActor & { role: MemberRole },
  materialId: string,
  storageOverride?: FileStorage | null,
): Promise<OpenResult> {
  const storage = storageOverride === undefined ? getFileStorage() : storageOverride;
  if (!storage) throw new UnavailableError("Files are not available right now.");

  return withDbContext(dbContext(actor), async (tx) => {
    const deny = async (): Promise<OpenResult> => {
      await tx.insert(auditEvents).values({
        organizationId: actor.org.id,
        actorUserId: actor.user.id,
        action: "material.access_denied",
        targetType: "material",
        targetId: materialId,
        details: { outcome: "not-available" },
      });
      return { ok: false };
    };

    const [row] = await tx
      .select({
        status: materials.status,
        fileName: materials.fileName,
        mimeType: materials.mimeType,
      })
      .from(materials)
      .where(and(eq(materials.id, materialId), eq(materials.organizationId, actor.org.id)))
      .limit(1);
    if (!row) return deny();
    const openable = STAFF.includes(actor.role)
      ? row.status === "available" || row.status === "archived"
      : row.status === "available";
    if (!openable) return deny();

    const result = await tx.execute<{ key: string | null }>(
      sql`SELECT app.material_storage_key(${actor.org.id}::uuid, ${materialId}::uuid) AS key`,
    );
    const key = result.rows[0]?.key ?? null;
    if (!isStorageKey(key)) return deny();

    const link = await storage.createDownloadLink({
      key,
      fileName: row.fileName,
      contentType: row.mimeType,
      disposition: "attachment",
    });
    await tx.insert(auditEvents).values({
      organizationId: actor.org.id,
      actorUserId: actor.user.id,
      action: "material.accessed",
      targetType: "material",
      targetId: materialId,
      details: { outcome: "granted", role: actor.role, status: row.status },
    });
    return { ok: true, link };
  });
}
