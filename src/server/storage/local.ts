import "server-only";
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  ATTEMPT_ID_PATTERN,
  linkLifetimeSeconds,
  type LinkLifetime,
  UPLOAD_AUTHORIZATION_SECONDS,
  abortable,
  checkTypeAndSize,
  downloadLinkExpiry,
  type Disposition,
  type HeadOptions,
  type StorageCallOptions,
  type DownloadLink,
  type FileStorage,
  type ProcessingResult,
  type StagedUpload,
  type StagingAttempt,
  type StoredObject,
  type UploadAuthorization,
} from "./file-storage";
import {
  assertDownloadArea,
  assertStorageArea,
  assertStorageKey,
  type DownloadArea,
  type StorageArea,
} from "./keys";
import {
  createTokenCodec,
  type DownloadClaims,
  type TokenResult,
  type UploadClaims,
} from "./signed-tokens";

/**
 * Local-disk storage for DEVELOPMENT and TESTS (Stage 9.3). Never allowed in production (see
 * ./config.ts).
 *
 *   <root>/<area>/<organization id>/<object id>        the file
 *   <root>/<area>/<organization id>/<object id>.json   its content type and tags
 *
 * The root is a dedicated, git-ignored folder (default .data/file-storage) and may not be inside
 * a publicly served folder (public/, .next/). Keys are validated against the strict storage-key
 * pattern AND every resolved path must stay inside the root, so ".." can never escape.
 *
 * Links: same-origin paths carrying an encrypted, HMAC-signed token (./signed-tokens.ts) - the
 * key and the disk path are never visible. Uploads 10 minutes, downloads 5 minutes. The routes
 * that serve these paths (Stage 9.4 / 9.5) call verifyUploadToken / verifyDownloadToken.
 */
export const DEFAULT_LOCAL_DIR = path.join(".data", "file-storage");
export const LOCAL_ROUTES = {
  upload: "/api/files/local-upload",
  download: "/api/files/local",
} as const;

export class LocalFileStorage implements FileStorage {
  readonly driver = "local" as const;
  private readonly root: string;
  private readonly codec: ReturnType<typeof createTokenCodec>;
  private readonly now: () => number;

  constructor(options: { rootDir: string; secret: string; now?: () => number; cwd?: string }) {
    this.root = LocalFileStorage.checkRootDir(options.rootDir, options.cwd ?? process.cwd());
    this.codec = createTokenCodec(options.secret);
    this.now = options.now ?? Date.now;
  }

  /** Absolute root, refusing publicly served or build folders. */
  static checkRootDir(rootDir: string, cwd: string): string {
    const root = path.resolve(cwd, rootDir);
    for (const served of ["public", ".next"]) {
      const dir = path.resolve(cwd, served);
      if (root === dir || root.startsWith(dir + path.sep)) {
        throw new Error(`Local file storage must not be inside ${served}/`);
      }
    }
    if (root === path.resolve(cwd) || root === path.parse(root).root) {
      throw new Error("Local file storage needs its own folder");
    }
    return root;
  }

  /** The file's path; throws for invalid keys/areas or anything outside the root. */
  private filePath(area: StorageArea, key: string): string {
    assertStorageArea(area);
    assertStorageKey(key);
    const [org, object] = key.split("/");
    const file = path.resolve(this.root, area, org, object);
    if (!file.startsWith(this.root + path.sep)) throw new Error("Path outside storage");
    return file;
  }

  private nowSeconds() {
    return Math.floor(this.now() / 1000);
  }

  async createUploadAuthorization(input: {
    key: string;
    contentType: string;
    sizeBytes: number;
  }): Promise<UploadAuthorization> {
    assertStorageKey(input.key);
    checkTypeAndSize(input.contentType, input.sizeBytes);
    const exp = this.nowSeconds() + UPLOAD_AUTHORIZATION_SECONDS;
    const token = this.codec.seal({
      purpose: "upload",
      key: input.key,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      exp,
    });
    return {
      method: "POST",
      url: LOCAL_ROUTES.upload,
      fields: { token },
      expiresAt: new Date(exp * 1000),
    };
  }

  /** For the local upload endpoint: is this upload token genuine, unexpired and for upload? */
  verifyUploadToken(token: string): TokenResult<UploadClaims> {
    return this.codec.open(token, "upload", this.nowSeconds());
  }

  /** For the local download endpoint: is this download token genuine and unexpired? */
  verifyDownloadToken(token: string): TokenResult<DownloadClaims> {
    return this.codec.open(token, "download", this.nowSeconds());
  }

