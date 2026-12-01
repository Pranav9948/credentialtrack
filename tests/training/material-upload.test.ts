import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  FINALIZE_POLL,
  declaredMimeType,
  uploadMaterial,
  type UploadDeps,
  type UploadState,
} from "@/app/org/[slug]/_training/material-upload";
import type { Material } from "@/server/training/materials";

/**
 * Stage 9.6: the browser upload flow (material-upload.ts) with fake HTTP/upload functions, and
 * a server render of the staff materials section - no browser, no network.
 */
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/app/org/[slug]/_training/actions", () => ({
  archiveMaterialAction: vi.fn(),
  updateMaterialAction: vi.fn(),
}));

const SLUG = "acme";
const COURSE = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const OLD = "33333333-3333-4333-8333-333333333333";
const SECRET_FIELDS = { token: "v1.SECRET-UPLOAD-TOKEN.sig" };
const pdf = { name: "Guide.pdf", type: "application/pdf", size: 1234 };

type Reply = { status: number; body: unknown };
function fakeDeps(replies: Record<string, Reply | Reply[]>, upload = { ok: true, status: 204 }) {
  const calls: { url: string; body: unknown }[] = [];
  const posts: { url: string; fields: Record<string, string> }[] = [];
  const deps: UploadDeps = {
    request: async (url, body) => {
      calls.push({ url, body });
      const key = Object.keys(replies).find((k) => url.endsWith(k));
      if (!key) throw new Error(`unexpected ${url}`);
      const r = replies[key];
      return Array.isArray(r) ? (r.length > 1 ? r.shift()! : r[0]) : r;
    },
    postForm: async (url, fields, _file, onProgress) => {
      posts.push({ url, fields: { ...fields } });
      onProgress(0.5);
      onProgress(1);
      return upload;
    },
    sleep: vi.fn(async () => {}),
  };
  return { deps, calls, posts };
}
const ok = (data: unknown, status = 200): Reply => ({ status, body: { data } });
const material = (status: string, rejectionReason: string | null = null) => ({
  id: NEW,
  status,
  rejectionReason,
});
const happy = () => ({
  "/materials": ok(material("pending_upload"), 201),
  [`/materials/${NEW}/upload`]: ok({
    material: material("pending_upload"),
    upload: { method: "POST", url: "/api/files/local-upload", fields: SECRET_FIELDS },
  }),
  [`/materials/${NEW}/finalize`]: ok(material("available")),
});
const create = {
  kind: "create" as const,
  courseId: COURSE,
  moduleId: null,
  title: "Guide",
  description: "",
};

