import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { handleEvent, parseEvent, processSnapshot } from "@/lambda/file-processor";
import { MB } from "@/lib/file-rules";
import { PROCESSING_TAGS as T, SNAPSHOT_METADATA as M } from "@/lib/processing-tags";
import { createFakeS3 } from "../fake-s3";

/**
 * Stage 9.7: the file-processing Lambda's logic against an in-memory S3 (tests/fake-s3.ts) -
 * stubbed S3 calls only, no AWS.
 */
const enc = new TextEncoder();
const join = (...parts: (string | number[] | Uint8Array)[]) => {
  const chunks = parts.map((p) =>
    typeof p === "string" ? enc.encode(p) : p instanceof Uint8Array ? p : Uint8Array.from(p),
  );
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
};
/** A real (stored) ZIP with the given entry names. */
function zip(names: string[]) {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const name of names) {
    const n = enc.encode(name);
    const local = new Uint8Array(30 + n.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(26, n.length, true);
    local.set(n, 30);
    const central = new Uint8Array(46 + n.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(28, n.length, true);
    cv.setUint32(42, offset, true);
    central.set(n, 46);
    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }
  const cd = join(...centrals);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, names.length, true);
  ev.setUint16(10, names.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  return join(...locals, cd, eocd);
}
const office = (main: string, extra: string[] = []) => zip(["[Content_Types].xml", main, ...extra]);

const FILES = {
  pdf: { type: "application/pdf", body: enc.encode("%PDF-1.7\nx\n%%EOF\n") },
  docx: {
    type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    body: office("word/document.xml"),
  },
  xlsx: {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    body: office("xl/workbook.xml"),
  },
  pptx: {
    type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    body: office("ppt/presentation.xml"),
  },
  png: {
    type: "image/png",
    body: join(
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      [0, 0, 0, 13],
      "IHDR",
      new Uint8Array(17),
      [0, 0, 0, 0],
      "IEND",
      [0xae, 0x42, 0x60, 0x82],
    ),
  },
  jpeg: {
    type: "image/jpeg",
    body: join([0xff, 0xd8, 0xff, 0xe0], new Uint8Array(20), [0xff, 0xd9]),
  },
};
const MATERIAL = "0b7c3e1a-1111-4111-8111-111111111111";
const SNAP = `verifying/${"a".repeat(64)}/1796109952050123`;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A bucket with one snapshot carrying the database's expectations as metadata. */
function bucketWith(
  body: Uint8Array,
  type: string,
  meta: Partial<Record<string, string>> = {},
  name = SNAP,
) {
  const fake = createFakeS3({ lambda: "manual" });
  fake.objects.set(name, {
    body,
    contentType: type,
    eTag: "etag-snap",
    metadata: Object.fromEntries(
      Object.entries({
        [M.material]: MATERIAL,
        [M.expectedSize]: String(body.length),
        [M.expectedType]: type,
        ...meta,
      }).filter(([, v]) => v !== undefined),
    ) as Record<string, string>,
    tags: {},
  });
  return fake;
}
const s3Event = (key: string, eTag = "etag-snap", bucket = "ct-files") => ({
  Records: [
    {
      eventSource: "aws:s3",
      eventName: "ObjectCreated:Copy",
      s3: { bucket: { name: bucket }, object: { key, eTag } },
    },
  ],
});
const run = (fake: ReturnType<typeof createFakeS3>, event: unknown = s3Event(SNAP)) =>
  handleEvent(event, fake.processor, { info() {}, warn() {} });

describe("valid files -> clean, with the SHA-256 of exactly the checked bytes", () => {
  it.each(Object.entries(FILES))("%s", async (_kind, file) => {
    const fake = bucketWith(file.body, file.type);
    expect(await run(fake)).toEqual([{ kind: "clean", objectName: SNAP, sha256: sha(file.body) }]);
    expect(fake.objects.get(SNAP)!.tags).toEqual({
      [T.status]: "clean",
      [T.sha256]: sha(file.body),
      [T.etag]: "etag-snap",
      [T.material]: MATERIAL,
    });
  });
});

describe("invalid files -> rejected, never clean", () => {
  it.each([
    [
      "invalid signature (HTML declared as PDF)",
      enc.encode("<!doctype html><p>x</p>"),
      "application/pdf",
      "signature-mismatch",
    ],
    [
      "incorrect structure (plain ZIP as DOCX)",
      zip(["readme.txt"]),
      FILES.docx.type,
      "signature-mismatch",
    ],
    ["incorrect structure (XLSX as DOCX)", FILES.xlsx.body, FILES.docx.type, "signature-mismatch"],
    [
      "macros",
      office("word/document.xml", ["word/vbaProject.bin"]),
      FILES.docx.type,
      "macros-not-allowed",
    ],
    ["truncated PDF", enc.encode("%PDF-1.7\nno end"), "application/pdf", "malformed"],
    ["unsupported type (HTML)", enc.encode("<html></html>"), "text/html", "unsupported-type"],
    ["unsupported type (SVG)", enc.encode("<svg/>"), "image/svg+xml", "unsupported-type"],
  ])("%s", async (_label, body, type, reason) => {
    const fake = bucketWith(body, type);
    expect(await run(fake)).toEqual([{ kind: "rejected", objectName: SNAP, reason }]);
    const tags = fake.objects.get(SNAP)!.tags;
    expect(tags[T.status]).toBe("rejected");
    expect(tags[T.reason]).toBe(reason);
    expect(tags[T.sha256]).toBeUndefined();
  });

  it("too large: rejected from the object size, without reading it", async () => {
    const big = new Uint8Array(25 * MB + 1);
    big.set(FILES.pdf.body);
    const fake = bucketWith(big, "application/pdf");
    let reads = 0;
    const getObject = fake.processor.getObject;
    fake.processor.getObject = async (i) => {
      reads++;
      return getObject(i);
    };
    expect(await run(fake)).toEqual([{ kind: "rejected", objectName: SNAP, reason: "too-large" }]);
    expect(reads).toBe(0);
  });

  it("size or metadata not as the database expects: rejected", async () => {
    expect(
      await run(bucketWith(FILES.pdf.body, "application/pdf", { [M.expectedSize]: "999" })),
    ).toEqual([{ kind: "rejected", objectName: SNAP, reason: "size-mismatch" }]);
    expect(
      await run(bucketWith(FILES.pdf.body, "application/pdf", { [M.material]: undefined })),
    ).toEqual([{ kind: "rejected", objectName: SNAP, reason: "missing-metadata" }]);
    expect(
      await run(bucketWith(FILES.pdf.body, "application/pdf", { [M.material]: "not-a-uuid" })),
    ).toEqual([{ kind: "rejected", objectName: SNAP, reason: "missing-metadata" }]);
  });

  it("a rejected snapshot is never turned clean by later events", async () => {
    const fake = bucketWith(enc.encode("<html>"), "application/pdf");
    await run(fake);
    expect(await run(fake)).toEqual([{ kind: "duplicate", objectName: SNAP }]);
    expect(fake.objects.get(SNAP)!.tags[T.status]).toBe("rejected");
  });
});

describe("events", () => {
  it.each([
    ["not an object", null, "malformed-event"],
    ["a string", "hello", "malformed-event"],
    ["no records", {}, "malformed-event"],
    [
      "a delete event",
      { Records: [{ eventSource: "aws:s3", eventName: "ObjectRemoved:Delete", s3: {} }] },
      "not-object-created",
    ],
    [
      "another source",
      { Records: [{ eventSource: "aws:sqs", eventName: "ObjectCreated:Put" }] },
      "not-object-created",
    ],
    ["outside verifying/", s3Event("files/abc"), "not-a-snapshot"],
    ["incoming/ (a replayable upload)", s3Event(`incoming/${"a".repeat(64)}`), "not-a-snapshot"],
    ["path tricks", s3Event(`verifying/../files/${"a".repeat(64)}`), "not-a-snapshot"],
    ["bad bucket", s3Event(SNAP, "e", "Bad_Bucket"), "bad-bucket"],
    [
      "direct event, bad material id",
      { materialId: "x", bucket: "ct-files", objectName: SNAP },
      "bad-material-id",
    ],
  ])("%s -> skipped (%s), nothing read or tagged", async (_label, event, reason) => {
    const fake = bucketWith(FILES.pdf.body, "application/pdf");
    expect(await run(fake, event)).toEqual([{ kind: "skipped", objectName: null, reason }]);
    expect(fake.objects.get(SNAP)!.tags).toEqual({});
  });

  it("accepts the direct form and URL-encoded S3 keys", () => {
    expect(
      parseEvent({ materialId: MATERIAL, bucket: "ct-files", objectName: SNAP, eTag: '"e1"' }),
    ).toEqual({
      requests: [{ bucket: "ct-files", objectName: SNAP, eTag: "e1" }],
      skipped: [],
    });
    expect(parseEvent(s3Event(SNAP.replace(/\//g, "%2F"))).requests[0].objectName).toBe(SNAP);
  });

  it("missing object (already decided and deleted): skipped, no error, no tags anywhere", async () => {
    const fake = createFakeS3({ lambda: "manual" });
    expect(await run(fake)).toEqual([
      { kind: "skipped", objectName: SNAP, reason: "missing-object" },
    ]);
    expect(fake.objects.size).toBe(0);
  });
});

describe("idempotency, retries and stale events", () => {
  it("duplicate events: the first result stays, nothing is recomputed", async () => {
    const fake = bucketWith(FILES.pdf.body, "application/pdf");
    await run(fake);
    const tags = { ...fake.objects.get(SNAP)!.tags };
    expect(await run(fake)).toEqual([{ kind: "duplicate", objectName: SNAP }]);
    expect(await run(fake, { materialId: MATERIAL, bucket: "ct-files", objectName: SNAP })).toEqual(
      [{ kind: "duplicate", objectName: SNAP }],
    );
    expect(fake.objects.get(SNAP)!.tags).toEqual(tags);
  });

  it("temporary failure: the invocation throws (Lambda retries); the retry tags it", async () => {
    const fake = bucketWith(FILES.pdf.body, "application/pdf");
    fake.failNextLambdaReads(1);
    await expect(run(fake)).rejects.toThrow("SlowDown");
    expect(fake.objects.get(SNAP)!.tags).toEqual({}); // nothing half-written
    expect(await run(fake)).toEqual([
      { kind: "clean", objectName: SNAP, sha256: sha(FILES.pdf.body) },
    ]);
  });

  it("an event for an older object version (ETag differs) changes nothing", async () => {
    const fake = bucketWith(FILES.pdf.body, "application/pdf");
    expect(await run(fake, s3Event(SNAP, "etag-old"))).toEqual([
      { kind: "skipped", objectName: SNAP, reason: "etag-changed" },
    ]);
    expect(fake.objects.get(SNAP)!.tags).toEqual({});
  });

  it("tags only the snapshot named in the event - never another attempt or the final object", async () => {
    const OTHER = `verifying/${"a".repeat(64)}/1796109952059999`; // a newer claim's snapshot
    const FINAL = `files/${"b".repeat(64)}`;
    const fake = bucketWith(FILES.pdf.body, "application/pdf");
    fake.objects.set(OTHER, { ...fake.objects.get(SNAP)!, eTag: "etag-other", tags: {} });
    fake.objects.set(FINAL, { ...fake.objects.get(SNAP)!, eTag: "etag-final", tags: {} });
    await run(fake);
    expect(fake.objects.get(SNAP)!.tags[T.status]).toBe("clean");
    expect(fake.objects.get(OTHER)!.tags).toEqual({});
    expect(fake.objects.get(FINAL)!.tags).toEqual({});
  });

  it("the recorded hash is of the bytes read, and the ETag of the version read", async () => {
    const fake = bucketWith(FILES.png.body, "image/png");
    const outcome = await processSnapshot(
      { bucket: "ct-files", objectName: SNAP, eTag: null },
      fake.processor,
      { info() {}, warn() {} },
    );
    expect(outcome).toEqual({ kind: "clean", objectName: SNAP, sha256: sha(FILES.png.body) });
    expect(fake.objects.get(SNAP)!.tags[T.etag]).toBe("etag-snap");
  });
});
