import { FILE_TYPES, kindForMimeType } from "@/lib/file-rules";
import { abortable, type FileStorage } from "@/server/storage/file-storage";
import { ReadError } from "./extract";
import type { ReadJob } from "./reader";

/**
 * Gets the file of an approved material from the storage (Stage 14.3). What the database says about
 * it is checked first, so a file that is too large or of another kind is never loaded.
 *
 * ReadError: the file itself is wrong, final. Any other error: the storage, tried again later.
 */
export function materialFileReader(storage: Pick<FileStorage, "readRange">) {
  return async (
    job: Pick<ReadJob, "storageKey" | "sizeBytes" | "mimeType">,
    signal: AbortSignal,
  ): Promise<Uint8Array> => {
    const kind = kindForMimeType(job.mimeType);
    if (kind !== "pdf" && kind !== "docx" && kind !== "pptx") throw new ReadError("broken_file");
    if (job.sizeBytes > FILE_TYPES[kind].maxBytes) throw new ReadError("too_large");
    // One byte more than expected: a longer file is noticed without loading all of it.
    const bytes = await abortable(signal, () =>
      storage.readRange("files", job.storageKey, 0, job.sizeBytes + 1),
    );
    // An empty answer can also be a problem of the storage: worth another try.
    if (bytes.length === 0) throw new Error("The storage returned nothing");
    if (bytes.length !== job.sizeBytes) throw new ReadError("broken_file");
    return bytes;
  };
}