describe("uploadMaterial", () => {
  it("create -> upload form -> direct upload with progress -> finalize -> done", async () => {
    const { deps, calls, posts } = fakeDeps(happy());
    const states: UploadState[] = [];
    const result = await uploadMaterial(SLUG, create, pdf, (s) => states.push(s), deps);
    expect(result).toMatchObject({
      phase: "done",
      materialId: NEW,
      message: "The material is available.",
    });
    expect(calls.map((c) => c.url)).toEqual([
      "/api/v1/orgs/acme/materials",
      `/api/v1/orgs/acme/materials/${NEW}/upload`,
      `/api/v1/orgs/acme/materials/${NEW}/finalize`,
    ]);
    expect(calls[0].body).toEqual({
      courseId: COURSE,
      title: "Guide",
      file: { name: "Guide.pdf", type: "application/pdf", size: 1234 },
    });
    expect(calls[2].body).toEqual({});
    expect(posts).toEqual([{ url: "/api/files/local-upload", fields: SECRET_FIELDS }]);
    expect(states.map((s) => s.phase)).toEqual(
      expect.arrayContaining(["checking", "creating", "uploading", "verifying", "done"]),
    );
    expect(states.filter((s) => s.phase === "uploading").map((s) => s.progress)).toContain(0.5);
    // The upload form (url + token) never reaches the state the UI renders.
    expect(JSON.stringify(states)).not.toMatch(/SECRET-UPLOAD-TOKEN|local-upload/);
  });

  it("replace: uses the replace route and finalizes with replacesMaterialId", async () => {
    const { deps, calls } = fakeDeps({
      [`/materials/${OLD}/replace`]: ok(
        { material: material("pending_upload"), replacesMaterialId: OLD },
        201,
      ),
      [`/materials/${NEW}/upload`]: happy()[`/materials/${NEW}/upload`],
      [`/materials/${NEW}/finalize`]: ok(material("available")),
    });
    const result = await uploadMaterial(
      SLUG,
      { kind: "replace", materialId: OLD, title: "", description: "" },
      pdf,
      () => {},
      deps,
    );
    expect(result.phase).toBe("done");
    expect(result.message).toMatch(/previous one has been archived/);
    expect(calls[0]).toEqual({
      url: `/api/v1/orgs/acme/materials/${OLD}/replace`,
      body: { file: { name: "Guide.pdf", type: "application/pdf", size: 1234 } },
    });
    expect(calls.at(-1)?.body).toEqual({ replacesMaterialId: OLD });
  });

  it("checks the file before contacting the server", async () => {
    const { deps, calls } = fakeDeps(happy());
    for (const [file, text] of [
      [{ name: "page.html", type: "text/html", size: 10 }, "not allowed"],
      [{ name: "big.pdf", type: "application/pdf", size: 26 * 1024 * 1024 }, "too large"],
      [{ name: "empty.pdf", type: "application/pdf", size: 0 }, "empty"],
      [{ name: "x.zip", type: "application/zip", size: 10 }, "not allowed"],
    ] as const) {
      const result = await uploadMaterial(SLUG, create, file, () => {}, deps);
      expect(result.phase).toBe("failed");
      expect(result.message).toContain(text);
      expect(result.fieldErrors?.file).toBe(result.message);
    }
    expect(calls).toEqual([]);
  });

  it("an empty browser MIME type is taken from the extension (e.g. .docx)", () => {
    expect(declaredMimeType({ name: "Notes.DOCX", type: "", size: 1 })).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(declaredMimeType({ name: "a.pdf", type: "application/pdf", size: 1 })).toBe(
      "application/pdf",
    );
  });

  it("shows the server's validation message and field errors", async () => {
    const { deps } = fakeDeps({
      "/materials": {
        status: 400,
        body: {
          error: {
            message: "Please check the highlighted fields.",
            fieldErrors: { title: "Please enter a title." },
          },
        },
      },
    });
    const result = await uploadMaterial(SLUG, create, pdf, () => {}, deps);
    expect(result).toMatchObject({
      phase: "failed",
      message: "Please check the highlighted fields.",
      fieldErrors: { title: "Please enter a title." },
    });
  });

  it("upload failure, storage off, rate limit: clear messages", async () => {
    const failedUpload = fakeDeps(happy(), { ok: false, status: 403 });
    expect((await uploadMaterial(SLUG, create, pdf, () => {}, failedUpload.deps)).message).toMatch(
      /upload failed \(403\)/,
    );
    const off = fakeDeps({
      "/materials": {
        status: 503,
        body: { error: { message: "File uploads are not available right now." } },
      },
    });
    expect((await uploadMaterial(SLUG, create, pdf, () => {}, off.deps)).message).toBe(
      "File uploads are not available right now.",
    );
    const limited = fakeDeps({
      "/materials": {
        status: 429,
        body: { error: { message: "Too many uploads in a short time." } },
      },
    });
    expect((await uploadMaterial(SLUG, create, pdf, () => {}, limited.deps)).message).toMatch(
      /Too many/,
    );
  });

  it("rejected by the server's file check: the reason in plain words", async () => {
    const { deps } = fakeDeps({
      ...happy(),
      [`/materials/${NEW}/finalize`]: ok(material("rejected", "signature-mismatch")),
    });
    expect(await uploadMaterial(SLUG, create, pdf, () => {}, deps)).toMatchObject({
      phase: "failed",
      message: "The file's content does not match its type.",
    });
  });

  it("keeps asking while 'processing'; gives a clear message if it takes too long", async () => {
    const later = fakeDeps({
      ...happy(),
      [`/materials/${NEW}/finalize`]: [
        ok(material("processing")),
        ok(material("processing")),
        ok(material("available")),
      ],
    });
    expect((await uploadMaterial(SLUG, create, pdf, () => {}, later.deps)).phase).toBe("done");
    expect(later.deps.sleep).toHaveBeenCalledTimes(2);

    const never = fakeDeps({
      ...happy(),
      [`/materials/${NEW}/finalize`]: ok(material("processing")),
    });
    const result = await uploadMaterial(SLUG, create, pdf, () => {}, never.deps);
    expect(result).toMatchObject({ phase: "failed" });
    expect(result.message).toMatch(/still being checked/);
    expect(never.calls.filter((c) => c.url.endsWith("/finalize"))).toHaveLength(
      FINALIZE_POLL.attempts,
    );
  });
});

describe("staff materials section (server render)", () => {
  const KEY = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f/9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
  const row = (
    id: string,
    status: Material["status"],
    extra: Partial<Material> = {},
  ): Material => ({
    id,
    programId: "p",
    courseId: COURSE,
    moduleId: null,
    title: `Title ${status}`,
    description: null,
    status,
    fileName: "guide.pdf",
    mimeType: "application/pdf",
    sizeBytes: 2048,
    sha256: null,
    rejectionReason: status === "rejected" ? "macros-not-allowed" : null,
    uploadedByUserId: null,
    createdAt: new Date("2026-12-01T10:00:00Z"),
    updatedAt: new Date("2026-12-01T10:00:00Z"),
    ...extra,
  });

  it("open links only for available/archived (via the checked route); no keys, no storage URLs", async () => {
    const { MaterialsSection } = await import("@/app/org/[slug]/_training/materials-section");
    const html = renderToString(
      createElement(MaterialsSection, {
        slug: SLUG,
        courseId: COURSE,
        materials: [
          row("a1111111-1111-4111-8111-111111111111", "available"),
          row("b1111111-1111-4111-8111-111111111111", "archived"),
          row("c1111111-1111-4111-8111-111111111111", "pending_upload"),
          row("d1111111-1111-4111-8111-111111111111", "rejected"),
        ],
        modules: [],
        moduleNames: new Map(),
        canManage: true,
        courseArchived: false,
      }),
    );
    const links = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    expect(links).toEqual([
      "/org/acme/materials/a1111111-1111-4111-8111-111111111111/open",
      "/org/acme/materials/b1111111-1111-4111-8111-111111111111/open",
    ]);
    expect(html).toContain("Office files with macros are not allowed.");
    expect(html).toContain("2.0 KB");
    expect(html).not.toContain(KEY);
    expect(html).not.toMatch(/api\/files|amazonaws|cloudfront|Signature=|storage_key|storageKey/i);
  });
});
