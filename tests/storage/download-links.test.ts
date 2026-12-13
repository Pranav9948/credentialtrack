import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseDownloadNotice, DOWNLOAD_NOTICES } from "@/lib/report-exports/download-notices";
import { REDACTED, scrubString } from "@/server/log/redact";
import { createCloudFrontSigner } from "@/server/storage/cloudfront";
import {
  DOWNLOAD_LINK_SECONDS,
  LinkExpiredError,
  abortable,
  downloadLinkExpiry,
} from "@/server/storage/file-storage";
import { MAX_RANGE_BYTES, parseRange } from "@/server/storage/http-range";
import { newStorageKey } from "@/server/storage/keys";
import { LocalFileStorage } from "@/server/storage/local";
import { S3FileStorage, type S3Operations } from "@/server/storage/s3";

/**
 * Stage 12.9: the storage pieces of secure downloads - the link expiry cap (notAfter: never past
 * the export's expiry), bounded storage calls (AbortSignal), the plain existence check (tags:
 * false), log scrubbing of signed links, and the fixed download notices.
 */
const ORG = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
const NOW = 1_800_000_000_000; // whole second
const SECRET = "s".repeat(40);
const never = () => new Promise<never>(() => {});

describe("downloadLinkExpiry", () => {
  it("5 minutes without a cap; the cap when it is earlier; never rounded up past it", () => {
    expect(downloadLinkExpiry(NOW).getTime()).toBe(NOW + DOWNLOAD_LINK_SECONDS * 1000);
    expect(downloadLinkExpiry(NOW + 400).getTime()).toBe(NOW + DOWNLOAD_LINK_SECONDS * 1000);
    expect(downloadLinkExpiry(NOW, new Date(NOW + 60_000)).getTime()).toBe(NOW + 60_000);
    expect(downloadLinkExpiry(NOW, new Date(NOW + 60_999)).getTime()).toBe(NOW + 60_000);
    expect(downloadLinkExpiry(NOW, new Date(NOW + 3_600_000)).getTime()).toBe(NOW + 300_000);
  });

  it("refuses a cap less than a second away (or already passed, or invalid)", () => {
    expect(() => downloadLinkExpiry(NOW, new Date(NOW + 999))).toThrow(LinkExpiredError);
    expect(() => downloadLinkExpiry(NOW, new Date(NOW - 1))).toThrow(LinkExpiredError);
    expect(() => downloadLinkExpiry(NOW + 500, new Date(NOW + 1_200))).toThrow(LinkExpiredError);
    expect(() => downloadLinkExpiry(NOW, new Date(Number.NaN))).toThrow(LinkExpiredError);
    expect(downloadLinkExpiry(NOW, new Date(NOW + 1_000)).getTime()).toBe(NOW + 1_000);
  });
});

