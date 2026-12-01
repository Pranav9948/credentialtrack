import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentDisposition } from "@/server/storage/file-storage";
import {
  InvalidStorageKeyError,
  isStorageKey,
  newStorageKey,
  objectName,
} from "@/server/storage/keys";
import { LOCAL_ROUTES, LocalFileStorage } from "@/server/storage/local";
import { createTokenCodec } from "@/server/storage/signed-tokens";

/**
 * Stage 9.3: storage keys, signed link tokens and the local-disk driver - in a throwaway temp
 * folder, with a controllable clock. No network, no AWS.
 */
const ORG = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const SECRET = "s".repeat(40);
const PDF = new TextEncoder().encode("%PDF-1.7\nhello\n%%EOF\n");

describe("storage keys", () => {
  it("accept only '<organization uuid>/<uuid v4>'", () => {
    const key = newStorageKey(ORG);
    expect(isStorageKey(key)).toBe(true);
    for (const bad of [
      "",
      "../etc/passwd",
      `${ORG}/../../x`,
      `${ORG}/`,
      `/${key}`,
      `${key}/extra`,
      key.toUpperCase(),
      key.replace("/", "\\"),
      `${ORG}/not-a-uuid`,
      `${ORG}/${"0".repeat(8)}-0000-1000-8000-${"0".repeat(12)}`, // not version 4
      null,
      42,
    ]) {
      expect(isStorageKey(bad)).toBe(false);
    }
  });

  it("object names are one-way hashes per area: no key, no organization id inside", () => {
    const key = newStorageKey(ORG);
    const incoming = objectName("incoming", key);
    const files = objectName("files", key);
    expect(incoming).toMatch(/^incoming\/[0-9a-f]{64}$/);
    expect(files).toMatch(/^files\/[0-9a-f]{64}$/);
    expect(incoming.split("/")[1]).not.toBe(files.split("/")[1]);
    for (const name of [incoming, files]) {
      expect(name).not.toContain(ORG);
      expect(name).not.toContain(key.split("/")[1]);
    }
    expect(objectName("files", key)).toBe(files); // stable
    expect(() => objectName("files", "../x")).toThrow(InvalidStorageKeyError);
    expect(() => objectName("public" as "files", key)).toThrow(InvalidStorageKeyError);
  });

  it("Content-Disposition: ASCII fallback plus the exact UTF-8 name", () => {
    expect(contentDisposition('Ré"sumé.pdf', "attachment")).toBe(
      `attachment; filename="R__sum_.pdf"; filename*=UTF-8''R%C3%A9%22sum%C3%A9.pdf`,
    );
    expect(contentDisposition("a (1).pdf", "inline")).toBe(
      `inline; filename="a (1).pdf"; filename*=UTF-8''a%20%281%29.pdf`,
    );
  });
});

describe("signed tokens", () => {
  const codec = createTokenCodec(SECRET);
  const key = newStorageKey(ORG);
  const claims = {
    purpose: "download" as const,
    key,
    fileName: "guide.pdf",
    contentType: "application/pdf",
    disposition: "attachment" as const,
    exp: 2_000,
  };

  it("round-trips, and the storage key is not readable in the token", () => {
    const token = codec.seal(claims);
    expect(codec.open(token, "download", 1_000)).toEqual({ ok: true, claims });
    expect(token).not.toContain(ORG);
    expect(token).not.toContain(key.split("/")[1]);
    expect(Buffer.from(token.split(".")[1], "base64url").toString("latin1")).not.toContain(ORG);
  });

  it("expired -> refused (exactly at the expiry too)", () => {
    const token = codec.seal(claims);
    expect(codec.open(token, "download", 2_000)).toEqual({ ok: false, problem: "expired" });
    expect(codec.open(token, "download", 5_000)).toEqual({ ok: false, problem: "expired" });
  });

  it("any change to payload or signature -> bad-signature; another secret -> bad-signature", () => {
    const token = codec.seal(claims);
    const [v, payload, sig] = token.split(".");
    const flip = (s: string) =>
      s[5] === "A" ? `${s.slice(0, 5)}B${s.slice(6)}` : `${s.slice(0, 5)}A${s.slice(6)}`;
    expect(codec.open(`${v}.${flip(payload)}.${sig}`, "download", 1_000)).toEqual({
      ok: false,
      problem: "bad-signature",
    });
    expect(codec.open(`${v}.${payload}.${flip(sig)}`, "download", 1_000)).toEqual({
      ok: false,
      problem: "bad-signature",
    });
    expect(createTokenCodec("t".repeat(40)).open(token, "download", 1_000)).toEqual({
      ok: false,
      problem: "bad-signature",
    });
  });

  it("an upload token is not a download token (and vice versa)", () => {
    const upload = codec.seal({
      purpose: "upload",
      key,
      contentType: "application/pdf",
      sizeBytes: 10,
      exp: 2_000,
    });
    expect(codec.open(upload, "download", 1_000)).toEqual({ ok: false, problem: "wrong-purpose" });
    expect(codec.open(codec.seal(claims), "upload", 1_000)).toEqual({
      ok: false,
      problem: "wrong-purpose",
    });
  });

  it.each(["", "garbage", "v1..", "v2.abc.def", "v1.a.b.c", "v1.ab+c.def", "x".repeat(5000)])(
    "malformed %j -> refused",
    (token) => {
      const result = codec.open(token, "download", 1_000);
      expect(result.ok).toBe(false);
    },
  );

  it("refuses short secrets", () => {
    expect(() => createTokenCodec("short")).toThrow();
  });
});

