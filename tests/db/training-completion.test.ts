import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileStorage } from "@/server/storage/file-storage";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 12.12 (drizzle/0042) against the real test database as the restricted app role:
 *   - a course / module is completed AUTOMATICALLY when the learner has completed all of its
 *     materials (files opened, videos watched to the end) - once, never for anyone else, and a
 *     completion staff revoked is not recreated by opening a material again.
 *
 * Program P: course C (file F1 + module MOD with video V1), course C2 (file F2), course C3 (no
 * materials). Requirements: course C, module MOD, course C2. Learner and peer are enrolled in
 * cohort K.
 */
const fakeStorage = {
  createDownloadLink: async () => ({ url: "/fake-link", expiresAt: new Date(Date.now() + 60_000) }),
} as unknown as FileStorage;

describe.skipIf(!hasTestDatabase)("training completion (real database)", () => {
  let progress: typeof import("@/server/training/material-progress");
  let access: typeof import("@/server/training/material-access");
  let comp: typeof import("@/server/training/completions");
  let req: typeof import("@/server/training/requirements");
  let courses: typeof import("@/server/training/courses");
  let client: typeof import("@/server/db/client");
  let errors: typeof import("@/server/errors");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mk = (label: string) => {
    const sub = `t1212-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `T1212 ${label}` };
  };
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    assessor: mk("assessor"),
    learner: mk("learner"),
    peer: mk("peer"),
  };
  type Who = keyof typeof U;
  const ROLE: Record<Who, "owner" | "coordinator" | "assessor" | "learner"> = {
    owner: "owner",
    coord: "coordinator",
    assessor: "assessor",
    learner: "learner",
    peer: "learner",
  };
  const A = { id: randomUUID(), slug: `t1212-${run}-a` };
  const [P, C, C2, C3, MOD, K] = Array.from({ length: 6 }, () => randomUUID());
  const M: Record<string, string> = {};
  const ENR: Record<string, string> = {};
  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const actor = (u: Who) => ({ user: { id: U[u].id }, org: { id: A.id }, role: ROLE[u] });
  const open = (u: Who, material: string) => access.openMaterial(actor(u), material, fakeStorage);
  const completionsOf = async (u: Who) =>
    (
      await q(
        `SELECT kind::text, course_id, module_id, status::text, note, recorded_by_user_id, recorded_at
           FROM completions WHERE enrollment_id = $1 ORDER BY kind, recorded_at`,
        [ENR[u]],
      )
    ).rows;
  async function material(name: string, course: string, module: string | null, video = false) {
    const { rows } = await q(
      `INSERT INTO materials (organization_id, program_id, course_id, module_id, title, file_name, mime_type, size_bytes, storage_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 100, 'x') RETURNING id`,
      [
        A.id,
        P,
        course,
        module,
        `Material ${name}`,
        video ? "clip.mp4" : "guide.pdf",
        video ? "video/mp4" : "application/pdf",
      ],
    );
    const id = rows[0].id as string;
    await q("UPDATE materials SET status = 'processing' WHERE id = $1", [id]);
    await q("UPDATE materials SET status = 'available', sha256 = repeat('a', 64) WHERE id = $1", [
      id,
    ]);
    M[name] = id;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    progress = await import("@/server/training/material-progress");
    access = await import("@/server/training/material-access");
    comp = await import("@/server/training/completions");
    req = await import("@/server/training/requirements");
    courses = await import("@/server/training/courses");
    client = await import("@/server/db/client");
    errors = await import("@/server/errors");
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
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'T1212',$3)",
      [A.id, A.slug, U.owner.id],
    );
    for (const u of Object.keys(U) as Who[]) {
      await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        A.id,
        U[u].id,
        ROLE[u],
      ]);
    }
    await q("INSERT INTO programs (id, organization_id, name) VALUES ($1,$2,'Nursing basics')", [
      P,
      A.id,
    ]);
    await q(
      `INSERT INTO courses (id, organization_id, program_id, name, position) VALUES
         ($1,$4,$5,'Course C',0), ($2,$4,$5,'Course C2',1), ($3,$4,$5,'Course C3',2)`,
      [C, C2, C3, A.id, P],
    );
    await q(
      "INSERT INTO modules (id, organization_id, course_id, name, position) VALUES ($1,$2,$3,'Module',0)",
      [MOD, A.id, C],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$2,$3,'K', current_date - 30, current_date + 60, 'active')`,
      [K, A.id, P],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    for (const u of ["learner", "peer"] as const) {
      ENR[u] = (
        await q(
          "INSERT INTO enrollments (organization_id, cohort_id, user_id) VALUES ($1,$2,$3) RETURNING id",
          [A.id, K, U[u].id],
        )
      ).rows[0].id;
    }
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");

    await material("F1", C, null);
    await material("V1", C, MOD, true);
    await material("F2", C2, null);

    await req.addCourseRequirement(actor("coord"), P, C);
    await req.addModuleRequirement(actor("coord"), P, MOD);
    await req.addCourseRequirement(actor("coord"), P, C2);
  });

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = $1", [A.id]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t1212-${run}-%`]);
    await admin.end();
    await client.closeDb();
  });

  // --------------------------------------------------------------- automatic completion
  describe("automatic course and module completion", () => {
    it("nothing is completed until EVERY material is done (a video only when watched)", async () => {
      await open("learner", M.F1);
      expect(await completionsOf("learner")).toEqual([]);
      // Opening a file does not complete it; the learner presses "Mark as done".
      expect(await progress.markFileDone(actor("learner"), M.F1)).toBe(true);
      expect(await completionsOf("learner")).toEqual([]); // the video is not watched yet
      // Opening the video is not watching it.
      await access.openMaterial(actor("learner"), M.V1, fakeStorage, { mode: "watch" });
      expect(await completionsOf("learner")).toEqual([]);
    });

    it("watching the last video completes its module and then its course, recorded by the learner", async () => {
      expect(await progress.markVideoWatched(actor("learner"), M.V1)).toBe(true);
      const done = await completionsOf("learner");
      expect(done.map((c) => [c.kind, c.course_id, c.module_id, c.status])).toEqual([
        ["course", C, null, "active"],
        ["module", C, MOD, "active"],
      ]);
      for (const c of done) {
        expect(c).toMatchObject({
          note: "Completed automatically: all materials completed",
          recorded_by_user_id: U.learner.id,
        });
      }
      const audit = (
        await q(
          `SELECT actor_user_id, details FROM audit_events
            WHERE organization_id = $1 AND action = 'completion.recorded'
              AND details->>'enrollmentId' = $2 ORDER BY details->>'kind'`,
          [A.id, ENR.learner],
        )
      ).rows;
      expect(audit.map((a) => [a.actor_user_id, a.details.kind, a.details.source])).toEqual([
        [U.learner.id, "course", "materials"],
        [U.learner.id, "module", "materials"],
      ]);
    });

    it("only for that learner; opening materials again never adds a second completion", async () => {
      expect(await completionsOf("peer")).toEqual([]);
      await open("learner", M.F1);
      await progress.markVideoWatched(actor("learner"), M.V1);
      expect(await completionsOf("learner")).toHaveLength(2);
    });

    it("finishing the last file of a course completes it; opening alone is not enough", async () => {
      await open("learner", M.F2);
      expect((await completionsOf("learner")).some((c) => c.course_id === C2)).toBe(false);
      expect(await progress.markFileDone(actor("learner"), M.F2)).toBe(true);
      expect(
        (await completionsOf("learner")).filter((c) => c.course_id === C2 && c.kind === "course"),
      ).toHaveLength(1);
    });

    it("staff cannot mark a normal course complete by hand", async () => {
      // The page / API boundary turns the database refusal into this message.
      for (const input of [
        { kind: "course" as const, courseId: C },
        { kind: "module" as const, courseId: C, moduleId: MOD },
      ]) {
        const raw = await comp
          .recordCompletion(actor("coord"), ENR.peer, input)
          .catch((e: unknown) => e);
        expect(raw, input.kind).toMatchObject({
          cause: expect.objectContaining({ code: "23514" }),
        });
        expect(errors.toAppError(raw)).toMatchObject({
          message:
            "Only practical courses can be marked complete by hand. Other courses complete automatically when the learner finishes their materials.",
        });
      }
    });

    it("staff opening materials records nothing", async () => {
      await open("coord", M.F2);
      expect(
        (
          await q("SELECT count(*)::int AS n FROM material_progress WHERE user_id = $1", [
            U.coord.id,
          ])
        ).rows[0].n,
      ).toBe(0);
    });
  });

  // --------------------------------------------------------------- staff revocation
  it("a completion staff revoked is not recreated by opening the same materials again", async () => {
    const course = (
      await q(
        "SELECT id FROM completions WHERE enrollment_id = $1 AND kind = 'course' AND course_id = $2 AND status = 'active'",
        [ENR.learner, C],
      )
    ).rows[0].id;
    await comp.revokeCompletion(actor("coord"), course);
    await open("learner", M.F1);
    await progress.markVideoWatched(actor("learner"), M.V1);
    expect(
      (await completionsOf("learner")).filter(
        (c) => c.kind === "course" && c.course_id === C && c.status === "active",
      ),
    ).toEqual([]);
    // Course C3 has no materials: it is never completed automatically.
    expect((await completionsOf("learner")).some((c) => c.course_id === C3)).toBe(false);
  });

  // --------------------------------------------------------------- practical courses
  describe("practical courses", () => {
    it("a manager marks a course practical on the course page; the change is audited", async () => {
      const updated = await courses.updateCourse(actor("coord"), C3, { isPractical: true });
      expect(updated.isPractical).toBe(true);
      const audit = (
        await q(
          `SELECT details FROM audit_events
              WHERE organization_id = $1 AND action = 'course.updated' AND target_id = $2`,
          [A.id, C3],
        )
      ).rows;
      expect(audit.at(-1)?.details).toMatchObject({ isPractical: true });
      // Learners and assessors cannot change it.
      for (const who of ["learner", "assessor"] as const) {
        await expect(
          courses.updateCourse(actor(who), C3, { isPractical: false }),
          who,
        ).rejects.toBeInstanceOf(Error);
      }
      expect(
        (await q("SELECT is_practical FROM courses WHERE id = $1", [C3])).rows[0].is_practical,
      ).toBe(true);
    });

    it("finishing every material of a practical course never completes it automatically", async () => {
      await material("F3", C3, null);
      await open("learner", M.F3);
      expect(await progress.markFileDone(actor("learner"), M.F3)).toBe(true);
      expect((await completionsOf("learner")).some((c) => c.course_id === C3)).toBe(false);
    });

    it("the learner can never mark a practical course; staff can, recording who and when", async () => {
      await expect(
        comp.recordCompletion(actor("learner"), ENR.learner, { kind: "course", courseId: C3 }),
      ).rejects.toBeInstanceOf(errors.ForbiddenError);
      const before = Date.now();
      await comp.recordCompletion(actor("coord"), ENR.learner, { kind: "course", courseId: C3 });
      const [row] = (await completionsOf("learner")).filter(
        (c) => c.course_id === C3 && c.status === "active",
      );
      expect(row.recorded_by_user_id).toBe(U.coord.id);
      expect(new Date(row.recorded_at).getTime()).toBeGreaterThanOrEqual(before - 5_000);
    });
  });

  // --------------------------------------------------- 0044: repair of older progress
  describe("repair: materials finished before automatic completion existed (0044)", () => {
    /** Runs drizzle/0044 limited to this test's organization (other test files run too). */
    async function runRepair() {
      const { readFileSync } = await import("node:fs");
      const sqlText = readFileSync("drizzle/0044_backfill_material_completions.sql", "utf8");
      const scoped = sqlText.replace(
        "WHERE mp.completed_at IS NOT NULL",
        `WHERE mp.organization_id = '${A.id}' AND mp.completed_at IS NOT NULL`,
      );
      expect(scoped).not.toBe(sqlText);
      await q(scoped);
    }
    const [C4, C5] = [randomUUID(), randomUUID()];

    it("creates the missing course completion as the learner; skips practical and revoked courses; never twice", async () => {
      await q(
        `INSERT INTO courses (id, organization_id, program_id, name, position, is_practical)
           VALUES ($1,$3,$4,'Older normal',4,false), ($2,$3,$4,'Older practical',5,true)`,
        [C4, C5, A.id, P],
      );
      await material("F4", C4, null);
      await material("F5", C5, null);
      // Progress as drizzle/0041 recorded it: completed, but no completion was ever created.
      await q(
        `INSERT INTO material_progress (organization_id, user_id, material_id, completed_at)
           VALUES ($1,$2,$3,now()), ($1,$2,$4,now())`,
        [A.id, U.learner.id, M.F4, M.F5],
      );
      expect((await completionsOf("learner")).some((c) => c.course_id === C4)).toBe(false);

      await runRepair();
      const after = await completionsOf("learner");
      expect(after.filter((c) => c.course_id === C4)).toEqual([
        expect.objectContaining({
          kind: "course",
          status: "active",
          recorded_by_user_id: U.learner.id,
          note: "Completed automatically: all materials completed",
        }),
      ]);
      // A practical course is never completed from its materials.
      expect(after.some((c) => c.course_id === C5)).toBe(false);
      // Course C: staff revoked the learner's completion earlier - the repair does not undo it.
      expect(
        after.filter((c) => c.course_id === C && c.kind === "course" && c.status === "active"),
      ).toEqual([]);
      // Audited like any automatic completion.
      const audit = await q(
        `SELECT count(*)::int AS n FROM audit_events
            WHERE organization_id = $1 AND action = 'completion.recorded'
              AND details->>'courseId' = $2 AND details->>'source' = 'materials'`,
        [A.id, C4],
      );
      expect(audit.rows[0].n).toBe(1);

      // Running it again adds nothing.
      await runRepair();
      expect((await completionsOf("learner")).length).toBe(after.length);
    });
  });
});