describe("abortable", () => {
  it("runs normally without a signal or before it aborts", async () => {
    expect(await abortable(undefined, async () => 1)).toBe(1);
    expect(await abortable(new AbortController().signal, async () => 2)).toBe(2);
  });

  it("rejects with the signal's reason: already aborted, or a timeout while the work hangs", async () => {
    const c = new AbortController();
    c.abort(new Error("stop"));
    await expect(abortable(c.signal, async () => 1)).rejects.toThrow("stop");
    const started = Date.now();
    await expect(abortable(AbortSignal.timeout(50), never)).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("LocalFileStorage", () => {
  let cwd: string;
  let clock: number;
  let storage: LocalFileStorage;
  beforeEach(async () => {
    cwd = await mkdtemp(path.join(tmpdir(), "ct-dl-"));
    clock = NOW;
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

  const link = (key: string, notAfter?: Date) =>
    storage.createDownloadLink({
      key,
      fileName: "a.csv",
      contentType: "text/csv; charset=utf-8",
      disposition: "attachment",
      ...(notAfter ? { notAfter } : {}),
    });
  const tokenOf = (url: string) => url.split("/").pop()!;

  it("existing callers: 5 minutes as before", async () => {
    const l = await link(newStorageKey(ORG));
    expect(l.expiresAt.getTime()).toBe(NOW + 300_000);
  });

  it("Stage 13: a watch link (video) lasts 2 hours and keeps its inline disposition", async () => {
    const l = await storage.createDownloadLink({
      key: newStorageKey(ORG),
      fileName: "lesson.mp4",
      contentType: "video/mp4",
      disposition: "inline",
      lifetime: "watch",
    });
    expect(l.expiresAt.getTime()).toBe(NOW + 2 * 60 * 60_000);
    const verified = storage.verifyDownloadToken(tokenOf(l.url));
    expect(verified.ok && verified.claims.disposition).toBe("inline");
    clock = NOW + 2 * 60 * 60_000 - 1000;
    expect(storage.verifyDownloadToken(tokenOf(l.url)).ok).toBe(true);
    clock = NOW + 2 * 60 * 60_000;
    expect(storage.verifyDownloadToken(tokenOf(l.url)).ok).toBe(false);
  });

  it("notAfter caps the link: valid until the export's expiry, refused after it", async () => {
    const key = newStorageKey(ORG);
    const l = await link(key, new Date(NOW + 60_000));
    expect(l.expiresAt.getTime()).toBe(NOW + 60_000);
    clock = NOW + 59_000;
    expect(storage.verifyDownloadToken(tokenOf(l.url))).toMatchObject({ ok: true });
    clock = NOW + 60_000;
    expect(storage.verifyDownloadToken(tokenOf(l.url))).toEqual({ ok: false, problem: "expired" });
    await expect(link(key, new Date(NOW + 60_500))).rejects.toBeInstanceOf(LinkExpiredError);
  });

  it("Stage 12.10: an export link names the 'exports' area; material links are unchanged; other areas refused", async () => {
    const key = newStorageKey(ORG);
    const base = {
      key,
      fileName: "a.csv",
      contentType: "text/csv",
      disposition: "attachment" as const,
    };
    const exportLink = await storage.createDownloadLink({ ...base, area: "exports" });
    const exportClaims = storage.verifyDownloadToken(tokenOf(exportLink.url));
    expect(exportClaims).toMatchObject({ ok: true, claims: { area: "exports", key } });
    const fileLink = await storage.createDownloadLink(base);
    const fileClaims = storage.verifyDownloadToken(tokenOf(fileLink.url));
    expect(fileClaims.ok && "area" in fileClaims.claims).toBe(false);
    await expect(
      storage.createDownloadLink({ ...base, area: "incoming" as never }),
    ).rejects.toThrow("Invalid storage key");
  });

  it("a tampered link is refused", async () => {
    const l = await link(newStorageKey(ORG));
    const t = tokenOf(l.url);
    const tampered = t.slice(0, -2) + (t.endsWith("AA") ? "BB" : "AA");
    expect(storage.verifyDownloadToken(tampered)).toMatchObject({ ok: false });
  });

  it("head: tags: false gives no tags; an aborted signal rejects; delete honours the signal", async () => {
    const key = newStorageKey(ORG);
    await storage.put("files", key, new Uint8Array([1, 2, 3]), {
      contentType: "text/csv",
      tags: { a: "b" },
    });
    expect(await storage.head("files", key)).toMatchObject({ sizeBytes: 3, tags: { a: "b" } });
    expect(await storage.head("files", key, { tags: false })).toMatchObject({
      sizeBytes: 3,
      tags: {},
    });
    const c = new AbortController();
    c.abort(Object.assign(new Error("t"), { name: "TimeoutError" }));
    await expect(storage.head("files", key, { signal: c.signal })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await expect(storage.delete("files", key, { signal: c.signal })).rejects.toMatchObject({
      name: "TimeoutError",
    });
    expect(await storage.head("files", key)).not.toBeNull(); // nothing deleted
    await storage.delete("files", key, { signal: AbortSignal.timeout(5_000) });
    expect(await storage.head("files", key)).toBeNull();
  });
});

describe("S3FileStorage (mocked S3 client)", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  function s3(over: Partial<S3Operations> = {}) {
    const calls: { op: string; input: Record<string, unknown> }[] = [];
    const ops = {
      createPresignedPost: async () => ({ url: "", fields: {} }),
      headObject: async (input: Record<string, unknown>) => {
        calls.push({ op: "headObject", input });
        return { sizeBytes: 3, contentType: "text/csv" };
      },
      getObjectTags: async (input: Record<string, unknown>) => {
        calls.push({ op: "getObjectTags", input });
        return { a: "b" };
      },
      getObjectRange: async () => new Uint8Array(),
      putObject: async () => {},
      copyObject: async () => {},
      deleteObject: async (input: Record<string, unknown>) => {
        calls.push({ op: "deleteObject", input });
      },
      ...over,
    } as S3Operations;
    const storage = new S3FileStorage({
      bucket: "ct-files",
      cloudFrontUrl: "https://files.example.com",
      operations: ops,
      signer: createCloudFrontSigner({ keyPairId: "K2JCJMDEHXQW5F", privateKeyPem: pem }),
      now: () => NOW,
    });
    return { storage, calls };
  }
  const link = (storage: S3FileStorage, notAfter?: Date) =>
    storage.createDownloadLink({
      key: newStorageKey(ORG),
      fileName: "a.csv",
      contentType: "text/csv",
      disposition: "attachment",
      ...(notAfter ? { notAfter } : {}),
    });

  it("Stage 12.10: export links point under /exports/ and still carry the S3 response overrides", async () => {
    const { storage } = s3();
    const l = await storage.createDownloadLink({
      area: "exports",
      key: newStorageKey(ORG),
      fileName: "a.csv",
      contentType: "text/csv",
      disposition: "attachment",
    });
    const url = new URL(l.url);
    expect(url.pathname).toMatch(/^\/exports\/[0-9a-f]{64}$/);
    expect(url.searchParams.get("response-content-type")).toBe("text/csv");
    expect(url.searchParams.get("response-content-disposition")).toMatch(/^attachment;/);
    expect(new URL((await link(storage)).url).pathname).toMatch(/^\/files\/[0-9a-f]{64}$/);
  });

  it("Stage 13: a watch link (video) is signed for 2 hours and plays inline", async () => {
    const { storage } = s3();
    const l = await storage.createDownloadLink({
      key: newStorageKey(ORG),
      fileName: "lesson.mp4",
      contentType: "video/mp4",
      disposition: "inline",
      lifetime: "watch",
    });
    expect(l.expiresAt.getTime()).toBe(NOW + 2 * 60 * 60_000);
    const url = new URL(l.url);
    expect(url.searchParams.get("Expires")).toBe(String((NOW + 2 * 60 * 60_000) / 1000));
    expect(url.searchParams.get("response-content-type")).toBe("video/mp4");
    expect(url.searchParams.get("response-content-disposition")).toMatch(/^inline;/);
  });

  it("notAfter caps the signed URL (its Expires too); HTTPS; without it 5 minutes as before", async () => {
    const { storage } = s3();
    const plain = await link(storage);
    expect(plain.expiresAt.getTime()).toBe(NOW + 300_000);
    const capped = await link(storage, new Date(NOW + 90_000));
    expect(capped.expiresAt.getTime()).toBe(NOW + 90_000);
    expect(capped.url.startsWith("https://files.example.com/")).toBe(true);
    expect(new URL(capped.url).searchParams.get("Expires")).toBe(String((NOW + 90_000) / 1000));
    await expect(link(storage, new Date(NOW + 10))).rejects.toBeInstanceOf(LinkExpiredError);
  });

  it("head passes the signal to the SDK call; tags: false makes ONE request; old calls unchanged", async () => {
    const { storage, calls } = s3();
    const key = newStorageKey(ORG);
    await storage.head("files", key);
    expect(calls.map((c) => c.op)).toEqual(["headObject", "getObjectTags"]);
    expect(Object.keys(calls[0].input).sort()).toEqual(["bucket", "objectName"]);
    calls.length = 0;
    const signal = AbortSignal.timeout(5_000);
    expect(await storage.head("files", key, { tags: false, signal })).toMatchObject({ tags: {} });
    expect(calls.map((c) => c.op)).toEqual(["headObject"]);
    expect(calls[0].input.signal).toBe(signal);
    calls.length = 0;
    await storage.delete("files", key, { signal });
    expect(calls).toEqual([{ op: "deleteObject", input: expect.objectContaining({ signal }) }]);
  });

  it("a hanging request is cut off by the timeout even if the client ignores the signal", async () => {
    const { storage } = s3({ headObject: never, deleteObject: never });
    const started = Date.now();
    await expect(
      storage.head("files", newStorageKey(ORG), { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(
      storage.delete("files", newStorageKey(ORG), { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("parseRange (local video playback)", () => {
  const SIZE = 10 * 1024 * 1024;
  it("one range, end inclusive in the header, exclusive in the result", () => {
    expect(parseRange("bytes=0-99", SIZE)).toEqual({ start: 0, end: 100 });
    expect(parseRange("bytes=100-100", SIZE)).toEqual({ start: 100, end: 101 });
    expect(parseRange("bytes=-500", SIZE)).toEqual({ start: SIZE - 500, end: SIZE });
    expect(parseRange("bytes=0-", 1000)).toEqual({ start: 0, end: 1000 });
    expect(parseRange("bytes=900-5000", 1000)).toEqual({ start: 900, end: 1000 });
  });
  it("never more than MAX_RANGE_BYTES at once", () => {
    expect(parseRange("bytes=0-", SIZE)).toEqual({ start: 0, end: MAX_RANGE_BYTES });
    expect(parseRange(`bytes=0-${SIZE - 1}`, SIZE)).toEqual({ start: 0, end: MAX_RANGE_BYTES });
    expect(parseRange(`bytes=-${SIZE}`, SIZE)).toEqual({ start: 0, end: MAX_RANGE_BYTES });
  });
  it("no header, other units or several ranges: the whole file; impossible ranges: 416", () => {
    expect(parseRange(null, SIZE)).toBeNull();
    expect(parseRange("items=0-1", SIZE)).toBeNull();
    expect(parseRange("bytes=0-1,5-9", SIZE)).toBeNull();
    expect(parseRange("bytes=-", SIZE)).toBeNull();
    expect(parseRange(`bytes=${SIZE}-`, SIZE)).toBe("unsatisfiable");
    expect(parseRange("bytes=50-10", SIZE)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", SIZE)).toBe("unsatisfiable");
  });
});

describe("log scrubbing of signed links", () => {
  it("CloudFront / S3 signature parameters and the local token are never logged", () => {
    const cf =
      "https://files.example.com/x/y?response-content-type=text%2Fcsv&Expires=1800000300&Signature=abc~def-ghi_&Key-Pair-Id=K2JCJMDEHXQW5F&Policy=eyJTdGF0ZW";
    const out = scrubString(`redirect to ${cf} failed`);
    for (const secret of ["abc~def-ghi_", "K2JCJMDEHXQW5F", "1800000300", "eyJTdGF0ZW"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain(`Signature=${REDACTED}`);
    const amz =
      "https://b.s3.amazonaws.com/o?X-Amz-Credential=AKIA%2F2026&X-Amz-Signature=deadbeef&X-Amz-Security-Token=tok";
    expect(scrubString(amz)).not.toMatch(/AKIA|deadbeef|=tok/);
    const local = "/api/files/local/v1.abc.def?x=1";
    expect(scrubString(`Error: GET ${local}`)).toBe(`Error: GET /api/files/local/${REDACTED}?x=1`);
  });
});

describe("download notices", () => {
  it("only the fixed codes are accepted", () => {
    for (const code of Object.keys(DOWNLOAD_NOTICES)) expect(parseDownloadNotice(code)).toBe(code);
    for (const bad of [undefined, "", "Unavailable", "__proto__", "toString", ["busy"], 1]) {
      expect(parseDownloadNotice(bad)).toBeNull();
    }
  });
});
