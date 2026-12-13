import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Materials (Stage 9.2, drizzle/0018_materials.sql) against the real test database, as the
 * restricted app role with an RLS context - exactly how the app will use it. Each test runs in a
 * rolled-back transaction; fixtures are created once by the superuser. The quota race uses two
 * real connections.
 */
const MB = 1024 * 1024;
const PDF = "application/pdf";
const SHA = "a".repeat(64);
const KEY_RE =
  /^[0-9a-f-]{36}\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe.skipIf(!hasTestDatabase)("materials: RLS, guard, storage key and quota (app role)", () => {
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t92-${run}-${label}`,
    email: `${label}.${run}@t92.example`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    active: mk("active"), // enrolled in K (program P), active
    completed: mk("completed"), // enrolled in K, completed
    withdrawn: mk("withdrawn"), // enrolled in K, withdrawn
    outsider: mk("outsider"), // learner in A, no enrollment
    other: mk("other"), // enrolled in K2 (program P2)
    ownerB: mk("ownerb"),
    learnerB: mk("learnerb"),
    ownerQ: mk("ownerq"), // quota organizations
  };
  type Key = keyof typeof U;
  const A = id();
  const B = id();
  const Q = id(); // quota tests (rolled back)
  const Q2 = id(); // quota race (committed fixtures)
  const [P, P2, P3, PB, PQ, PQ2] = [id(), id(), id(), id(), id(), id()];
  const [C1, C2, CX, C3, CB, CQ, CQ2] = [id(), id(), id(), id(), id(), id(), id()];
  const [M1, M2, MX] = [id(), id(), id()];
  const [K, K2, KB] = [id(), id(), id()];
  const MAT = {
    course: id(), // P/C1, available
    module: id(), // P/C1/M1, available
    pending: id(), // P/C1, pending upload
    archived: id(), // P/C1, archived
    rejected: id(), // P/C1, rejected
    archivedCourse: id(), // P/C2 (course archived later), available
    archivedModule: id(), // P/C1/M2 (module archived later), available
    otherProgram: id(), // P2/CX, available
    orgB: id(), // B, available
  };

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);

  async function asApp<T>(u: Key, org: string, fn: (db: pg.PoolClient) => Promise<T>) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
        [U[u].id, org],
      );
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }

  const INSERT_COLUMNS = `(organization_id, program_id, course_id, module_id, title, file_name,
     mime_type, size_bytes, storage_key, status, uploaded_by_user_id, sha256)`;
  /** An INSERT as the app would send it (RETURNING only readable columns). */
  function add(
    db: pg.PoolClient | pg.Client,
    o: {
      org?: string;
      program?: string;
      course?: string;
      module?: string | null;
      mime?: string;
      size?: number;
      status?: string;
      storageKey?: string;
      uploadedBy?: string | null;
      sha256?: string | null;
      id?: string;
    } = {},
  ) {
    return db.query<{
      id: string;
      status: string;
      uploaded_by_user_id: string | null;
      sha256: string | null;
    }>(
      `INSERT INTO materials (id, ${INSERT_COLUMNS.slice(1)}
       VALUES ($1, $2, $3, $4, $5, 'Guide', 'guide.pdf', $6, $7, $8, $9, $10, $11)
       RETURNING id, status, uploaded_by_user_id, sha256`,
      [
        o.id ?? id(),
        o.org ?? A,
        o.program ?? P,
        o.course ?? C1,
        o.module ?? null,
        o.mime ?? PDF,
        o.size ?? 1000,
        o.storageKey ?? "x",
        o.status ?? "pending_upload",
        o.uploadedBy ?? null,
        o.sha256 ?? null,
      ],
    );
  }
  /** Superuser: a material that has gone through the whole pipeline to `status`. */
  async function fixture(materialId: string, status: string, o: Parameters<typeof add>[1] = {}) {
    await add(admin, { ...o, id: materialId });
    if (status === "pending_upload") return;
    if (status === "rejected") {
      await q(
        "UPDATE materials SET status = 'rejected', rejection_reason = 'abandoned' WHERE id = $1",
        [materialId],
      );
      return;
    }
    await q("UPDATE materials SET status = 'processing' WHERE id = $1", [materialId]);
    await q("UPDATE materials SET status = 'available', sha256 = $2 WHERE id = $1", [
      materialId,
      SHA,
    ]);
    if (status === "archived") {
      await q("UPDATE materials SET status = 'archived' WHERE id = $1", [materialId]);
    }
  }
  const visible = async (u: Key, org = A) =>
    asApp(u, org, async (db) =>
      (await db.query<{ id: string }>("SELECT id FROM materials ORDER BY id")).rows.map(
        (r) => r.id,
      ),
    );

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 3 });

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, $2)", [
        u.id,
        u.sub,
        u.email,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES
         ($1, $2, 'T92 A', $3), ($4, $5, 'T92 B', $6), ($7, $8, 'T92 Q', $9), ($10, $11, 'T92 Q2', $9)`,
      [
        A,
        `t92-${run}-a`,
        U.owner.id,
        B,
        `t92-${run}-b`,
        U.ownerB.id,
        Q,
        `t92-${run}-q`,
        U.ownerQ.id,
        Q2,
        `t92-${run}-q2`,
      ],
    );
    const member = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        org,
        user,
        role,
      ]);
    await member(A, U.owner.id, "owner");
    await member(A, U.coord.id, "coordinator");
    await member(A, U.assessor.id, "assessor");
    for (const l of ["active", "completed", "withdrawn", "outsider", "other"] as const) {
      await member(A, U[l].id, "learner");
    }
    await member(B, U.ownerB.id, "owner");
    await member(B, U.learnerB.id, "learner");
    await member(Q, U.ownerQ.id, "owner");
    await member(Q2, U.ownerQ.id, "owner");

    await q(
      `INSERT INTO programs (id, organization_id, name) VALUES
         ($1, $7, 'P'), ($2, $7, 'P2'), ($3, $7, 'P3'), ($4, $8, 'PB'), ($5, $9, 'PQ'), ($6, $10, 'PQ2')`,
      [P, P2, P3, PB, PQ, PQ2, A, B, Q, Q2],
    );
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1, $8, $9, 'Theory', 0), ($2, $8, $9, 'Old', 1), ($3, $8, $10, 'Crane', 0),
         ($4, $8, $11, 'P3 course', 0), ($5, $12, $13, 'Beta', 0), ($6, $14, $15, 'Q', 0),
         ($7, $16, $17, 'Q2', 0)`,
      [C1, C2, CX, C3, CB, CQ, CQ2, A, P, P2, P3, B, PB, Q, PQ, Q2, PQ2],
    );
    await q(
      `INSERT INTO modules (id, organization_id, course_id, name, position) VALUES
         ($1, $4, $5, 'Safety', 0), ($2, $4, $5, 'Old module', 1), ($3, $4, $6, 'Crane module', 0)`,
      [M1, M2, MX, A, C1, CX],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $4, $5, 'K', '2026-11-01', '2027-02-01', 'active'),
         ($2, $4, $6, 'K2', '2026-11-01', '2027-02-01', 'active'),
         ($3, $7, $8, 'KB', '2026-11-01', '2027-02-01', 'active')`,
      [K, K2, KB, A, P, P2, B, PB],
    );
    // The enrollment guard needs an acting staff member (RLS context), even for the superuser.
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A,
    ]);
    const enrol = (cohort: string, user: string) =>
      q(
        "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1, $2, $3, $4) RETURNING id",
        [id(), A, cohort, user],
      );
    await enrol(K, U.active.id);
    const done = (await enrol(K, U.completed.id)).rows[0].id;
    const gone = (await enrol(K, U.withdrawn.id)).rows[0].id;
    await enrol(K2, U.other.id);
    await q("UPDATE enrollments SET status = 'completed' WHERE id = $1", [done]);
    await q("UPDATE enrollments SET status = 'withdrawn' WHERE id = $1", [gone]);
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.ownerB.id,
      B,
    ]);
    await q("INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1, $2, $3)", [
      B,
      KB,
      U.learnerB.id,
    ]);
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    await fixture(MAT.course, "available");
    await fixture(MAT.module, "available", { module: M1 });
    await fixture(MAT.pending, "pending_upload");
    await fixture(MAT.archived, "archived");
    await fixture(MAT.rejected, "rejected");
    await fixture(MAT.archivedCourse, "available", { course: C2 });
    await fixture(MAT.archivedModule, "available", { module: M2 });
    await fixture(MAT.otherProgram, "available", { program: P2, course: CX });
    await fixture(MAT.orgB, "available", { org: B, program: PB, course: CB });
    await q("UPDATE modules SET status = 'archived' WHERE id = $1", [M2]);
    await q("UPDATE courses SET status = 'archived' WHERE id = $1", [C2]);
    await q("UPDATE programs SET status = 'archived' WHERE id = $1", [P3]);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A, B, Q, Q2]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t92-${run}-%`]);
    await appPool.end();
    await admin.end();
  });

  const ALL_A = Object.entries(MAT)
    .filter(([k]) => k !== "orgB")
    .map(([, v]) => v)
    .sort();

  // ------------------------------------------------------------------ who sees what
  describe("organization isolation", () => {
    it.each<Key>(["owner", "coord", "assessor"])(
      "%s sees every material of A, nothing of B",
      async (u) => {
        expect(await visible(u)).toEqual(ALL_A);
      },
    );

    it("staff of A with B as the organization context see nothing; B sees only B", async () => {
      expect(await visible("owner", B)).toEqual([]);
      expect(await visible("ownerB", B)).toEqual([MAT.orgB]);
      expect(await visible("ownerB", A)).toEqual([]);
      expect(await visible("learnerB", A)).toEqual([]);
    });

    it("a material cannot be added to another organization (context) or point into it", async () => {
      await asApp("owner", A, async (db) => {
        // Row for B while the context is A: RLS refuses.
        expect((await attempt(db, ...insertSql({ org: B, program: PB, course: CB })))?.code).toBe(
          "42501",
        );
        // Course of organization B under organization A: the foreign key refuses.
        expect((await attempt(db, ...insertSql({ program: P, course: CB })))?.code).toBe("23503");
        // Course of another program: refused.
        expect((await attempt(db, ...insertSql({ program: P, course: CX })))?.code).toBe("23503");
        // Module of another course: refused.
        expect((await attempt(db, ...insertSql({ course: C1, module: MX })))?.code).toBe("23503");
      });
    });
  });

  describe("learner access", () => {
    it("active and completed enrollments: only AVAILABLE materials of their program with active course/module", async () => {
      const expected = [MAT.course, MAT.module].sort();
      expect(await visible("active")).toEqual(expected);
      expect(await visible("completed")).toEqual(expected);
    });

    it("withdrawn, not enrolled: nothing; another program: only that program's", async () => {
      expect(await visible("withdrawn")).toEqual([]);
      expect(await visible("outsider")).toEqual([]);
      expect(await visible("other")).toEqual([MAT.otherProgram]);
    });

    it("pending, archived, rejected, archived course/module: hidden from learners", async () => {
      await asApp("active", A, async (db) => {
        for (const m of [
          MAT.pending,
          MAT.archived,
          MAT.rejected,
          MAT.archivedCourse,
          MAT.archivedModule,
        ]) {
          const { rows } = await db.query("SELECT app.learner_can_view_material($1, $2) AS ok", [
            A,
            m,
          ]);
          expect(rows[0].ok).toBe(false);
        }
      });
    });

    it("the helper refuses another organization's id or context", async () => {
      await asApp("learnerB", B, async (db) => {
        const { rows } = await db.query("SELECT app.learner_can_view_material($1, $2) AS ok", [
          A,
          MAT.course,
        ]);
        expect(rows[0].ok).toBe(false);
      });
      await asApp("active", A, async (db) => {
        const { rows } = await db.query("SELECT app.learner_can_view_material($1, $2) AS ok", [
          B,
          MAT.orgB,
        ]);
        expect(rows[0].ok).toBe(false);
      });
    });

    it("a learner who becomes withdrawn loses access at once", async () => {
      await asApp("owner", A, async (db) => {
        await db.query(
          "UPDATE enrollments SET status = 'withdrawn' WHERE organization_id = $1 AND user_id = $2",
          [A, U.active.id],
        );
        await db.query("SELECT set_config('app.user_id', $1, true)", [U.active.id]);
        expect((await db.query("SELECT id FROM materials")).rows).toEqual([]);
      });
    });
  });

  // ------------------------------------------------------------------ the storage key
  describe("storage key", () => {
    it("the app role cannot read the column at all, not even staff", async () => {
      await asApp("owner", A, async (db) => {
        expect((await attempt(db, "SELECT storage_key FROM materials"))?.code).toBe("42501");
        expect((await attempt(db, "SELECT * FROM materials"))?.code).toBe("42501");
        expect((await attempt(db, ...insertSql({}, "RETURNING *")))?.code).toBe("42501");
      });
    });

    it("is generated by the database: random, inside the organization's prefix, whatever was sent", async () => {
      await asApp("coord", A, async (db) => {
        const theirs = `${B}/${randomUUID()}`;
        const { rows } = await add(db, { storageKey: theirs, uploadedBy: U.owner.id, sha256: SHA });
        expect(rows[0]).toMatchObject({
          status: "pending_upload",
          uploaded_by_user_id: U.coord.id,
          sha256: null,
        });
        const key = (
          await db.query("SELECT app.material_storage_key($1, $2) AS k", [A, rows[0].id])
        ).rows[0].k as string;
        expect(key).toMatch(KEY_RE);
        expect(key.startsWith(`${A}/`)).toBe(true);
        expect(key).not.toBe(theirs);
      });
    });

    it("is returned only to people who may access the material", async () => {
      const keyFor = (u: Key, m: string, org = A) =>
        asApp(
          u,
          org,
          async (db) =>
            (await db.query("SELECT app.material_storage_key($1, $2) AS k", [org, m])).rows[0].k,
        );
      expect(await keyFor("assessor", MAT.pending)).toMatch(KEY_RE);
      expect(await keyFor("active", MAT.course)).toMatch(KEY_RE);
      expect(await keyFor("active", MAT.pending)).toBeNull();
      expect(await keyFor("active", MAT.archived)).toBeNull();
      expect(await keyFor("withdrawn", MAT.course)).toBeNull();
      expect(await keyFor("outsider", MAT.course)).toBeNull();
      expect(await keyFor("ownerB", MAT.course, B)).toBeNull();
      expect(
        await asApp(
          "owner",
          A,
          async (db) =>
            (await db.query("SELECT app.material_storage_key($1, $2) AS k", [B, MAT.orgB])).rows[0]
              .k,
        ),
      ).toBeNull();
    });

    it("can never be changed: no column privilege, and the guard refuses even trusted callers", async () => {
      await asApp("owner", A, async (db) => {
        const e = await attempt(db, "UPDATE materials SET storage_key = $2 WHERE id = $1", [
          MAT.course,
          `${A}/${randomUUID()}`,
        ]);
        expect(e?.code).toBe("42501");
      });
      await q("BEGIN");
      try {
        const e = await admin
          .query("UPDATE materials SET storage_key = $2 WHERE id = $1", [
            MAT.course,
            `${A}/${randomUUID()}`,
          ])
          .catch((err: { code?: string; message: string }) => err);
        expect(e).toMatchObject({
          code: "42501",
          message: "A material's file details cannot be changed",
        });
      } finally {
        await q("ROLLBACK");
      }
    });
  });

  // ------------------------------------------------------------------ adding and changing
  describe("adding", () => {
    it.each<Key>(["assessor", "active", "outsider"])("%s cannot add materials", async (u) => {
      await asApp(u, A, async (db) => {
        expect((await attempt(db, ...insertSql({})))?.code).toBe("42501");
      });
    });

    it("must start as a pending upload; archived program/course/module refused; bad type/size refused", async () => {
      await asApp("coord", A, async (db) => {
        const e1 = await attempt(db, ...insertSql({ status: "available", sha256: SHA }));
        expect(e1).toMatchObject({
          code: "23514",
          message: "A new material must start as a pending upload",
        });
        expect(await attempt(db, ...insertSql({ program: P3, course: C3 }))).toMatchObject({
          message: "Archived programs cannot receive new materials",
        });
        expect(await attempt(db, ...insertSql({ course: C2 }))).toMatchObject({
          message: "Archived courses cannot receive new materials",
        });
        expect(await attempt(db, ...insertSql({ module: M2 }))).toMatchObject({
          message: "Archived modules cannot receive new materials",
        });
        expect((await attempt(db, ...insertSql({ mime: "text/html" })))?.code).toBe("23514");
        expect((await attempt(db, ...insertSql({ mime: "image/svg+xml" })))?.code).toBe("23514");
        expect(
          (await attempt(db, ...insertSql({ mime: "image/png", size: 10 * MB + 1 })))?.code,
        ).toBe("23514");
        expect((await attempt(db, ...insertSql({ size: 25 * MB + 1 })))?.code).toBe("23514");
        expect((await attempt(db, ...insertSql({ size: 0 })))?.code).toBe("23514");
        expect(await attempt(db, ...insertSql({ size: 25 * MB }))).toBeNull();
      });
    });

    it("bad display names are refused by the database too", async () => {
      await asApp("coord", A, async (db) => {
        for (const name of ["../etc/passwd", "a\\b.pdf", "bad\nname.pdf", ""]) {
          const e = await attempt(
            db,
            `INSERT INTO materials ${INSERT_COLUMNS} VALUES ($1, $2, $3, NULL, 'T', $4, $5, 10, 'x', 'pending_upload', NULL, NULL)`,
            [A, P, C1, name, PDF],
          );
          expect(e?.code).toBe("23514");
        }
      });
    });

    it("refuses a non-READ COMMITTED transaction (the quota check needs it)", async () => {
      const db = await appPool.connect();
      try {
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.coord.id, A],
        );
        const e = await attempt(db, ...insertSql({}));
        expect(e).toMatchObject({ code: "0A000" });
      } finally {
        await db.query("ROLLBACK");
        db.release();
      }
    });
  });

  describe("changing", () => {
    it("title and description can change; file details never", async () => {
      await asApp("coord", A, async (db) => {
        expect(
          await attempt(db, "UPDATE materials SET title = 'New', description = 'D' WHERE id = $1", [
            MAT.course,
          ]),
        ).toBeNull();
        for (const set of [
          "file_name = 'x.pdf'",
          "size_bytes = 5",
          "mime_type = 'image/png'",
          "course_id = course_id",
          "uploaded_by_user_id = NULL",
        ]) {
          const e = await attempt(db, `UPDATE materials SET ${set} WHERE id = $1`, [MAT.course]);
          expect(e?.code).toBe("42501"); // no column privilege
        }
      });
    });

    it("status only along the allowed paths", async () => {
      await asApp("coord", A, async (db) => {
        const change = (m: string, set: string) =>
          attempt(db, `UPDATE materials SET ${set} WHERE id = $1`, [m]);
        const NOT_ALLOWED = {
          code: "23514",
          message: "This material status change is not allowed",
        };
        // Skipping processing: refused (the checksum may only be recorded while processing).
        expect(
          await change(MAT.pending, "status = 'available', sha256 = repeat('a', 64)"),
        ).toMatchObject({ code: "42501" });
        expect(await change(MAT.pending, "status = 'available'")).toMatchObject(NOT_ALLOWED);
        expect(await change(MAT.course, "status = 'processing'")).toMatchObject(NOT_ALLOWED);
        expect(
          await change(MAT.archived, "status = 'pending_upload', sha256 = NULL"),
        ).toMatchObject({ code: "42501" });
        expect(await change(MAT.rejected, "title = 'x'")).toMatchObject({
          message: "Rejected materials cannot be changed",
        });
        expect(await change(MAT.pending, "status = 'rejected'")).toMatchObject({ code: "23514" }); // no reason
        expect(await change(MAT.pending, "status = 'processing'")).toBeNull();
        expect(await change(MAT.pending, "status = 'available'")).toMatchObject({ code: "23514" }); // no checksum
        expect(await change(MAT.pending, `status = 'available', sha256 = '${SHA}'`)).toBeNull();
        expect(await change(MAT.pending, "sha256 = repeat('b', 64)")).toMatchObject({
          code: "42501",
        }); // once only
        expect(await change(MAT.course, "status = 'archived'")).toBeNull();
        expect(await change(MAT.course, "status = 'available'")).toBeNull(); // restore
      });
    });

    it("assessors and learners change nothing; nobody deletes", async () => {
      for (const u of ["assessor", "active"] as const) {
        await asApp(u, A, async (db) => {
          const r = await db.query("UPDATE materials SET title = 'x' WHERE id = $1", [MAT.course]);
          expect(r.rowCount).toBe(0);
        });
      }
      await asApp("owner", A, async (db) => {
        expect((await attempt(db, "DELETE FROM materials WHERE id = $1", [MAT.course]))?.code).toBe(
          "42501",
        );
      });
    });
  });

  // ------------------------------------------------------------------ quota
  describe("storage quota (20 GiB per organization, 0040)", () => {
    const QUOTA = 20 * 1024 * MB;
    const VIDEO = "video/mp4";

    it("counts everything except rejected materials, and stops at 20 GiB", async () => {
      await asApp("ownerQ", Q, async (db) => {
        const put = (size: number, mime?: string) =>
          attempt(db, ...insertSql({ org: Q, program: PQ, course: CQ, size, mime }));
        for (let i = 0; i < 102; i++) expect(await put(200 * MB, VIDEO)).toBeNull(); // 20400 MiB
        expect(await put(25 * MB)).toBeNull(); // 20425 MiB
        expect(await put(25 * MB)).toBeNull(); // 20450 MiB
        const left = QUOTA - 102 * 200 * MB - 2 * 25 * MB; // 30 MiB
        expect(left).toBe(30 * MB);
        expect(await put(left + 1, VIDEO)).toMatchObject({
          code: "23514",
          message: "The organization's storage limit has been reached",
        });
        expect(await put(left, VIDEO)).toBeNull(); // exactly full
        expect(await put(1)).toMatchObject({ code: "23514" });
        // Rejecting a pending upload frees its space.
        await db.query(
          `UPDATE materials SET status = 'rejected', rejection_reason = 'abandoned'
            WHERE id = (SELECT id FROM materials WHERE organization_id = $1 LIMIT 1)`,
          [Q],
        );
        expect(await put(25 * MB)).toBeNull();
        // Another organization is not affected.
        const { rows } = await db.query("SELECT app.material_quota_bytes() AS q");
        expect(Number(rows[0].q)).toBe(QUOTA);
      });
    });

    it("two simultaneous uploads cannot both pass the last free space", async () => {
      // Committed starting point: 102 x 200 MiB + 2 x 16 MiB used, 48 MiB free -> room for ONE
      // more 25 MiB file.
      for (let i = 0; i < 102; i++)
        await add(admin, { org: Q2, program: PQ2, course: CQ2, size: 200 * MB, mime: VIDEO });
      await add(admin, { org: Q2, program: PQ2, course: CQ2, size: 16 * MB });
      await add(admin, { org: Q2, program: PQ2, course: CQ2, size: 16 * MB });
      const connect = async () => {
        const c = new pg.Client({ connectionString: TEST_DB.app });
        await c.connect();
        await c.query("BEGIN");
        await c.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [U.ownerQ.id, Q2],
        );
        return c;
      };
      const [first, second] = [await connect(), await connect()];
      try {
        await add(first, { org: Q2, program: PQ2, course: CQ2, size: 25 * MB }); // holds the quota lock
        const racing = add(second, { org: Q2, program: PQ2, course: CQ2, size: 25 * MB }).then(
          () => null,
          (e: { code?: string; message: string }) => e,
        );
        // The second insert must be WAITING for the lock, not done.
        const early = await Promise.race([
          racing,
          new Promise((r) => setTimeout(() => r("waiting"), 300)),
        ]);
        expect(early).toBe("waiting");
        await first.query("COMMIT");
        expect(await racing).toMatchObject({
          code: "23514",
          message: "The organization's storage limit has been reached",
        });
      } finally {
        await first.query("ROLLBACK").catch(() => {});
        await second.query("ROLLBACK").catch(() => {});
        await first.end();
        await second.end();
      }
      const used = await q(
        "SELECT sum(size_bytes)::bigint AS used FROM materials WHERE organization_id = $1 AND status <> 'rejected'",
        [Q2],
      );
      expect(Number(used.rows[0].used)).toBeLessThanOrEqual(QUOTA);
      expect(Number(used.rows[0].used)).toBe(102 * 200 * MB + 2 * 16 * MB + 25 * MB);
    });
  });

  // An INSERT statement for attempt(): [sql, params].
  function insertSql(
    o: {
      org?: string;
      program?: string;
      course?: string;
      module?: string | null;
      mime?: string;
      size?: number;
      status?: string;
      sha256?: string | null;
    },
    returning = "",
  ): [string, unknown[]] {
    return [
      `INSERT INTO materials ${INSERT_COLUMNS}
       VALUES ($1, $2, $3, $4, 'Guide', 'guide.pdf', $5, $6, 'x', $7, NULL, $8) ${returning}`,
      [
        o.org ?? A,
        o.program ?? P,
        o.course ?? C1,
        o.module ?? null,
        o.mime ?? PDF,
        o.size ?? 1000,
        o.status ?? "pending_upload",
        o.sha256 ?? null,
      ],
    ];
  }
});
