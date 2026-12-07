import type { ExportFileStorage } from "@/lib/report-exports/worker";
import type { FileStorage } from "@/server/storage/file-storage";

/**
 * Export files through the EXISTING storage abstraction (Stage 9.3; no second storage layer):
 * the "exports" area (Stage 12.10; before: "files"), under the key PostgreSQL generated ("<organization id>/<uuid v4>" - every
 * storage method validates it, so no path can escape the area or another organization's
 * prefix). Downloads (Stage 12.9) use the same abstraction's short-lived links.
 */
export function exportFileStorage(storage: Pick<FileStorage, "put" | "delete">): ExportFileStorage {
  return {
    put: (key, bytes, contentType) => storage.put("exports", key, bytes, { contentType }),
    delete: (key, options) => storage.delete("exports", key, options),
  };
}
