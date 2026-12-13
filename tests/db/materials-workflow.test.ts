import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createFakeS3 } from "../fake-s3";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 9.4 + 9.5 end to end: the material service, the upload workflow, the API routes, the
 * local upload/download endpoints and the secure open route - against the real test database
 * (restricted app role, RLS) and the LOCAL storage driver in a temp folder; the AWS path with a
 * mocked S3 client and a throwaway CloudFront key. No network, no AWS.
 */
const MB = 1024 * 1024;
const enc = new TextEncoder();
const PDF = enc.encode("%PDF-1.7\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
const HTML = enc.encode(
  "<!doctype html><script>alert(document.cookie)</script>".padEnd(PDF.length, " "),
);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe.skipIf(!hasTestDatabase)("materials: upload workflow and secure access", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  let svc: typeof import("@/server/training/materials");
  let access: typeof import("@/server/training/material-access");
  let storageConfig: typeof import("@/server/storage/config");
  let limits: typeof import("@/server/training/upload-limits");
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let LocalFileStorage: typeof import("@/server/storage/local").LocalFileStorage;
  let routes: Record<string, Record<string, Handler>>;
  let admin: pg.Client;
  let dir: string;
  let clock: number;
  let storage: InstanceType<typeof import("@/server/storage/local").LocalFileStorage>;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => {
    const sub = `t945-${run}-${label}`;
    return { id: id(), sub, email: `${sub}@example.com`, name: `M ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    active: mk("active"),
    completed: mk("completed"),
    withdrawn: mk("withdrawn"),
    none: mk("none"),
    other: mk("other"),
    bOwner: mk("bowner"),
    bLearner: mk("blearner"),
    qOwner: mk("qowner"),
  };
  type Who = keyof typeof U;
  const A = { id: id(), slug: `t945-${run}-a` };
  const B = { id: id(), slug: `t945-${run}-b` };
  const Q = { id: id(), slug: `t945-${run}-q` };
  const [P, PArch, P2, PB, PQ] = [id(), id(), id(), id(), id()];
  const [C1, CArch, C2, CPA, CB, CQ] = [id(), id(), id(), id(), id(), id()];
  const [M1, MArch, M2] = [id(), id(), id()];
  const [K, K2, KPA, KB] = [id(), id(), id(), id()];
  const MAT: Record<string, { id: string; key: string }> = {};

  const actor = (u: Who, org = A) => ({ user: { id: U[u].id }, org: { id: org.id } });
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const audits = async (target: string) =>
    (
      await q(
        "SELECT action, actor_user_id, organization_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, action",
        [target],
      )
    ).rows as {
      action: string;
      actor_user_id: string;
      organization_id: string;
      details: Record<string, unknown>;
    }[];
  const statusOf = async (m: string) =>
    (await q("SELECT status, rejection_reason, sha256 FROM materials WHERE id = $1", [m])).rows[0];
  const keyOf = async (m: string) =>
    (await q("SELECT storage_key FROM materials WHERE id = $1", [m])).rows[0].storage_key as string;
  /** Superuser only, bypassing triggers: move a material's creation time into the past. */
  const age = async (m: string, minutes: number) => {
    await q("SET session_replication_role = replica");
    await q(`UPDATE materials SET created_at = now() - make_interval(mins => $2) WHERE id = $1`, [
      m,
      minutes,
    ]);
    await q("SET session_replication_role = origin");
  };
  /** Superuser: a material that has gone through the pipeline to `status` (file stored). */
  async function fixture(
    name: string,
    status: string,
    o: {
      org?: string;
      program?: string;
      course?: string;
      module?: string | null;
      body?: Uint8Array;
    } = {},
  ) {
    const m = id();
    const body = o.body ?? PDF;
    await q(
      `INSERT INTO materials (id, organization_id, program_id, course_id, module_id, title, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1, $2, $3, $4, $5, $6, 'guide.pdf', 'application/pdf', $7, 'x')`,
      [
        m,
        o.org ?? A.id,
        o.program ?? P,
        o.course ?? C1,
        o.module ?? null,
        `Fixture ${name}`,
        body.length,
      ],
    );
    const key = await keyOf(m);
    if (status === "rejected") {
      await q(
        "UPDATE materials SET status = 'rejected', rejection_reason = 'abandoned' WHERE id = $1",
        [m],
      );
    } else if (status !== "pending_upload") {
      await q("UPDATE materials SET status = 'processing' WHERE id = $1", [m]);
      if (status !== "processing") {
        await q("UPDATE materials SET status = 'available', sha256 = $2 WHERE id = $1", [
          m,
          sha(body),
        ]);
        await storage.put("files", key, body, { contentType: "application/pdf" });
        if (status === "archived")
          await q("UPDATE materials SET status = 'archived' WHERE id = $1", [m]);
      }
    }
    MAT[name] = { id: m, key };
    return MAT[name];
  }

  async function cookieFor(u: Who) {
    const c = await helpers.sessionCookie(
      helpers.makeSession({
        user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
      }),
    );
    return `ct_session=${c.ct_session}`;
  }
  async function open(u: Who | null, materialId: string, slug = A.slug, query = "") {
    const headers = new Headers();
    if (u) headers.set("cookie", await cookieFor(u));
    const req = new NextRequest(
      `http://localhost:3000/org/${slug}/materials/${materialId}/open${query}`,
      { headers },
    );
    return routes.open.GET(req, { params: Promise.resolve({ slug, materialId }) });
  }
  async function api(
    route: string,
    method: string,
    u: Who,
    params: Record<string, string>,
    body?: unknown,
  ) {
    const headers = new Headers({ cookie: await cookieFor(u) });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest("http://localhost:3000/api/v1/x", {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const res = await routes[route][method](req, {
      params: Promise.resolve({ slug: A.slug, ...params }),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.status, body: (await res.json()) as any, text: "" };
  }
  const download = (url: string) => {
    const token = url.split("/api/files/local/")[1];
    return routes.download.GET(new NextRequest(`http://localhost:3000${url}`), {
      params: Promise.resolve({ token }),
    });
  };
  /** The browser's part: POST the form fields + file to the local upload endpoint. */
  async function browserUpload(
    upload: { url: string; fields: Record<string, string> },
    file: Uint8Array,
    name = "guide.pdf",
  ) {
    const form = new FormData();
    for (const [k, v] of Object.entries(upload.fields)) form.append(k, v);
    form.append("file", new Blob([Buffer.from(file)]), name);
    const body = new Request("http://x", { method: "POST", body: form });
    const raw = new Uint8Array(await body.arrayBuffer());
    const req = new NextRequest(`http://localhost:3000${upload.url}`, {
      method: "POST",
      headers: {
        "content-type": body.headers.get("content-type")!,
        "content-length": String(raw.length),
      },
      body: raw,
    });
    return routes.upload.POST(req, { params: Promise.resolve({}) });
  }
  const pdfInput = (over: Record<string, unknown> = {}) => ({
    courseId: C1,
    title: "Safety guide",
    file: { name: "Safety Guide.pdf", type: "application/pdf", size: PDF.length },
    ...over,
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    svc = await import("@/server/training/materials");
    access = await import("@/server/training/material-access");
    storageConfig = await import("@/server/storage/config");
    limits = await import("@/server/training/upload-limits");
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    ({ LocalFileStorage } = await import("@/server/storage/local"));
    routes = {
      create: await import("@/app/api/v1/orgs/[slug]/materials/route"),
      material: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/route"),
      startUpload: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/upload/route"),
      finalize: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/finalize/route"),
      archive: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/archive/route"),
      replace: await import("@/app/api/v1/orgs/[slug]/materials/[materialId]/replace/route"),
      open: await import("@/app/org/[slug]/materials/[materialId]/open/route"),
      upload: await import("@/app/api/files/local-upload/route"),
      download: await import("@/app/api/files/local/[token]/route"),
    } as unknown as Record<string, Record<string, Handler>>;

    dir = await mkdtemp(path.join(tmpdir(), "ct-materials-"));
    clock = Date.now();
    storage = new LocalFileStorage({
      rootDir: "files",
      secret: "f".repeat(40),
      cwd: dir,
      now: () => clock,
    });
    storageConfig.setFileStorageForTests(storage);

    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const [o, owner] of [
      [A, U.owner],
      [B, U.bOwner],
      [Q, U.qOwner],
    ] as const) {
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T945',$3)",
        [o.id, o.slug, owner.id],
      );
    }
    const member = (o: { id: string }, u: Who, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        U[u].id,
        role,
      ]);
    await member(A, "owner", "owner");
    await member(A, "coord", "coordinator");
    await member(A, "assessor", "assessor");
    for (const l of ["active", "completed", "withdrawn", "none", "other"] as const)
      await member(A, l, "learner");
    await member(B, "bOwner", "owner");
    await member(B, "bLearner", "learner");
    await member(Q, "qOwner", "owner");

    await q(
      `INSERT INTO programs (id, organization_id, name) VALUES
         ($1,$6,'P'), ($2,$6,'P archived'), ($3,$6,'P2'), ($4,$7,'PB'), ($5,$8,'PQ')`,
      [P, PArch, P2, PB, PQ, A.id, B.id, Q.id],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1,$7,$8,'C1',0), ($2,$7,$8,'C archived',1), ($3,$7,$9,'C2',0), ($4,$7,$10,'CPA',0),
         ($5,$11,$12,'CB',0), ($6,$13,$14,'CQ',0)`,
      [C1, CArch, C2, CPA, CB, CQ, A.id, P, P2, PArch, B.id, PB, Q.id, PQ],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position) VALUES
         ($1,$4,$5,'M1',0), ($2,$4,$5,'M archived',1), ($3,$4,$6,'M2',0)`,
      [M1, MArch, M2, A.id, C1, C2],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1,$5,$6,'K','2026-11-01','2027-03-01','active'), ($2,$5,$7,'K2','2026-11-01','2027-03-01','active'),
         ($3,$5,$8,'KPA','2026-11-01','2027-03-01','active'), ($4,$9,$10,'KB','2026-11-01','2027-03-01','active')`,
      [K, K2, KPA, KB, A.id, P, P2, PArch, B.id, PB],
    );
    const ctx = (u: Who, o: { id: string }) =>
      q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        U[u].id,
        o.id,
      ]);
    const enrol = async (cohort: string, u: Who) =>
      (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, cohort, U[u].id],
        )
      ).rows[0].id as string;
    await ctx("owner", A);
    await enrol(K, "active");
    const done = await enrol(K, "completed");
    const gone = await enrol(K, "withdrawn");
    await enrol(K2, "other");
    await enrol(KPA, "active");
    await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [done]);
    await q("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [gone]);
    await ctx("bOwner", B);
    await q("INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3)", [
      B.id,
      KB,
      U.bLearner.id,
    ]);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    await fixture("available", "available");
    await fixture("module", "available", { module: M1 });
    await fixture("archived", "archived");
    await fixture("pending", "pending_upload");
    await fixture("processing", "processing");
    await fixture("rejected", "rejected");
    await fixture("archivedCourse", "available", { course: CArch });
    await fixture("archivedModule", "available", { module: MArch });
    await fixture("archivedProgram", "available", { program: PArch, course: CPA });
    await fixture("otherProgram", "available", { program: P2, course: C2 });
    await fixture("orgB", "available", { org: B.id, program: PB, course: CB });
    await q("UPDATE courses SET status = 'archived' WHERE id = $1", [CArch]);
    await q("UPDATE modules SET status = 'archived' WHERE id = $1", [MArch]);
    await q("SET session_replication_role = replica"); // fixture only: archive a program with a cohort
    await q("UPDATE programs SET status = 'archived' WHERE id = $1", [PArch]);
    await q("SET session_replication_role = origin");
  });

  beforeEach(() => {
    limits.resetUploadLimits();
    storageConfig.setFileStorageForTests(storage);
    clock = Date.now();
  });

  afterAll(async () => {
    storageConfig.setFileStorageForTests(undefined);
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, Q.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t945-${run}-%`]);
    await admin.end();
    await client.closeDb();
    await rm(dir, { recursive: true, force: true });
  });

  // ================================================================ 9.4 upload workflow
  describe("9.4 create, upload, finalize (API routes + local driver)", () => {
    it("the whole happy path: create -> upload form -> browser upload -> finalize -> available", async () => {
      const created = await api(
        "create",
        "POST",
        "coord",
        {},
        pdfInput({ moduleId: M1, description: "Read first" }),
      );
      expect(created.status).toBe(201);
      const m = created.body.data;
      expect(m).toMatchObject({
        status: "pending_upload",
        programId: P, // from the course, not from the request
        courseId: C1,
        moduleId: M1,
        fileName: "Safety Guide.pdf",
        mimeType: "application/pdf",
        sizeBytes: PDF.length,
        uploadedByUserId: U.coord.id,
      });
      const key = await keyOf(m.id);
      expect(JSON.stringify(created.body)).not.toContain(key);
      expect(created.body.data).not.toHaveProperty("storageKey");

      const started = await api("startUpload", "POST", "coord", { materialId: m.id });
      expect(started.status).toBe(200);
      const upload = started.body.data.upload;
      expect(upload).toMatchObject({ method: "POST", url: "/api/files/local-upload" });
      expect(Object.keys(upload.fields)).toEqual(["token"]);
      expect(JSON.stringify(started.body)).not.toContain(key);
      expect(JSON.stringify(started.body)).not.toContain(A.id);
      const lifetime = new Date(upload.expiresAt).getTime() - clock; // whole seconds
      expect(lifetime).toBeGreaterThan(10 * 60_000 - 1000);
      expect(lifetime).toBeLessThanOrEqual(10 * 60_000);

      expect((await browserUpload(upload, PDF)).status).toBe(204);
      expect(await storage.head("incoming", key)).not.toBeNull();

      const finalized = await api("finalize", "POST", "coord", { materialId: m.id }, {});
      expect(finalized.status).toBe(200);
      expect(finalized.body.data).toMatchObject({
        status: "available",
        sha256: sha(PDF),
        rejectionReason: null,
      });
      expect(await storage.head("incoming", key)).toBeNull();
      expect((await storage.head("files", key))?.sizeBytes).toBe(PDF.length);

      // Repeating finalize changes nothing and adds no audit row.
      const again = await api("finalize", "POST", "coord", { materialId: m.id }, {});
      expect(again.body.data.status).toBe("available");
      expect((await audits(m.id)).map((a) => a.action)).toEqual([
        "material.created",
        "material.upload_started",
        "material.upload_finalized",
      ]);
      for (const a of await audits(m.id)) {
        expect(a).toMatchObject({ actor_user_id: U.coord.id, organization_id: A.id });
        expect(JSON.stringify(a.details)).not.toMatch(/token|api\/files|storage|v1\./);
      }
    });

    it("only managers: assessors and learners are refused; other organizations do not exist", async () => {
      expect((await api("create", "POST", "assessor", {}, pdfInput())).status).toBe(403);
      expect((await api("create", "POST", "active", {}, pdfInput())).status).toBe(403);
      expect(
        (await api("startUpload", "POST", "assessor", { materialId: MAT.pending.id })).status,
      ).toBe(403);
      // A course of organization B through organization A: not found.
      expect((await api("create", "POST", "coord", {}, pdfInput({ courseId: CB }))).status).toBe(
        404,
      );
      expect((await api("material", "GET", "coord", { materialId: MAT.orgB.id })).status).toBe(404);
    });

    it("validates the declared file, the module and the input", async () => {
      const bad = async (file: Record<string, unknown>) =>
        (await api("create", "POST", "coord", {}, pdfInput({ file }))).status;
      expect(await bad({ name: "page.html", type: "text/html", size: 10 })).toBe(400);
      expect(await bad({ name: "x.svg", type: "image/svg+xml", size: 10 })).toBe(400);
      expect(await bad({ name: "x.zip", type: "application/zip", size: 10 })).toBe(400);
      expect(await bad({ name: "x.pdf.exe", type: "application/pdf", size: 10 })).toBe(400);
      expect(await bad({ name: "big.pdf", type: "application/pdf", size: 25 * MB + 1 })).toBe(400);
      expect(await bad({ name: "big.png", type: "image/png", size: 10 * MB + 1 })).toBe(400);
      expect((await api("create", "POST", "coord", {}, pdfInput({ moduleId: M2 }))).status).toBe(
        400,
      ); // module of C2
      expect((await api("create", "POST", "coord", {}, pdfInput({ storageKey: "x" }))).status).toBe(
        400,
      ); // unknown field
      expect((await api("create", "POST", "coord", {}, pdfInput({ courseId: CArch }))).status).toBe(
        422,
      );
    });

    it("repeating an identical create returns the same material (one reservation)", async () => {
      const input = pdfInput({ file: { name: "same.pdf", type: "application/pdf", size: 4321 } });
      const [a, b] = await Promise.all([
        svc.createMaterial(actor("owner"), input),
        svc.createMaterial(actor("owner"), input),
      ]);
      expect(a.material.id).toBe(b.material.id);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      const { rows } = await q(
        "SELECT count(*)::int AS n FROM materials WHERE organization_id = $1 AND file_name = 'same.pdf'",
        [A.id],
      );
      expect(rows[0].n).toBe(1);
    });

    it("finalize checks the stored file itself", async () => {
      const make = async (name: string, size = PDF.length) =>
        (
          await svc.createMaterial(
            actor("coord"),
            pdfInput({ file: { name, type: "application/pdf", size } }),
          )
        ).material;
      const tokenUpload = async (m: { id: string }, body: Uint8Array) => {
        const { upload } = await svc.startUpload(actor("coord"), m.id);
        return browserUpload(upload, body);
      };

      // Nothing uploaded yet: 422, still pending.
      const early = await make("early.pdf");
      await expect(svc.finalizeUpload(actor("coord"), early.id)).rejects.toThrow(
        "not been uploaded",
      );
      expect((await statusOf(early.id)).status).toBe("pending_upload");

      // HTML pretending to be a PDF (same size): rejected, file deleted, quota released.
      const fake = await make("fake.pdf", HTML.length);
      expect((await tokenUpload(fake, HTML)).status).toBe(204);
      const fakeKey = await keyOf(fake.id);
      expect(await svc.finalizeUpload(actor("coord"), fake.id)).toMatchObject({
        status: "rejected",
        rejectionReason: "signature-mismatch",
      });
      expect(await storage.head("incoming", fakeKey)).toBeNull();
      expect((await audits(fake.id)).at(-1)).toMatchObject({
        action: "material.upload_rejected",
        details: { reason: "signature-mismatch" },
      });

      // Wrong size slipped into storage (bypassing the upload endpoint): rejected.
      const size = await make("size.pdf");
      await storage.put("incoming", await keyOf(size.id), enc.encode("%PDF-1.7 short %%EOF"), {
        contentType: "application/pdf",
      });
      expect((await svc.finalizeUpload(actor("coord"), size.id)).rejectionReason).toBe(
        "size-mismatch",
      );

      // Stored with another content type: rejected.
      const type = await make("type.pdf");
      await storage.put("incoming", await keyOf(type.id), PDF, { contentType: "text/html" });
      expect((await svc.finalizeUpload(actor("coord"), type.id)).rejectionReason).toBe(
        "type-mismatch",
      );

      // Too late: rejected as expired.
      const late = await make("late.pdf");
      await tokenUpload(late, PDF);
      await age(late.id, 31);
      expect((await svc.finalizeUpload(actor("coord"), late.id)).rejectionReason).toBe(
        "upload-expired",
      );

      // Rejected materials stay rejected; nothing can make them available again.
      expect((await svc.finalizeUpload(actor("coord"), fake.id)).status).toBe("rejected");
      await expect(svc.updateMaterial(actor("coord"), fake.id, { title: "x" })).rejects.toThrow(
        "Rejected",
      );
    });

    it("finalize is safe under concurrency and resumes after a crash between move and commit", async () => {
      const m = (
        await svc.createMaterial(
          actor("owner"),
          pdfInput({ file: { name: "c.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      const { upload } = await svc.startUpload(actor("owner"), m.id);
      await browserUpload(upload, PDF);
      // Five at once: exactly one claims and verifies; the others get "processing" or the result.
      const results = await Promise.all(
        Array.from({ length: 5 }, () => svc.finalizeUpload(actor("owner"), m.id)),
      );
      expect(results.every((r) => r.status === "available" || r.status === "processing")).toBe(
        true,
      );
      expect(results.some((r) => r.status === "available")).toBe(true);
      expect(await statusOf(m.id)).toMatchObject({ status: "available", sha256: sha(PDF) });
      expect(
        (await audits(m.id)).filter((a) => a.action === "material.upload_finalized"),
      ).toHaveLength(1);
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("available");

      // Crash simulation: an earlier attempt published to "files" but its commit failed (row
      // still pending, upload still in "incoming"). The retry verifies a fresh snapshot and
      // publishes exactly that one, replacing the leftover.
      const r = (
        await svc.createMaterial(
          actor("owner"),
          pdfInput({ file: { name: "r.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      const rKey = await keyOf(r.id);
      await storage.put("files", rKey, HTML, { contentType: "application/pdf" }); // leftover
      await storage.put("incoming", rKey, PDF, { contentType: "application/pdf" });
      expect(await svc.finalizeUpload(actor("owner"), r.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF),
      });
      expect(await storage.readRange("files", rKey, 0, PDF.length)).toEqual(PDF);
      expect(await storage.head("incoming", rKey)).toBeNull();
    });

    it("a 'processing' claim blocks others; a stale claim (crashed worker) can be taken over", async () => {
      const m = (
        await svc.createMaterial(
          actor("owner"),
          pdfInput({ file: { name: "claim.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      await storage.put("incoming", await keyOf(m.id), PDF, { contentType: "application/pdf" });
      // A worker claimed it and crashed.
      await q("UPDATE materials SET status = 'processing' WHERE id = $1", [m.id]);
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("processing");
      // 6 minutes later the claim is stale and is taken over.
      await q("SET session_replication_role = replica");
      await q("UPDATE materials SET updated_at = now() - interval '6 minutes' WHERE id = $1", [
        m.id,
      ]);
      await q("SET session_replication_role = origin");
      expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF),
      });
    });

    it("never available if someone else decided while the file was being checked", async () => {
      const m = (
        await svc.createMaterial(
          actor("owner"),
          pdfInput({ file: { name: "race.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      const key = await keyOf(m.id);
      await storage.put("incoming", key, PDF, { contentType: "application/pdf" });
      // Cleanup rejects the material between the claim and the decision.
      const original = storage.readStaged.bind(storage);
      storage.readStaged = async (...args) => {
        await q(
          "UPDATE materials SET status = 'rejected', rejection_reason = 'abandoned' WHERE id = $1",
          [m.id],
        );
        return original(...args);
      };
      try {
        expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
          status: "rejected",
          rejectionReason: "abandoned",
          sha256: null,
        });
      } finally {
        storage.readStaged = original;
      }
      expect(await storage.head("files", key)).toBeNull(); // the promoted copy is removed
      expect(await storage.uploadsClosed(key)).toBe(true);
      expect(
        (await audits(m.id)).filter((a) => a.action === "material.upload_finalized"),
      ).toHaveLength(0);
    });

    it("upload replay: refused after rejection and after finalization; no file left behind", async () => {
      const make = async (name: string, size = PDF.length) =>
        (
          await svc.createMaterial(
            actor("coord"),
            pdfInput({ file: { name, type: "application/pdf", size } }),
          )
        ).material;

      // Rejected (HTML content), then the same still-valid token replayed with the "good" file.
      const bad = await make("replay-bad.pdf", HTML.length);
      const badUpload = (await svc.startUpload(actor("coord"), bad.id)).upload;
      expect((await browserUpload(badUpload, HTML)).status).toBe(204);
      expect((await svc.finalizeUpload(actor("coord"), bad.id)).status).toBe("rejected");
      const badKey = await keyOf(bad.id);
      expect((await browserUpload(badUpload, HTML)).status).toBe(409);
      expect(await storage.head("incoming", badKey)).toBeNull();
      expect(await storage.head("files", badKey)).toBeNull();

      // Finalized (available), then replayed: refused, the served file is unchanged.
      const good = await make("replay-good.pdf");
      const goodUpload = (await svc.startUpload(actor("coord"), good.id)).upload;
      await browserUpload(goodUpload, PDF);
      expect((await svc.finalizeUpload(actor("coord"), good.id)).status).toBe("available");
      const goodKey = await keyOf(good.id);
      expect((await browserUpload(goodUpload, PDF)).status).toBe(409);
      expect(await storage.head("incoming", goodKey)).toBeNull();
      // ... and after archiving too.
      await svc.archiveMaterial(actor("coord"), good.id);
      expect((await browserUpload(goodUpload, PDF)).status).toBe(409);
      expect(await storage.head("incoming", goodKey)).toBeNull();

      // Abandoned (cleanup), then replayed: refused.
      const gone = await make("replay-gone.pdf");
      const goneUpload = (await svc.startUpload(actor("coord"), gone.id)).upload;
      await age(gone.id, 31);
      expect(await svc.cleanupAbandonedUploads(actor("coord"))).toBeGreaterThanOrEqual(1);
      expect((await browserUpload(goneUpload, PDF)).status).toBe(409);
      expect(await storage.head("incoming", await keyOf(gone.id))).toBeNull();
    });

    it("repeated uploads: a valid token overwrites one object; invalid tokens never write", async () => {
      const m = (
        await svc.createMaterial(
          actor("coord"),
          pdfInput({ file: { name: "repeat.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      const key = await keyOf(m.id);
      const { upload } = await svc.startUpload(actor("coord"), m.id);
      const orgDir = path.join(dir, "files", "incoming", A.id);
      const { readdir } = await import("node:fs/promises");
      const filesFor = async () =>
        (await readdir(orgDir).catch(() => [] as string[])).filter((f) =>
          f.startsWith(key.split("/")[1]),
        );

      for (let i = 0; i < 3; i++) expect((await browserUpload(upload, PDF)).status).toBe(204);
      expect((await filesFor()).sort()).toEqual([key.split("/")[1], `${key.split("/")[1]}.json`]);

      await storage.delete("incoming", key);
      const forged = [
        `${upload.fields.token}x`,
        upload.fields.token.replace("v1.", "v2."),
        "v1.AAAA.BBBB",
        "",
      ];
      for (let i = 0; i < 20; i++) {
        const res = await browserUpload(
          { ...upload, fields: { token: forged[i % forged.length] } },
          PDF,
        );
        expect([400, 403]).toContain(res.status);
      }
      clock += 10 * 60_000; // expired
      for (let i = 0; i < 5; i++) expect((await browserUpload(upload, PDF)).status).toBe(403);
      clock = Date.now();
      expect(await filesFor()).toEqual([]);
    });

    it("AWS mode (mocked S3): the checked copy in files/ is what is served; never overwritten", async () => {
      const fake = createFakeS3({ lambda: "auto" });
      const s3 = fake.storage;
      const copies = {
        filter: (f: (to: string) => boolean) => fake.copies.map((c) => c.to).filter(f),
      };
      storageConfig.setFileStorageForTests(s3);
      const m = (
        await svc.createMaterial(
          actor("owner"),
          pdfInput({ file: { name: "s3.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      const key = await keyOf(m.id);
      // The browser's S3 POST lands in incoming/.
      await s3.put("incoming", key, PDF, { contentType: "application/pdf" });
      expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF),
      });
      expect(copies.filter((c) => c.startsWith("files/"))).toHaveLength(1);
      // A replayed S3 form (cannot be revoked) puts HTML into incoming/ afterwards: never served.
      await s3.put("incoming", key, HTML, { contentType: "application/pdf" });
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("available");
      expect(copies.filter((c) => c.startsWith("files/"))).toHaveLength(1);
      expect(await s3.readRange("files", key, 0, PDF.length)).toEqual(PDF);
    });

    it("the local upload endpoint enforces its token, the exact size and the size limit", async () => {
      const m = (
        await svc.createMaterial(
          actor("coord"),
          pdfInput({ file: { name: "u.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      const { upload } = await svc.startUpload(actor("coord"), m.id);
      expect((await browserUpload(upload, enc.encode("%PDF-1.7 wrong size %%EOF"))).status).toBe(
        400,
      );
      expect(
        (await browserUpload({ ...upload, fields: { token: `${upload.fields.token}x` } }, PDF))
          .status,
      ).toBe(403);
      clock += 10 * 60_000;
      expect((await browserUpload(upload, PDF)).status).toBe(403); // expired
      clock = Date.now();
      const huge = new NextRequest("http://localhost:3000/api/files/local-upload", {
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=x",
          "content-length": String(250 * MB), // over the largest limit (200 MB videos)
        },
        body: "x",
      });
      expect((await routes.upload.POST(huge, { params: Promise.resolve({}) })).status).toBe(413);
      // A download token is not an upload token.
      const link = await storage.createDownloadLink({
        key: MAT.available.key,
        fileName: "a.pdf",
        contentType: "application/pdf",
        disposition: "attachment",
      });
      expect(
        (
          await browserUpload(
            { url: upload.url, fields: { token: link.url.split("/").pop()! } },
            PDF,
          )
        ).status,
      ).toBe(403);
      expect(await storage.head("incoming", await keyOf(m.id))).toBeNull();
    });

    it("upload forms only for pending materials inside the upload window", async () => {
      expect(
        (await api("startUpload", "POST", "coord", { materialId: MAT.available.id })).status,
      ).toBe(422);
      const m = (
        await svc.createMaterial(
          actor("coord"),
          pdfInput({ file: { name: "w.pdf", type: "application/pdf", size: 99 } }),
        )
      ).material;
      await age(m.id, 11);
      expect((await api("startUpload", "POST", "coord", { materialId: m.id })).status).toBe(422);
    });

    it("storage turned off -> 503; rate limit -> 429", async () => {
      storageConfig.setFileStorageForTests(null);
      expect((await api("create", "POST", "coord", {}, pdfInput())).status).toBe(503);
      storageConfig.setFileStorageForTests(storage);
      for (let i = 0; i < limits.UPLOAD_RATE_LIMIT.max; i++) limits.takeUploadSlot(U.coord.id);
      expect((await api("create", "POST", "coord", {}, pdfInput())).status).toBe(429);
    });
  });

  // ======================================================= S3 finalization race (mocked S3)
  describe("9.4 S3 finalization race: verified == published, only the current claim publishes", () => {
    // A second valid PDF of the SAME size (the reserved size is fixed), and the HTML impostor.
    const PDF2 = enc.encode("%PDF-1.7\n2 0 obj << >> endobj\ntrailer << >>\n%%EOF\n");
    // (PDF2.length === PDF.length - the takeover test relies on it.)
    // An HTML impostor of EXACTLY the reserved size (so only the signature check can catch it).
    const EVIL = HTML.slice(0, PDF.length);

    /**
     * In-memory S3 (tests/fake-s3.ts) with the REAL Lambda running on every new snapshot, and a
     * one-shot hook that runs INSIDE the app's verification read.
     */
    async function mockS3(lambda: "auto" | "manual" = "auto") {
      const fake = createFakeS3({ lambda });
      const s3 = fake.storage;
      storageConfig.setFileStorageForTests(s3);
      const published = async (key: string) => s3.readRange("files", key, 0, PDF.length);
      const publications = () => fake.copies.filter((c) => c.to.startsWith("files/"));
      return { s3, objects: fake.objects, hooks: fake.readHooks, published, publications, fake };
    }
    const newMaterial = async (name: string) => {
      const { material } = await svc.createMaterial(
        actor("owner"),
        pdfInput({ file: { name, type: "application/pdf", size: PDF.length } }),
      );
      return { id: material.id, key: await keyOf(material.id) };
    };
    /** Superuser: make the current processing claim look 6 minutes old (crashed worker). */
    const makeClaimStale = async (id: string) => {
      await q("SET session_replication_role = replica");
      await q("UPDATE materials SET updated_at = now() - interval '6 minutes' WHERE id = $1", [id]);
      await q("SET session_replication_role = origin");
    };
    const finalizedAudits = async (id: string) =>
      (await audits(id)).filter((a) => a.action === "material.upload_finalized");

    it("upload form replayed DURING verification: the verified snapshot is what gets published", async () => {
      const { s3, hooks, published } = await mockS3();
      const m = await newMaterial("race-replay.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      // While the worker reads its snapshot, the manager replays the form with HTML.
      hooks.push(() => s3.put("incoming", m.key, EVIL, { contentType: "application/pdf" }));
      expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF),
      });
      expect(await published(m.key)).toEqual(PDF);
    });

    it("incoming changed between upload and verification: what is checked is what is served", async () => {
      const { s3, published } = await mockS3();
      // Replaced by another VALID file before finalize: that file is verified AND published.
      const a = await newMaterial("race-swap-valid.pdf");
      await s3.put("incoming", a.key, PDF, { contentType: "application/pdf" });
      await s3.put("incoming", a.key, PDF2, { contentType: "application/pdf" });
      expect((await svc.finalizeUpload(actor("owner"), a.id)).sha256).toBe(sha(PDF2));
      expect(await published(a.key)).toEqual(PDF2);
      // Replaced by HTML before finalize: rejected, nothing published.
      const b = await newMaterial("race-swap-html.pdf");
      await s3.put("incoming", b.key, PDF, { contentType: "application/pdf" });
      await s3.put("incoming", b.key, EVIL, { contentType: "application/pdf" });
      expect((await svc.finalizeUpload(actor("owner"), b.id)).rejectionReason).toBe(
        "signature-mismatch",
      );
      expect(await s3.head("files", b.key)).toBeNull();
    });

    it("claim takeover: the newer worker publishes; the stale worker finishing later changes nothing", async () => {
      const { s3, hooks, published, publications } = await mockS3();
      const m = await newMaterial("race-takeover.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      let newer: Awaited<ReturnType<typeof svc.finalizeUpload>> | null = null;
      // Worker A has claimed and snapshotted PDF. While it reads, the manager replays the form
      // (PDF2), the claim goes stale, and worker B takes over and completes.
      hooks.push(async () => {
        await s3.put("incoming", m.key, PDF2, { contentType: "application/pdf" });
        await makeClaimStale(m.id);
        newer = await svc.finalizeUpload(actor("owner"), m.id); // worker B
      });
      const stale = await svc.finalizeUpload(actor("owner"), m.id); // worker A, finishes last
      expect(newer).toMatchObject({ status: "available", sha256: sha(PDF2) });
      // A verified PDF but was no longer the current claim: it published nothing.
      expect(stale).toMatchObject({ status: "available", sha256: sha(PDF2) });
      expect(await published(m.key)).toEqual(PDF2);
      expect(await statusOf(m.id)).toMatchObject({ status: "available", sha256: sha(PDF2) });
      expect(publications()).toHaveLength(1);
      expect(await finalizedAudits(m.id)).toHaveLength(1);
    });

    it("a stale worker with a BAD snapshot cannot reject what the newer worker published", async () => {
      const { s3, hooks, published } = await mockS3();
      const m = await newMaterial("race-stale-bad.pdf");
      await s3.put("incoming", m.key, EVIL, { contentType: "application/pdf" }); // A snapshots HTML
      hooks.push(async () => {
        await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
        await makeClaimStale(m.id);
        await svc.finalizeUpload(actor("owner"), m.id); // B verifies and publishes PDF
      });
      const stale = await svc.finalizeUpload(actor("owner"), m.id);
      expect(stale).toMatchObject({ status: "available", sha256: sha(PDF) });
      expect(await published(m.key)).toEqual(PDF);
      expect((await audits(m.id)).some((a) => a.action === "material.upload_rejected")).toBe(false);
    });

    it("two workers at once: one publication, one audit, consistent checksum", async () => {
      const { s3, published, publications } = await mockS3();
      const m = await newMaterial("race-two.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      const results = await Promise.all([
        svc.finalizeUpload(actor("owner"), m.id),
        svc.finalizeUpload(actor("owner"), m.id),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(
        results.some((r) => r.status === "processing")
          ? ["available", "processing"]
          : ["available", "available"],
      );
      expect(publications()).toHaveLength(1);
      expect(await finalizedAudits(m.id)).toHaveLength(1);
      expect(await published(m.key)).toEqual(PDF);
      expect((await statusOf(m.id)).sha256).toBe(sha(PDF));
    });

    it("replay AFTER publication never changes the published file; snapshots are cleaned up", async () => {
      const { s3, objects, published, publications } = await mockS3();
      const m = await newMaterial("race-after.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      await svc.finalizeUpload(actor("owner"), m.id);
      await s3.put("incoming", m.key, EVIL, { contentType: "application/pdf" });
      for (let i = 0; i < 3; i++) await svc.finalizeUpload(actor("owner"), m.id);
      expect(await published(m.key)).toEqual(PDF);
      expect(publications()).toHaveLength(1);
      expect([...objects.keys()].filter((k) => k.startsWith("verifying/"))).toEqual([]);
    });

    it("published to files/ but the transaction failed: never served, recovered by takeover", async () => {
      const { s3, published, publications } = await mockS3();
      /** Simulates "the copy to files/ succeeded, then the database transaction failed". */
      const failAfterPublish = () => {
        const original = s3.publishStaged.bind(s3);
        s3.publishStaged = async (staged) => {
          await original(staged);
          throw new Error("simulated database failure after publish");
        };
        return () => (s3.publishStaged = original);
      };
      const openAs = (u: Who, id: string) =>
        access.openMaterial(
          { user: { id: U[u].id }, org: { id: A.id }, role: u === "owner" ? "owner" : "learner" },
          id,
          s3,
        );

      // (a) Recovers with the upload still there - replayed meanwhile with another valid file.
      const a = await newMaterial("orphan-valid.pdf");
      await s3.put("incoming", a.key, PDF, { contentType: "application/pdf" });
      let restore = failAfterPublish();
      await expect(svc.finalizeUpload(actor("owner"), a.id)).rejects.toThrow("simulated");
      restore();
      expect(await statusOf(a.id)).toMatchObject({ status: "processing", sha256: null });
      expect(await published(a.key)).toEqual(PDF); // the orphan exists ...
      expect((await openAs("owner", a.id)).ok).toBe(false); // ... but is never served
      expect((await openAs("active", a.id)).ok).toBe(false);
      // The claim is still fresh: other callers just see "processing", nothing is published.
      expect((await svc.finalizeUpload(actor("owner"), a.id)).status).toBe("processing");
      await s3.put("incoming", a.key, PDF2, { contentType: "application/pdf" });
      await makeClaimStale(a.id);
      expect(await svc.finalizeUpload(actor("owner"), a.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF2),
      });
      expect(await published(a.key)).toEqual(PDF2); // orphan replaced by the verified snapshot
      expect((await openAs("active", a.id)).ok).toBe(true);
      expect(await finalizedAudits(a.id)).toHaveLength(1);

      // (b) Takeover finds an impostor in incoming/: rejected, the orphan is deleted.
      const b = await newMaterial("orphan-bad.pdf");
      await s3.put("incoming", b.key, PDF, { contentType: "application/pdf" });
      restore = failAfterPublish();
      await expect(svc.finalizeUpload(actor("owner"), b.id)).rejects.toThrow("simulated");
      restore();
      await s3.put("incoming", b.key, EVIL, { contentType: "application/pdf" });
      await makeClaimStale(b.id);
      expect((await svc.finalizeUpload(actor("owner"), b.id)).rejectionReason).toBe(
        "signature-mismatch",
      );
      expect(await s3.head("files", b.key)).toBeNull();

      // (c) Takeover finds no upload at all (e.g. lifecycle-expired): rejected at once, not stuck.
      const c = await newMaterial("orphan-gone.pdf");
      await s3.put("incoming", c.key, PDF, { contentType: "application/pdf" });
      restore = failAfterPublish();
      await expect(svc.finalizeUpload(actor("owner"), c.id)).rejects.toThrow("simulated");
      restore();
      await s3.delete("incoming", c.key);
      await makeClaimStale(c.id);
      expect((await svc.finalizeUpload(actor("owner"), c.id)).rejectionReason).toBe("missing-file");
      expect(await s3.head("files", c.key)).toBeNull();
      expect(publications().length).toBeGreaterThanOrEqual(4); // 3 orphans + 1 real publication
    });

    it("metadata edits are refused while a file is being checked (keeps claim tokens unique)", async () => {
      const m = await newMaterial("edit-while-processing.pdf");
      await q("UPDATE materials SET status = 'processing' WHERE id = $1", [m.id]);
      await expect(svc.updateMaterial(actor("owner"), m.id, { title: "Changed" })).rejects.toThrow(
        "being checked",
      );
      expect(
        (await api("material", "PATCH", "coord", { materialId: m.id }, { title: "X" })).status,
      ).toBe(422);
    });

    // ------------------------------------------------ Stage 9.7: the file-processing Lambda
    const TAGS = { status: "ct-status", sha256: "ct-sha256", reason: "ct-reason", etag: "ct-etag" };

    it("Lambda pending: stays 'processing' (nothing published) until the Lambda has tagged it", async () => {
      const { s3, fake, published, publications } = await mockS3("manual");
      const m = await newMaterial("lambda-wait.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("processing");
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("processing");
      expect(publications()).toHaveLength(0);
      expect(fake.notifications).toHaveLength(1); // ONE snapshot for the claim
      // The bucket notification arrives; the Lambda checks and tags the snapshot.
      expect(await fake.runLambda(fake.notifications[0])).toEqual([
        { kind: "clean", objectName: fake.notifications[0], sha256: sha(PDF) },
      ]);
      expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF),
      });
      expect(await published(m.key)).toEqual(PDF);
      // The final object carries the clean result (S3 copies the tags).
      const finalTags = [...fake.objects.entries()].find(([k]) => k.startsWith("files/"))![1].tags;
      expect(finalTags).toMatchObject({ [TAGS.status]: "clean", [TAGS.sha256]: sha(PDF) });
      expect([...fake.objects.keys()].filter((k) => k.startsWith("verifying/"))).toEqual([]);
      expect(await finalizedAudits(m.id)).toHaveLength(1);
    });

    it("Lambda rejects: rejected with its reason (unknown codes -> processing-failed); never published", async () => {
      for (const [reason, expected] of [
        ["macros-not-allowed", "macros-not-allowed"],
        ["something-new", "processing-failed"],
      ]) {
        const { s3, fake, publications } = await mockS3("manual");
        const m = await newMaterial(`lambda-reject-${reason}.pdf`);
        await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
        await svc.finalizeUpload(actor("owner"), m.id);
        const snap = fake.objects.get(fake.notifications[0])!;
        snap.tags = { [TAGS.status]: "rejected", [TAGS.reason]: reason, [TAGS.etag]: snap.eTag };
        expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
          status: "rejected",
          rejectionReason: expected,
        });
        expect(publications()).toHaveLength(0);
        expect(await s3.head("files", m.key)).toBeNull();
      }
    });

    it("a clean result that does not match (other bytes, other version, other material) is refused", async () => {
      const tamper = [
        (t: Record<string, string>) => ({ ...t, [TAGS.sha256]: "f".repeat(64) }),
        (t: Record<string, string>) => ({ ...t, [TAGS.etag]: "some-other-version" }),
        (t: Record<string, string>) => ({
          ...t,
          "ct-material": "0b7c3e1a-9999-4999-8999-999999999999",
        }),
      ];
      for (const [i, change] of tamper.entries()) {
        const { s3, fake, publications } = await mockS3("manual");
        const m = await newMaterial(`lambda-mismatch-${i}.pdf`);
        await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
        await svc.finalizeUpload(actor("owner"), m.id);
        await fake.runLambda(fake.notifications[0]);
        const snap = fake.objects.get(fake.notifications[0])!;
        snap.tags = change(snap.tags);
        expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
          status: "rejected",
          rejectionReason: "verification-mismatch",
        });
        expect(publications()).toHaveLength(0);
      }
    });

    it("a stale Lambda event for an older claim's snapshot cannot decide the newer attempt", async () => {
      const { s3, fake, published } = await mockS3("manual");
      const m = await newMaterial("lambda-stale.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      await svc.finalizeUpload(actor("owner"), m.id); // claim 1 -> snapshot 1 (not processed)
      const [old] = fake.notifications;
      // Claim 1 crashes; the upload is replayed (PDF2); claim 2 takes over -> snapshot 2.
      await s3.put("incoming", m.key, PDF2, { contentType: "application/pdf" });
      await makeClaimStale(m.id);
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("processing");
      const current = fake.notifications[1];
      expect(current).not.toBe(old);
      // The old snapshot's (late) event: tags ONLY the old snapshot; the material stays waiting.
      await fake.runLambda(old);
      expect(fake.objects.get(current)!.tags).toEqual({});
      expect((await svc.finalizeUpload(actor("owner"), m.id)).status).toBe("processing");
      // The current snapshot's event: now it completes, with the CURRENT snapshot's bytes.
      await fake.runLambda(current);
      expect(await svc.finalizeUpload(actor("owner"), m.id)).toMatchObject({
        status: "available",
        sha256: sha(PDF2),
      });
      expect(await published(m.key)).toEqual(PDF2);
      expect(await finalizedAudits(m.id)).toHaveLength(1);
    });

    it("duplicate Lambda deliveries and repeated finalize calls: one publication, one audit", async () => {
      const { s3, fake, publications } = await mockS3("manual");
      const m = await newMaterial("lambda-dup.pdf");
      await s3.put("incoming", m.key, PDF, { contentType: "application/pdf" });
      await svc.finalizeUpload(actor("owner"), m.id);
      const snap = fake.notifications[0];
      await fake.runLambda(snap);
      expect(await fake.runLambda(snap)).toEqual([{ kind: "duplicate", objectName: snap }]);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => svc.finalizeUpload(actor("owner"), m.id)),
      );
      expect(results.some((r) => r.status === "available")).toBe(true);
      expect(publications()).toHaveLength(1);
      expect(await finalizedAudits(m.id)).toHaveLength(1);
      // A late duplicate event after publication (snapshot deleted): harmless.
      expect(await fake.runLambda(snap)).toEqual([
        { kind: "skipped", objectName: snap, reason: "missing-object" },
      ]);
    });

    it("a failed replacement leaves the previous material available (S3)", async () => {
      const { s3 } = await mockS3();
      const old = await newMaterial("race-old.pdf");
      await s3.put("incoming", old.key, PDF, { contentType: "application/pdf" });
      await svc.finalizeUpload(actor("owner"), old.id);
      const { material: fresh } = await svc.replaceMaterial(actor("owner"), old.id, {
        file: { name: "race-new.pdf", type: "application/pdf", size: PDF.length },
      });
      const freshKey = await keyOf(fresh.id);
      await s3.put("incoming", freshKey, EVIL, { contentType: "application/pdf" });
      expect(
        (await svc.finalizeUpload(actor("owner"), fresh.id, { replacesMaterialId: old.id })).status,
      ).toBe("rejected");
      expect((await statusOf(old.id)).status).toBe("available");
      expect(await s3.readRange("files", old.key, 0, PDF.length)).toEqual(PDF);
    });
  });

  describe("9.4 edit, archive, replace", () => {
    it("edit changes only title and description (audited by field name)", async () => {
      const m = await fixture("edit", "available");
      const res = await api(
        "material",
        "PATCH",
        "coord",
        { materialId: m.id },
        { title: "New title", description: "Notes" },
      );
      expect(res.body.data).toMatchObject({ title: "New title", description: "Notes" });
      expect(
        (await api("material", "PATCH", "coord", { materialId: m.id }, { courseId: C2 })).status,
      ).toBe(400);
      expect((await audits(m.id)).at(-1)).toMatchObject({
        action: "material.updated",
        details: { fields: ["title", "description"] },
      });
    });

    it("archive: available -> archived, kept in storage, repeatable; others refused", async () => {
      const m = await fixture("toArchive", "available");
      expect((await api("archive", "POST", "coord", { materialId: m.id })).body.data.status).toBe(
        "archived",
      );
      expect((await api("archive", "POST", "coord", { materialId: m.id })).status).toBe(200);
      expect(await storage.head("files", m.key)).not.toBeNull();
      expect((await api("archive", "POST", "coord", { materialId: MAT.pending.id })).status).toBe(
        422,
      );
      expect((await audits(m.id)).filter((a) => a.action === "material.archived")).toHaveLength(1);
    });

    const v2 = { file: { name: "v2.pdf", type: "application/pdf", size: PDF.length } };

    it("replace succeeds: old stays available until the new file is verified, then archived", async () => {
      const old = await fixture("toReplace", "available", { module: M1 });
      const res = await api("replace", "POST", "coord", { materialId: old.id }, v2);
      expect(res.status).toBe(201);
      expect(res.body.data.replacesMaterialId).toBe(old.id);
      const fresh = res.body.data.material;
      expect(fresh).toMatchObject({
        status: "pending_upload",
        courseId: C1,
        moduleId: M1,
        title: "Fixture toReplace",
        fileName: "v2.pdf",
      });
      expect(await keyOf(fresh.id)).not.toBe(old.key);
      // Repeating the request: the same pending replacement (no second reservation).
      const again = await api("replace", "POST", "coord", { materialId: old.id }, v2);
      expect(again.status).toBe(200);
      expect(again.body.data.material.id).toBe(fresh.id);

      // While the new file is uploading, learners still get the old one.
      expect((await statusOf(old.id)).status).toBe("available");
      expect((await open("active", old.id)).status).toBe(302);

      const { upload } = (await api("startUpload", "POST", "coord", { materialId: fresh.id })).body
        .data;
      await browserUpload(upload, PDF, "v2.pdf");
      const done = await api(
        "finalize",
        "POST",
        "coord",
        { materialId: fresh.id },
        { replacesMaterialId: old.id },
      );
      expect(done.body.data.status).toBe("available");
      expect((await statusOf(old.id)).status).toBe("archived");
      expect(await storage.head("files", old.key)).not.toBeNull(); // old file untouched
      expect((await audits(old.id)).at(-1)).toMatchObject({
        action: "material.replaced",
        details: { replacementId: fresh.id },
      });
      expect(
        (await audits(fresh.id)).find((a) => a.action === "material.created")?.details,
      ).toMatchObject({ replacesMaterialId: old.id });
      // Finalize again: nothing changes, no second "replaced".
      await api(
        "finalize",
        "POST",
        "coord",
        { materialId: fresh.id },
        { replacesMaterialId: old.id },
      );
      expect((await audits(old.id)).filter((a) => a.action === "material.replaced")).toHaveLength(
        1,
      );
    });

    it("replace fails (bad file): the old material stays available", async () => {
      const old = await fixture("replaceFails", "available");
      const fresh = (
        await api(
          "replace",
          "POST",
          "coord",
          { materialId: old.id },
          {
            file: { name: "bad.pdf", type: "application/pdf", size: HTML.length },
          },
        )
      ).body.data.material;
      const { upload } = await svc.startUpload(actor("coord"), fresh.id);
      await browserUpload(upload, HTML, "bad.pdf");
      const res = await api(
        "finalize",
        "POST",
        "coord",
        { materialId: fresh.id },
        { replacesMaterialId: old.id },
      );
      expect(res.body.data).toMatchObject({
        status: "rejected",
        rejectionReason: "signature-mismatch",
      });
      expect((await statusOf(old.id)).status).toBe("available");
      expect((await audits(old.id)).some((a) => a.action === "material.replaced")).toBe(false);
      expect((await open("active", old.id)).status).toBe(302);
    });

    it("replace is refused for non-available materials; replacesMaterialId must match", async () => {
      expect(
        (await api("replace", "POST", "coord", { materialId: MAT.archived.id }, v2)).status,
      ).toBe(422);
      expect(
        (await api("replace", "POST", "coord", { materialId: MAT.pending.id }, v2)).status,
      ).toBe(422);
      // A pending material claiming to replace a material in another course: refused before work.
      const m = (
        await svc.createMaterial(
          actor("coord"),
          pdfInput({ file: { name: "claims.pdf", type: "application/pdf", size: PDF.length } }),
        )
      ).material;
      await storage.put("incoming", await keyOf(m.id), PDF, { contentType: "application/pdf" });
      const wrong = await api(
        "finalize",
        "POST",
        "coord",
        { materialId: m.id },
        { replacesMaterialId: MAT.otherProgram.id },
      );
      expect(wrong.status).toBe(400);
      expect((await statusOf(m.id)).status).toBe("pending_upload");
      expect((await statusOf(MAT.otherProgram.id)).status).toBe("available");
    });
  });

  describe("9.4 quota and abandoned uploads", () => {
    it("abandoned pending uploads are released (quota) and cleaned up, idempotently", async () => {
      const qa = { user: { id: U.qOwner.id }, org: { id: Q.id } };
      // Fill organization Q (20 GiB): 3 x 25 MiB documents + 102 x 200 MiB videos reserved by
      // uploads that were never finished (20475 MiB).
      const stale: string[] = [];
      const staleFiles = [
        ...Array.from({ length: 3 }, () => ["s.pdf", "application/pdf", 25 * MB] as const),
        ...Array.from({ length: 102 }, () => ["s.mp4", "video/mp4", 200 * MB] as const),
      ];
      for (const [fileName, mime, size] of staleFiles) {
        const { rows } = await q(
          `INSERT INTO materials (organization_id, program_id, course_id, title, file_name, mime_type, size_bytes, storage_key)
           VALUES ($1,$2,$3,'Stale',$4,$5,$6,'x') RETURNING id`,
          [Q.id, PQ, CQ, fileName, mime, size],
        );
        stale.push(rows[0].id);
      }
      const keep = (
        await q(
          `INSERT INTO materials (organization_id, program_id, course_id, title, file_name, mime_type, size_bytes, storage_key)
         VALUES ($1,$2,$3,'Fresh','f.pdf','application/pdf',1000,'x') RETURNING id`,
          [Q.id, PQ, CQ],
        )
      ).rows[0].id as string;
      const staleKey = await keyOf(stale[0]);
      await storage.put("incoming", staleKey, PDF, { contentType: "application/pdf" });
      for (const m of stale) await age(m, 31);

      // The quota is full -> the service cleans up abandoned uploads once and retries.
      const big = {
        courseId: CQ,
        title: "Big",
        file: { name: "big.pdf", type: "application/pdf", size: 25 * MB },
      };
      const { material } = await svc.createMaterial(qa, big);
      expect(material.status).toBe("pending_upload");
      expect((await statusOf(stale[0])).rejection_reason).toBe("abandoned");
      expect(await storage.head("incoming", staleKey)).toBeNull();
      expect((await statusOf(keep)).status).toBe("pending_upload"); // still in its window
      expect((await audits(stale[0])).map((a) => a.action)).toEqual(["material.upload_abandoned"]);
      // Nothing left to clean: idempotent.
      expect(await svc.cleanupAbandonedUploads(qa)).toBe(0);
    });

    it("never touches available or archived materials", async () => {
      const a = await fixture("oldAvailable", "available");
      const b = await fixture("oldArchived", "archived");
      await age(a.id, 600);
      await age(b.id, 600);
      await svc.cleanupAbandonedUploads(actor("owner"));
      expect((await statusOf(a.id)).status).toBe("available");
      expect((await statusOf(b.id)).status).toBe("archived");
      expect(await storage.head("files", a.key)).not.toBeNull();
    });
  });

  // ================================================================ 9.5 secure access
  describe("Stage 13: MP4 video materials (upload, check in pieces, watch)", () => {
    /** A real MP4 layout: ftyp, moov, then a large mdat - bigger than one 8 MB read piece. */
    const mp4Box = (type: string, size: number) => {
      const out = new Uint8Array(size);
      new DataView(out.buffer).setUint32(0, size);
      out.set(enc.encode(type), 4);
      return out;
    };
    const ftyp = () => {
      const b = mp4Box("ftyp", 24);
      b.set(enc.encode("isom\0\0\x02\0isomavc1"), 8);
      return b;
    };
    const join = (...parts: Uint8Array[]) => {
      const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
      let o = 0;
      for (const x of parts) {
        out.set(x, o);
        o += x.length;
      }
      return out;
    };
    const mdat = mp4Box("mdat", 17 * 1024 * 1024 + 123);
    for (let i = 8; i < mdat.length; i += 4096) mdat[i] = i % 251; // not all zeros
    const VIDEO = join(ftyp(), mp4Box("moov", 64), mdat);
    const videoInput = (file: Uint8Array, title = "Welcome video") => ({
      courseId: C1,
      title,
      file: { name: "Welcome.mp4", type: "video/mp4", size: file.length },
    });
    async function uploadVideo(file: Uint8Array, title?: string) {
      const created = await api("create", "POST", "coord", {}, videoInput(file, title));
      expect(created.status).toBe(201);
      const m = created.body.data;
      const started = await api("startUpload", "POST", "coord", { materialId: m.id });
      expect(started.status).toBe(200);
      expect((await browserUpload(started.body.data.upload, file, "Welcome.mp4")).status).toBe(204);
      const finalized = await api("finalize", "POST", "coord", { materialId: m.id }, {});
      expect(finalized.status).toBe(200);
      return finalized.body.data;
    }

    it("a real MP4 (over 17 MB) is checked in pieces and becomes available with the right SHA-256", async () => {
      const video = await uploadVideo(VIDEO);
      expect(video).toMatchObject({
        status: "available",
        mimeType: "video/mp4",
        sizeBytes: VIDEO.length,
        sha256: sha(VIDEO),
        rejectionReason: null,
      });
      MAT.video = { id: video.id, key: await keyOf(video.id) };
    });

    it("a broken or disguised video is rejected", async () => {
      const noIndex = join(ftyp(), mp4Box("mdat", 4096));
      expect(await uploadVideo(noIndex, "No index")).toMatchObject({
        status: "rejected",
        rejectionReason: "malformed",
      });
      const quickTime = join(ftyp(), mp4Box("moov", 64), mp4Box("mdat", 64));
      quickTime.set(enc.encode("qt  "), 8);
      expect(await uploadVideo(quickTime, "QuickTime")).toMatchObject({
        status: "rejected",
        rejectionReason: "signature-mismatch",
      });
      const html = enc.encode("<!doctype html><script>alert(1)</script>".padEnd(200, " "));
      expect(await uploadVideo(html, "HTML")).toMatchObject({
        status: "rejected",
        rejectionReason: "signature-mismatch",
      });
    });

    it("watch: a 2-hour inline link, played in pieces (HTTP 206); audited with mode 'watch'", async () => {
      const location = new URL(
        (await open("active", MAT.video.id, A.slug, "?mode=watch")).headers.get("location")!,
      );
      expect(location.pathname.startsWith("/api/files/local/v1.")).toBe(true);
      expect(location.href).not.toContain(MAT.video.key);
      const piece = await routes.download.GET(
        new NextRequest(`http://localhost:3000${location.pathname}`, {
          headers: { range: "bytes=0-99" },
        }),
        { params: Promise.resolve({ token: location.pathname.split("/api/files/local/")[1] }) },
      );
      expect(piece.status).toBe(206);
      expect(piece.headers.get("content-range")).toBe(`bytes 0-99/${VIDEO.length}`);
      expect(piece.headers.get("accept-ranges")).toBe("bytes");
      expect(piece.headers.get("content-type")).toBe("video/mp4");
      expect(piece.headers.get("content-disposition")).toMatch(/^inline;/);
      expect(piece.headers.get("x-content-type-options")).toBe("nosniff");
      expect(piece.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(new Uint8Array(await piece.arrayBuffer())).toEqual(VIDEO.subarray(0, 100));

      // An open-ended range is answered with at most 4 MB; a range past the end is refused.
      const tail = await routes.download.GET(
        new NextRequest(`http://localhost:3000${location.pathname}`, {
          headers: { range: "bytes=1000-" },
        }),
        { params: Promise.resolve({ token: location.pathname.split("/api/files/local/")[1] }) },
      );
      expect(tail.status).toBe(206);
      expect(tail.headers.get("content-range")).toBe(
        `bytes 1000-${1000 + 4 * 1024 * 1024 - 1}/${VIDEO.length}`,
      );
      const past = await routes.download.GET(
        new NextRequest(`http://localhost:3000${location.pathname}`, {
          headers: { range: `bytes=${VIDEO.length}-` },
        }),
        { params: Promise.resolve({ token: location.pathname.split("/api/files/local/")[1] }) },
      );
      expect(past.status).toBe(416);

      const direct = await access.openMaterial(
        { user: { id: U.active.id }, org: { id: A.id }, role: "learner" },
        MAT.video.id,
        storage,
        { mode: "watch" },
      );
      expect(direct.ok && direct.link.expiresAt.getTime() - clock).toBeGreaterThan(
        2 * 60 * 60_000 - 1000,
      );
      expect(direct.ok && direct.link.expiresAt.getTime() - clock).toBeLessThanOrEqual(
        2 * 60 * 60_000,
      );
      const watched = (await audits(MAT.video.id)).filter((a) => a.action === "material.accessed");
      expect(watched.at(-1)?.details).toEqual({
        outcome: "granted",
        role: "learner",
        status: "available",
        mode: "watch",
      });
    });

    it("a normal open of a video is still a 5-minute download (whole file, no ranges)", async () => {
      const location = new URL((await open("coord", MAT.video.id)).headers.get("location")!);
      const res = await routes.download.GET(
        new NextRequest(`http://localhost:3000${location.pathname}`, {
          headers: { range: "bytes=0-99" },
        }),
        { params: Promise.resolve({ token: location.pathname.split("/api/files/local/")[1] }) },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(res.headers.get("accept-ranges")).toBeNull();
      expect((await res.arrayBuffer()).byteLength).toBe(VIDEO.length);
    });

    it("watch is refused for documents, and for people who may not open the video", async () => {
      expect((await open("active", MAT.available.id, A.slug, "?mode=watch")).status).toBe(404);
      expect((await open("coord", MAT.available.id, A.slug, "?mode=watch")).status).toBe(404);
      expect((await open("none", MAT.video.id, A.slug, "?mode=watch")).status).toBe(404);
      expect((await open("withdrawn", MAT.video.id, A.slug, "?mode=watch")).status).toBe(404);
      expect((await open("bOwner", MAT.video.id, A.slug, "?mode=watch")).status).toBe(404);
      expect((await open(null, MAT.video.id, A.slug, "?mode=watch")).status).toBe(401);
      // A document's inline token would still be served as a download (inline is for video only).
      const pdfLink = await storage.createDownloadLink({
        key: MAT.available.key,
        fileName: "guide.pdf",
        contentType: "application/pdf",
        disposition: "inline",
      });
      const res = await download(pdfLink.url);
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    });
  });

  describe("9.5 opening a material", () => {
    const expectRedirect = async (res: Response) => {
      expect(res.status).toBe(302);
      const location = res.headers.get("location")!;
      expect(res.headers.get("cache-control")).toBe("no-store");
      return location;
    };

    it.each<Who>(["owner", "coord", "assessor"])(
      "%s: available and archived open; others do not",
      async (u) => {
        await expectRedirect(await open(u, MAT.available.id));
        await expectRedirect(await open(u, MAT.archived.id));
        for (const m of ["pending", "processing", "rejected"])
          expect((await open(u, MAT[m].id)).status).toBe(404);
      },
    );

    it("learners with an active or completed enrollment open available materials of their program", async () => {
      for (const u of ["active", "completed"] as const) {
        await expectRedirect(await open(u, MAT.available.id));
        await expectRedirect(await open(u, MAT.module.id));
      }
      await expectRedirect(await open("other", MAT.otherProgram.id));
    });

    it("learners: no pending/processing/rejected/archived, no inactive course/module/program, no other program", async () => {
      for (const m of [
        "pending",
        "processing",
        "rejected",
        "archived",
        "archivedCourse",
        "archivedModule",
        "archivedProgram",
        "otherProgram",
      ]) {
        expect((await open("active", MAT[m].id)).status).toBe(404);
      }
    });

    it("withdrawn or never enrolled: nothing", async () => {
      expect((await open("withdrawn", MAT.available.id)).status).toBe(404);
      expect((await open("none", MAT.available.id)).status).toBe(404);
    });

    it("unauthenticated 401; unknown slug, non-member, other organization, unknown or malformed id: 404", async () => {
      expect((await open(null, MAT.available.id)).status).toBe(401);
      expect((await open("owner", MAT.available.id, `t945-${run}-nope`)).status).toBe(404);
      expect((await open("bOwner", MAT.available.id)).status).toBe(404); // not a member of A
      expect((await open("bOwner", MAT.available.id, B.slug)).status).toBe(404); // A's material via B
      expect((await open("owner", MAT.orgB.id)).status).toBe(404); // B's material via A
      expect((await open("owner", randomUUID())).status).toBe(404);
      expect((await open("owner", "not-a-uuid")).status).toBe(404);
      // The refusal looks exactly the same for "other organization" and "does not exist".
      const a = await (await open("owner", MAT.orgB.id)).json();
      const b = await (await open("owner", randomUUID())).json();
      expect(a).toEqual(b);
    });

    it("the link: 5 minutes, no storage key, a download with safe headers; rechecked every time", async () => {
      const location = await expectRedirect(await open("active", MAT.available.id));
      const url = new URL(location);
      expect(url.pathname.startsWith("/api/files/local/v1.")).toBe(true);
      expect(location).not.toContain(MAT.available.key);
      expect(location).not.toContain(A.id);
      const res = await download(url.pathname);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
      expect(res.headers.get("content-type")).toBe("application/pdf");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="guide.pdf"/);
      expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(res.headers.get("cache-control")).toBe("private, no-store");

      // Expired after 5 minutes; tampered or foreign tokens refused.
      clock += 5 * 60_000;
      expect((await download(url.pathname)).status).toBe(403);
      clock = Date.now();
      expect((await download(`${url.pathname}x`)).status).toBe(403);
      expect((await download("/api/files/local/v1.abc.def")).status).toBe(403);

      // Access is re-checked on every open: withdrawn now -> refused even though a link existed.
      await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
        U.owner.id,
        A.id,
      ]);
      await expectRedirect(await open("other", MAT.otherProgram.id));
      await q(
        "UPDATE enrollments SET status = 'withdrawn' WHERE organization_id = $1 AND user_id = $2",
        [A.id, U.other.id],
      );
      await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
      expect((await open("other", MAT.otherProgram.id)).status).toBe(404);
    });

    it("metadata never contains a link or the storage key", async () => {
      const res = await api("material", "GET", "assessor", { materialId: MAT.available.id });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(MAT.available.key);
      expect(text).not.toMatch(/api\/files|Signature=|storageKey|url/i);
    });

    it("every open is audited (granted and denied) without links or keys", async () => {
      await open("active", MAT.module.id);
      await open("withdrawn", MAT.module.id);
      const events = await audits(MAT.module.id);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "material.accessed",
            actor_user_id: U.active.id,
            organization_id: A.id,
          }),
          expect.objectContaining({
            action: "material.access_denied",
            actor_user_id: U.withdrawn.id,
            organization_id: A.id,
          }),
        ]),
      );
      for (const e of events) {
        expect(JSON.stringify(e.details)).not.toMatch(
          /api\/files|v1\.|Signature|[0-9a-f-]{36}\/[0-9a-f-]{36}/,
        );
      }
      // A refused attempt on another organization's material is logged in the CALLER's
      // organization only, and says nothing about the other organization.
      await open("owner", MAT.orgB.id);
      const cross = await audits(MAT.orgB.id);
      expect(
        cross.every((e) => e.organization_id === A.id && e.action === "material.access_denied"),
      ).toBe(true);
      expect(JSON.stringify(cross)).not.toContain(B.id);
    });

    it("storage off -> 503 (no link)", async () => {
      storageConfig.setFileStorageForTests(null);
      expect((await open("owner", MAT.available.id)).status).toBe(503);
    });

    it("AWS mode (mocked S3, test CloudFront key): CloudFront signed URL of the hashed object", async () => {
      const { S3FileStorage } = await import("@/server/storage/s3");
      const { createCloudFrontSigner } = await import("@/server/storage/cloudfront");
      const { objectName } = await import("@/server/storage/keys");
      const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      const noCall = async () => {
        throw new Error("no S3 call expected");
      };
      const s3 = new S3FileStorage({
        bucket: "ct-files",
        cloudFrontUrl: "https://files.example.com",
        operations: {
          createPresignedPost: noCall,
          headObject: noCall,
          getObjectTags: noCall,
          getObjectRange: noCall,
          putObject: noCall,
          copyObject: noCall,
          deleteObject: noCall,
        },
        signer: createCloudFrontSigner({ keyPairId: "K2JCJMDEHXQW5F", privateKeyPem: pem }),
      });
      const result = await access.openMaterial(
        { user: { id: U.active.id }, org: { id: A.id }, role: "learner" },
        MAT.available.id,
        s3,
      );
      expect(result.ok).toBe(true);
      const url = new URL(result.ok ? result.link.url : "");
      expect(url.origin).toBe("https://files.example.com");
      expect(url.pathname).toBe(`/${objectName("files", MAT.available.key)}`);
      expect(url.searchParams.get("Signature")).toBeTruthy();
      expect(url.searchParams.get("response-content-disposition")).toMatch(/^attachment;/);
      expect(result.ok && result.link.url).not.toContain(MAT.available.key);
      expect(result.ok && result.link.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
        5 * 60_000,
      );
      // And still nothing for a learner who may not open it.
      const denied = await access.openMaterial(
        { user: { id: U.none.id }, org: { id: A.id }, role: "learner" },
        MAT.available.id,
        s3,
      );
      expect(denied.ok).toBe(false);
    });
  });
});