  async put(
    area: StorageArea,
    key: string,
    body: Uint8Array,
    options: { contentType: string; tags?: Record<string, string> },
  ): Promise<void> {
    const file = this.filePath(area, key);
    await mkdir(path.dirname(file), { recursive: true });
    // Write to a temporary name, then rename: readers never see half a file.
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, body, { flag: "wx" });
    await writeFile(
      `${file}.json`,
      JSON.stringify({ contentType: options.contentType, tags: options.tags ?? {} }),
    );
    await rename(tmp, file);
  }

  async head(
    area: StorageArea,
    key: string,
    options: HeadOptions = {},
  ): Promise<StoredObject | null> {
    const file = this.filePath(area, key);
    return abortable(options.signal, async () => {
      try {
        const info = await stat(file);
        const meta = JSON.parse(await readFile(`${file}.json`, "utf8")) as {
          contentType?: string;
          tags?: Record<string, string>;
        };
        const tags = options.tags === false ? {} : (meta.tags ?? {});
        return { sizeBytes: info.size, contentType: meta.contentType ?? null, tags };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    });
  }

  async readRange(area: StorageArea, key: string, start: number, end: number): Promise<Uint8Array> {
    return readRangeOf(this.filePath(area, key), start, end);
  }

  async delete(area: StorageArea, key: string, options: StorageCallOptions = {}): Promise<void> {
    const file = this.filePath(area, key);
    await abortable(options.signal, async () => {
      await rm(file, { force: true });
      await rm(`${file}.json`, { force: true });
    });
  }

  /** A tiny marker next to the incoming object: uploads for this key are over. */
  async closeUploads(key: string): Promise<void> {
    const marker = `${this.filePath("incoming", key)}.closed`;
    await mkdir(path.dirname(marker), { recursive: true });
    await writeFile(marker, "");
  }

  /** No asynchronous processor locally: finalize decides from its own check. */
  readonly externalProcessing = false;

  /** <root>/verifying/<organization>/<object>/<claim token> - one immutable file per claim. */
  private stagedPath(staged: Pick<StagedUpload, "key" | "id">): string {
    assertStorageKey(staged.key);
    if (!ATTEMPT_ID_PATTERN.test(staged.id)) throw new Error("Invalid staged upload");
    const [org, object] = staged.key.split("/");
    const file = path.resolve(this.root, "verifying", org, object, staged.id);
    if (!file.startsWith(this.root + path.sep)) throw new Error("Path outside storage");
    return file;
  }

  async stageUpload(key: string, attempt: StagingAttempt): Promise<StagedUpload | null> {
    const source = this.filePath("incoming", key);
    const meta = await this.head("incoming", key);
    if (!meta) return null;
    const target = this.stagedPath({ key, id: attempt.id });
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    try {
      await copyFile(source, tmp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; // removed meanwhile
      throw error;
    }
    await rename(tmp, target);
    const info = await stat(target);
    return { key, id: attempt.id, sizeBytes: info.size, contentType: meta.contentType, eTag: null };
  }

  async findStaged(key: string, attemptId: string): Promise<StagedUpload | null> {
    const target = this.stagedPath({ key, id: attemptId });
    try {
      const info = await stat(target);
      const meta = await this.head("incoming", key);
      return {
        key,
        id: attemptId,
        sizeBytes: info.size,
        contentType: meta?.contentType ?? null,
        eTag: null,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async processingResult(): Promise<ProcessingResult | null> {
    return null; // no asynchronous processor locally
  }

  async readStaged(staged: StagedUpload, start: number, end: number): Promise<Uint8Array> {
    return readRangeOf(this.stagedPath(staged), start, end);
  }

  async publishStaged(staged: StagedUpload): Promise<void> {
    const source = this.stagedPath(staged);
    const target = this.filePath("files", staged.key);
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${randomUUID()}.tmp`;
    await copyFile(source, tmp);
    await writeFile(
      `${target}.json`,
      JSON.stringify({ contentType: staged.contentType, tags: {} }),
    );
    await rename(tmp, target);
  }

  async deleteStaged(staged: StagedUpload): Promise<void> {
    await rm(this.stagedPath(staged), { force: true });
  }

  async uploadsClosed(key: string): Promise<boolean> {
    try {
      await stat(`${this.filePath("incoming", key)}.closed`);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async createDownloadLink(input: {
    key: string;
    fileName: string;
    contentType: string;
    disposition: Disposition;
    notAfter?: Date;
    lifetime?: LinkLifetime;
    area?: DownloadArea;
  }): Promise<DownloadLink> {
    assertStorageKey(input.key);
    const area = input.area ?? "files";
    assertDownloadArea(area);
    const exp =
      input.notAfter === undefined
        ? this.nowSeconds() + linkLifetimeSeconds(input.lifetime)
        : downloadLinkExpiry(this.now(), input.notAfter).getTime() / 1000;
    const token = this.codec.seal({
      purpose: "download",
      key: input.key,
      fileName: input.fileName,
      contentType: input.contentType,
      disposition: input.disposition,
      exp,
      // Older links (and every "files" link) carry no area.
      ...(area === "files" ? {} : { area }),
    });
    return { url: `${LOCAL_ROUTES.download}/${token}`, expiresAt: new Date(exp * 1000) };
  }
}

async function readRangeOf(file: string, start: number, end: number): Promise<Uint8Array> {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
    return new Uint8Array(0);
  }
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, end - start, start);
    return new Uint8Array(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