describe("LocalFileStorage", () => {
  let cwd: string;
  let clock: number;
  let storage: LocalFileStorage;

  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "ct-storage-"));
    clock = 1_800_000_000_000;
    storage = new LocalFileStorage({
      rootDir: ".data/file-storage",
      secret: SECRET,
      cwd,
      now: () => clock,
    });
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it("put / head / readRange / stage + publish / delete", async () => {
    const key = newStorageKey(ORG);
    expect(await storage.head("incoming", key)).toBeNull();
    await storage.put("incoming", key, PDF, { contentType: "application/pdf", tags: { a: "1" } });
    expect(await storage.head("incoming", key)).toEqual({
      sizeBytes: PDF.length,
      contentType: "application/pdf",
      tags: { a: "1" },
    });
    expect(new TextDecoder().decode(await storage.readRange("incoming", key, 0, 5))).toBe("%PDF-");
    expect(await storage.readRange("incoming", key, 1000, 1010)).toHaveLength(0);
    expect(await storage.readRange("incoming", key, 5, 5)).toHaveLength(0);

    const staged = await storage.stageUpload(key, attempt("100"));
    await storage.publishStaged(staged!);
    await storage.deleteStaged(staged!);
    await storage.delete("incoming", key);
    expect(await storage.head("incoming", key)).toBeNull();
    expect((await storage.head("files", key))?.sizeBytes).toBe(PDF.length);

    await storage.delete("files", key);
    await storage.delete("files", key); // idempotent
    expect(await storage.head("files", key)).toBeNull();
  });

  it("files land in the dedicated folder, under the organization, with no temp files left", async () => {
    const key = newStorageKey(ORG);
    await storage.put("files", key, PDF, { contentType: "application/pdf" });
    const dir = path.join(cwd, ".data", "file-storage", "files", ORG);
    expect((await readdir(dir)).sort()).toEqual([key.split("/")[1], `${key.split("/")[1]}.json`]);
  });

  it.each([
    "../../outside",
    `${ORG}/../../../outside`,
    `..\\..\\outside`,
    "/etc/passwd",
    "C:\\Windows\\win.ini",
    `${ORG}/x`,
  ])("rejects invalid key %j everywhere (no path traversal)", async (key) => {
    await expect(
      storage.put("files", key, PDF, { contentType: "application/pdf" }),
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.head("files", key)).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.readRange("files", key, 0, 4)).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.delete("files", key)).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.stageUpload(key, attempt("100"))).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.closeUploads(key)).rejects.toThrow(InvalidStorageKeyError);
    await expect(
      storage.createDownloadLink({
        key,
        fileName: "x.pdf",
        contentType: "application/pdf",
        disposition: "attachment",
      }),
    ).rejects.toThrow(InvalidStorageKeyError);
  });

  it("rejects an invalid area", async () => {
    await expect(storage.head("../files" as "files", newStorageKey(ORG))).rejects.toThrow(
      InvalidStorageKeyError,
    );
  });

  it("refuses a root inside public/ or .next/, or the project folder itself", () => {
    for (const dir of ["public/uploads", "public", ".next/cache", "./", "."]) {
      expect(() => LocalFileStorage.checkRootDir(dir, cwd)).toThrow();
    }
    expect(LocalFileStorage.checkRootDir(".data/file-storage", cwd)).toBe(
      path.join(cwd, ".data", "file-storage"),
    );
  });

  it("download links: same-origin, 5 minutes, no key or path in them, verified on use", async () => {
    const key = newStorageKey(ORG);
    const link = await storage.createDownloadLink({
      key,
      fileName: "guide.pdf",
      contentType: "application/pdf",
      disposition: "inline",
    });
    expect(link.url.startsWith(`${LOCAL_ROUTES.download}/v1.`)).toBe(true);
    expect(link.expiresAt.getTime()).toBe(clock + 5 * 60_000);
    expect(link.url).not.toContain(ORG);
    expect(link.url).not.toContain(key.split("/")[1]);
    expect(link.url).not.toContain(".data");
    const token = link.url.slice(LOCAL_ROUTES.download.length + 1);

    expect(storage.verifyDownloadToken(token)).toEqual({
      ok: true,
      claims: {
        purpose: "download",
        key,
        fileName: "guide.pdf",
        contentType: "application/pdf",
        disposition: "inline",
        exp: Math.floor(clock / 1000) + 300,
      },
    });
    clock += 5 * 60_000 - 1000;
    expect(storage.verifyDownloadToken(token).ok).toBe(true);
    clock += 1000;
    expect(storage.verifyDownloadToken(token)).toEqual({ ok: false, problem: "expired" });
    expect(storage.verifyUploadToken(token)).toEqual({ ok: false, problem: "wrong-purpose" });
  });

  it("upload authorization: 10 minutes, exact type and size, only accepted types", async () => {
    const key = newStorageKey(ORG);
    const auth = await storage.createUploadAuthorization({
      key,
      contentType: "application/pdf",
      sizeBytes: 1234,
    });
    expect(auth).toMatchObject({ method: "POST", url: LOCAL_ROUTES.upload });
    expect(Object.keys(auth.fields)).toEqual(["token"]);
    expect(auth.expiresAt.getTime()).toBe(clock + 10 * 60_000);
    expect(JSON.stringify(auth)).not.toContain(ORG);
    const verified = storage.verifyUploadToken(auth.fields.token);
    expect(verified).toMatchObject({
      ok: true,
      claims: { key, contentType: "application/pdf", sizeBytes: 1234 },
    });

    for (const [contentType, sizeBytes] of [
      ["text/html", 10],
      ["image/svg+xml", 10],
      ["application/zip", 10],
      ["image/png", 10 * 1024 * 1024 + 1],
      ["application/pdf", 0],
    ] as const) {
      await expect(
        storage.createUploadAuthorization({ key, contentType, sizeBytes }),
      ).rejects.toThrow();
    }
  });

  it("a link signed with another secret is refused", async () => {
    const other = new LocalFileStorage({
      rootDir: ".data/file-storage",
      secret: "o".repeat(40),
      cwd,
      now: () => clock,
    });
    const link = await other.createDownloadLink({
      key: newStorageKey(ORG),
      fileName: "x.pdf",
      contentType: "application/pdf",
      disposition: "attachment",
    });
    const token = link.url.slice(LOCAL_ROUTES.download.length + 1);
    expect(storage.verifyDownloadToken(token)).toEqual({ ok: false, problem: "bad-signature" });
  });

  it("closeUploads: marks the key closed (idempotent), validates the key, keeps objects", async () => {
    const key = newStorageKey(ORG);
    await storage.put("files", key, PDF, { contentType: "application/pdf" });
    expect(await storage.uploadsClosed(key)).toBe(false);
    await storage.closeUploads(key);
    await storage.closeUploads(key);
    expect(await storage.uploadsClosed(key)).toBe(true);
    expect(await storage.uploadsClosed(newStorageKey(ORG))).toBe(false);
    expect((await storage.head("files", key))?.sizeBytes).toBe(PDF.length);
    await expect(storage.closeUploads("../x")).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.uploadsClosed("../x")).rejects.toThrow(InvalidStorageKeyError);
  });

  it("staging: each attempt gets its own immutable snapshot; publish copies exactly it", async () => {
    const key = newStorageKey(ORG);
    expect(await storage.stageUpload(key, attempt("100"))).toBeNull(); // nothing uploaded
    await storage.put("incoming", key, PDF, { contentType: "application/pdf" });
    const a = await storage.stageUpload(key, attempt("101"));
    const b = await storage.stageUpload(key, attempt("102"));
    expect(a && b && a.id !== b.id).toBe(true);
    expect(a).toMatchObject({ key, sizeBytes: PDF.length, contentType: "application/pdf" });
    // Changing the upload afterwards does not change the snapshot.
    const other = new TextEncoder().encode(
      ["%PDF-1.7", "other!", "%%EOF", ""].join(String.fromCharCode(10)),
    );
    await storage.put("incoming", key, other, { contentType: "application/pdf" });
    expect(await storage.readStaged(a!, 0, PDF.length)).toEqual(PDF);
    await storage.publishStaged(a!);
    expect(await storage.readRange("files", key, 0, PDF.length)).toEqual(PDF);
    expect((await storage.head("files", key))?.contentType).toBe("application/pdf");
    await storage.deleteStaged(a!);
    await storage.deleteStaged(a!); // idempotent
    await expect(storage.readStaged(a!, 0, 4)).rejects.toThrow();
    await expect(storage.readStaged({ ...b!, id: "../../x" }, 0, 4)).rejects.toThrow();
    await expect(storage.readStaged({ ...b!, key: "../x" }, 0, 4)).rejects.toThrow();
  });
});

/** A staging attempt (claim token + what the database expects). */
function attempt(id: string) {
  return {
    id,
    materialId: "0b7c3e1a-1111-4111-8111-111111111111",
    expectedSize: 0,
    expectedType: "application/pdf",
  };
}
