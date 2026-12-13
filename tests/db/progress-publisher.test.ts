import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Session } from "@/server/auth/session";
import { insertLegacyHours } from "./legacy-hours";
import { TEST_DB, attempt, hasTestDatabase } from "./test-db";

/**
 * Stage 8.7: progress revisions (drizzle/0017), the publisher's trusted reads, the publisher
 * with the fake transport, and the wiring - against the real test database as the app role.
 */
let currentSession: Session | null = null;
vi.mock("@/server/authz/org-access", async (orig) => {
  const actual = await orig<typeof import("@/server/authz/org-access")>();
  return {
    ...actual,
    checkOrgPermission: vi.fn(
      (slug: string, permission: Parameters<typeof actual.evaluateOrgAccess>[2]) =>
        actual.evaluateOrgAccess(currentSession, slug, permission),
    ),
  };
});
vi.mock("next/cache", () => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`REDIRECT:${url}`);
  }),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));
// after(): run the callback right after the current task (like "after the response").
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => unknown) => {
    setTimeout(() => void fn(), 0);
  },
}));

describe.skipIf(!hasTestDatabase)("progress revisions and publisher (real database)", () => {
  let publisher: typeof import("@/server/realtime/publisher");
  let transportMod: typeof import("@/server/realtime/transport");
  let completionsSvc: typeof import("@/server/training/completions");
  let enrollmentsSvc: typeof import("@/server/training/enrollments");
  let cohortsSvc: typeof import("@/server/training/cohorts");
  let requirementsSvc: typeof import("@/server/training/requirements");
  let members: typeof import("@/server/orgs/members");
  let actions: typeof import("@/app/org/[slug]/_training/actions");
  let memberActions: typeof import("@/app/org/[slug]/members/actions");
  let access: typeof import("@/server/authz/org-access");
  let client: typeof import("@/server/db/client");
  let helpers: typeof import("../helpers");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  const id = () => randomUUID();
  const mk = (label: string) => ({
    id: id(),
    sub: `t87-${run}-${label}`,
    email: `${label}.${run}@t87.example`,
    name: `T87 Person ${label}`,
  });
  const U = {
    owner: mk("owner"),
    coord: mk("coord"),
    learner1: mk("learner1"),
    learner2: mk("learner2"),
    learner3: mk("learner3"),
    learner4: mk("learner4"),
    learner5: mk("learner5"),
    learner6: mk("learner6"),
    learner7: mk("learner7"),
    learnerQ: mk("learnerq"),
    ownerB: mk("ownerb"),
  };
  type Key = keyof typeof U;
  const A = { id: id(), slug: `t87-${run}-a` };
  const B = { id: id(), slug: `t87-${run}-b` };
  const [P, Q, PB, C1, K1, K2, KQ, KB] = Array.from({ length: 8 }, id);
  let trainerRequirement = "";
  const C2 = id(); // a second practical course of P (not required) for the action tests
  const [E1, E2, E3, E4, E5, E6, EQ2, EQ] = Array.from({ length: 8 }, id);
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const SECRET_NOTE = "secret note about the learner";

  async function actor(u: Key, slug = A.slug) {
    const session = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
    const r = await access.evaluateOrgAccess(session, slug, "org:view");
    if (r.status !== "ok") throw new Error(`no access: ${r.status}`);
    return { user: r.user, org: r.org, role: r.role };
  }
  const as = (u: Key) => {
    currentSession = helpers.makeSession({
      user: { sub: U[u].sub, email: U[u].email, name: U[u].name, dbUserId: U[u].id },
    });
  };
  const rev = async (cohort: string) =>
    Number(
      (await q("SELECT revision FROM cohort_progress_revisions WHERE cohort_id = $1", [cohort]))
        .rows[0]?.revision ?? 0,
    );
  const pub = async (cohort: string) =>
    Number(
      (
        await q("SELECT published_revision FROM cohort_progress_revisions WHERE cohort_id = $1", [
          cohort,
        ])
      ).rows[0]?.published_revision ?? 0,
    );
  const revs = async () => ({
    K1: await rev(K1),
    K2: await rev(K2),
    KQ: await rev(KQ),
    KB: await rev(KB),
  });
  const yesterday = () => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  };
  /**
   * An old hour entry inserted directly (history from before hours were removed). Its row still
   * raises the cohort's revision (the progress trigger stayed), which makes it a simple way to
   * make a cohort "pending" in these publisher tests.
   */
  const log = async (u: Key, e: string, minutes = 60, activityDate = yesterday()) =>
    insertLegacyHours(q, {
      orgId: A.id,
      enrollmentId: e,
      learnerId: U[u].id,
      activityDate,
      minutes,
      description: "Training",
    });
  /** As the app role with an RLS context (rolled back). */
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
  const waitFor = async (check: () => boolean | Promise<boolean>, ms = 3000) => {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > ms) throw new Error("timed out waiting");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    publisher = await import("@/server/realtime/publisher");
    transportMod = await import("@/server/realtime/transport");
    completionsSvc = await import("@/server/training/completions");
    enrollmentsSvc = await import("@/server/training/enrollments");
    cohortsSvc = await import("@/server/training/cohorts");
    requirementsSvc = await import("@/server/training/requirements");
    members = await import("@/server/orgs/members");
    actions = await import("@/app/org/[slug]/_training/actions");
    memberActions = await import("@/app/org/[slug]/members/actions");
    access = await import("@/server/authz/org-access");
    client = await import("@/server/db/client");
    helpers = await import("../helpers");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 2 });

    for (const u of Object.values(U)) {
      await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1, $2, $3, $4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    await q(
      `INSERT INTO organizations (id, slug, name, created_by_user_id)
       VALUES ($1, $2, 'T87 A', $3), ($4, $5, 'T87 B', $6)`,
      [A.id, A.slug, U.owner.id, B.id, B.slug, U.ownerB.id],
    );
    const member = (org: string, user: string, role: string) =>
      q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)", [
        org,
        user,
        role,
      ]);
    await member(A.id, U.owner.id, "owner");
    await member(A.id, U.coord.id, "coordinator");
    for (const l of [
      "learner1",
      "learner2",
      "learner3",
      "learner4",
      "learner5",
      "learner6",
      "learner7",
      "learnerQ",
    ] as const) {
      await member(A.id, U[l].id, "learner");
    }
    await member(B.id, U.ownerB.id, "owner");
    await q(
      "INSERT INTO programs (id, organization_id, name) VALUES ($1, $2, 'P'), ($3, $2, 'Q'), ($4, $5, 'PB')",
      [P, A.id, Q, PB, B.id],
    );
    await q(
      // Practical courses: staff record their completions by hand (drizzle/0043).
      `INSERT INTO courses (id, organization_id, program_id, name, position, is_practical)
       VALUES ($1, $2, $3, 'Theory', 0, true), ($4, $2, $3, 'Workshop', 1, true)`,
      [C1, A.id, P, C2],
    );
    await q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
         ($1, $5, $6, 'K1', current_date - 60, current_date + 60, 'active'),
         ($2, $5, $6, 'K2', current_date - 60, current_date + 60, 'planned'),
         ($3, $5, $7, 'KQ', current_date - 60, current_date + 60, 'active'),
         ($4, $8, $9, 'KB', current_date - 60, current_date + 60, 'active')`,
      [K1, K2, KQ, KB, A.id, P, Q, B.id, PB],
    );
    await q("SELECT set_config('app.user_id', $1, false), set_config('app.org_id', $2, false)", [
      U.owner.id,
      A.id,
    ]);
    await q(
      `INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES
         ($1, $9, $10, $12), ($2, $9, $10, $13), ($3, $9, $10, $14), ($4, $9, $10, $15),
         ($5, $9, $10, $16), ($6, $9, $10, $17), ($7, $9, $11, $13), ($8, $9, $11, $18)`,
      [
        E1,
        E2,
        E3,
        E4,
        E5,
        E6,
        EQ2,
        EQ,
        A.id,
        K1,
        KQ,
        U.learner1.id,
        U.learner2.id,
        U.learner3.id,
        U.learner4.id,
        U.learner5.id,
        U.learner6.id,
        U.learnerQ.id,
      ],
    );
    await q("SELECT set_config('app.user_id', '', false), set_config('app.org_id', '', false)");
    trainerRequirement = (
      await requirementsSvc.addTrainerAssessmentRequirement(await actor("coord"), P)
    ).id;
    await requirementsSvc.addCourseRequirement(await actor("coord"), P, C1);
  });

  afterEach(() => {
    transportMod.setSnapshotTransport(null);
  });

  afterAll(async () => {
    transportMod.setSnapshotTransport(null);
    await new Promise((r) => setTimeout(r, 50)); // let background refreshes finish
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t87-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.getDb().$client.end();
  });

  // -------------------------------------------------------------- revision counter
  describe("revision counter: every progress-changing event raises exactly the affected cohorts", () => {
    const expectBump = async (change: () => Promise<unknown>, bumped: ("K1" | "K2" | "KQ")[]) => {
      const before = await revs();
      await change();
      const after = await revs();
      for (const k of ["K1", "K2", "KQ"] as const) {
        if (bumped.includes(k)) expect(after[k], k).toBeGreaterThan(before[k]);
        else expect(after[k], k).toBe(before[k]);
      }
      expect(after.KB).toBe(before.KB); // another organization: never
    };

    it("old hours: a row written directly (trusted connection) still raises its cohort", async () => {
      await expectBump(async () => log("learner1", E1), ["K1"]);
    });

    it("completions: record and revoke", async () => {
      let completionId = "";
      await expectBump(async () => {
        completionId = (
          await completionsSvc.recordCompletion(await actor("coord"), E1, {
            kind: "course",
            courseId: C1,
            note: SECRET_NOTE,
          })
        ).id;
      }, ["K1"]);
      await expectBump(
        async () => completionsSvc.revokeCompletion(await actor("coord"), completionId),
        ["K1"],
      );
      await completionsSvc.recordCompletion(await actor("coord"), E1, {
        kind: "course",
        courseId: C1,
        note: SECRET_NOTE,
      });
    });

    it("enrollments: enroll, complete, withdraw; cohort status change", async () => {
      await expectBump(
        async () =>
          enrollmentsSvc.enrollLearner(await actor("coord"), K2, { userId: U.learner7.id }),
        ["K2"],
      );
      await expectBump(
        async () => cohortsSvc.updateCohort(await actor("coord"), K2, { status: "active" }),
        ["K2"],
      );
      await expectBump(
        async () => enrollmentsSvc.completeEnrollment(await actor("coord"), E5),
        ["K1"],
      );
      await expectBump(
        async () => enrollmentsSvc.withdrawEnrollment(await actor("coord"), E6, { note: null }),
        ["K1"],
      );
    });

    it("a requirement change raises EVERY cohort of the program (and nothing else)", async () => {
      await expectBump(
        async () => requirementsSvc.removeRequirement(await actor("coord"), trainerRequirement),
        ["K1", "K2"],
      );
    });

    it("member removal: the database withdraws their enrollments and raises those cohorts", async () => {
      const membership = (
        await q("SELECT id FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          U.learner2.id,
        ])
      ).rows[0].id as string;
      await expectBump(
        async () => members.removeMember(await actor("owner"), membership),
        ["K1", "KQ"],
      );
      const statuses = (
        await q("SELECT status FROM enrollments WHERE id = ANY($1) ORDER BY id", [[E2, EQ2]])
      ).rows.map((r) => r.status);
      expect(statuses).toEqual(["withdrawn", "withdrawn"]);
    });

    it("a refused change raises nothing", async () => {
      const before = await revs();
      const future = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
      // Refused by the guard (activity date in the future) ...
      await expect(log("learner1", E1, 60, future)).rejects.toThrow();
      // ... and by the permissions (learners never record completions, drizzle/0043).
      await expect(
        completionsSvc.recordCompletion(await actor("learner1"), E3, {
          kind: "course",
          courseId: C2,
        }),
      ).rejects.toThrow();
      expect(await revs()).toEqual(before);
    });

    it("concurrent changes in one cohort: no lost revisions (exactly one per change)", async () => {
      const before = await rev(K1);
      const coord = await actor("coord");
      const done = await Promise.all(
        [E3, E4].flatMap((e) =>
          [C1, C2].map((courseId) =>
            completionsSvc.recordCompletion(coord, e, { kind: "course", courseId }),
          ),
        ),
      );
      expect(await rev(K1)).toBe(before + 4);
      await Promise.all(done.map((c) => completionsSvc.revokeCompletion(coord, c.id)));
      expect(await rev(K1)).toBe(before + 8);
    });

    it("the app role cannot write revisions; staff can read their organization's, learners none", async () => {
      await asApp("owner", A.id, async (db) => {
        expect((await attempt(db, "UPDATE cohort_progress_revisions SET revision = 0"))?.code).toBe(
          "42501",
        );
        expect(
          (
            await attempt(
              db,
              "INSERT INTO cohort_progress_revisions (organization_id, cohort_id) VALUES ($1, $2)",
              [A.id, K1],
            )
          )?.code,
        ).toBe("42501");
        expect((await attempt(db, "DELETE FROM cohort_progress_revisions"))?.code).toBe("42501");
        expect((await db.query("SELECT cohort_id FROM cohort_progress_revisions")).rowCount).toBe(
          3,
        );
      });
      await asApp("learner1", A.id, async (db) => {
        expect((await db.query("SELECT cohort_id FROM cohort_progress_revisions")).rowCount).toBe(
          0,
        );
      });
    });
  });

  // ---------------------------------------------------------- trusted publisher reads
  describe("trusted publisher functions (0017)", () => {
    const inputs = (u: Key, org: string, cohort: string) =>
      asApp(
        u,
        org,
        async (db) =>
          (await db.query("SELECT app.cohort_progress_inputs($1, $2) AS i", [org, cohort])).rows[0]
            .i,
      );

    it("staff get the anonymous inputs with the current revision", async () => {
      const i = await inputs("coord", A.id, K1);
      expect(i.revision).toBe(await rev(K1));
      expect(i.enrollments.map((e: { id: string }) => e.id).sort()).toEqual(
        [E1, E2, E3, E4, E5, E6].sort(),
      );
      expect(i.requirements.length).toBe(1); // the trainer's assessment was removed above
    });

    it("contains no names, e-mails, user ids or notes", async () => {
      const text = JSON.stringify(await inputs("coord", A.id, K1));
      for (const u of Object.values(U)) {
        expect(text).not.toContain(u.name);
        expect(text).not.toContain(u.email);
        expect(text).not.toContain(u.id);
      }
      expect(text).not.toContain(SECRET_NOTE);
      expect(text).not.toContain("No evidence");
    });

    it("a learner: only for a cohort they are (visibly) enrolled in", async () => {
      expect(await inputs("learner1", A.id, K1)).not.toBeNull();
      expect(await inputs("learner1", A.id, KQ)).toBeNull();
      expect(await inputs("learnerQ", A.id, K1)).toBeNull();
    });

    it("another organization gets nothing (own context or pretending)", async () => {
      expect(await inputs("ownerB", B.id, K1)).toBeNull();
      expect(await inputs("ownerB", A.id, K1)).toBeNull();
    });

    it("pending cohorts and marking: scoped to the caller, never down, never past the revision", async () => {
      const pending = (u: Key) =>
        asApp(u, A.id, async (db) =>
          (
            await db.query("SELECT cohort_id FROM app.pending_progress_cohorts($1, 50)", [A.id])
          ).rows
            .map((r) => r.cohort_id as string)
            .sort(),
        );
      expect(await pending("coord")).toEqual([K1, K2, KQ].sort());
      expect(await pending("learner1")).toEqual([K1]); // only their own cohort
      const r = await rev(K1);
      const mark = (u: Key, cohort: string, revision: number) =>
        asApp(u, A.id, async (db) => {
          await db.query("SELECT app.mark_progress_published($1, $2, $3)", [
            A.id,
            cohort,
            revision,
          ]);
          return Number(
            (
              await db.query(
                "SELECT published_revision FROM cohort_progress_revisions WHERE cohort_id = $1",
                [cohort],
              )
            ).rows[0]?.published_revision ?? -1,
          );
        });
      expect(await mark("coord", K1, r + 100)).toBe(r); // capped at the revision
      // (rolled back each time; now apply for real as superuser-free check of "never down":)
      await asApp("coord", A.id, async (db) => {
        await db.query("SELECT app.mark_progress_published($1, $2, $3)", [A.id, K1, r]);
        await db.query("SELECT app.mark_progress_published($1, $2, $3)", [A.id, K1, 1]);
        const p = (
          await db.query(
            "SELECT published_revision FROM cohort_progress_revisions WHERE cohort_id = $1",
            [K1],
          )
        ).rows[0].published_revision;
        expect(Number(p)).toBe(r);
      });
      expect(await mark("learnerQ", K1, r)).toBe(-1); // a learner of another cohort: no row visible / no change
      expect(await pub(K1)).toBe(0); // all of the above were rolled back
    });
  });

  // -------------------------------------------------------------------- publisher
  describe("publisher (fake transport)", () => {
    it("not configured: does nothing", async () => {
      const report = await publisher.publishPendingProgress(await actor("coord"));
      expect(report.status).toBe("not-configured");
      expect(await pub(K1)).toBe(0);
    });

    it("publishes every pending cohort with its current revision, then nothing is pending", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      const report = await publisher.publishPendingProgress(await actor("coord"));
      expect(report.failed).toEqual([]);
      expect(report.published.map((p) => p.cohortId).sort()).toEqual([K1, K2, KQ].sort());
      for (const k of [K1, K2, KQ]) {
        expect(fake.store.get(k)?.revision).toBe(await rev(k));
        expect(await pub(k)).toBe(await rev(k));
      }
      expect((await publisher.publishPendingProgress(await actor("coord"))).published).toEqual([]);
      // Bounded and anonymous.
      const text = JSON.stringify([...fake.store.values()]);
      for (const u of Object.values(U)) {
        expect(text).not.toContain(u.name);
        expect(text).not.toContain(u.email);
        expect(text).not.toContain(u.id);
      }
      expect(text).not.toContain(SECRET_NOTE);
      expect(fake.store.get(K1)?.learners.find((l) => l.enrollmentId === E1)).toBeTruthy();
    });

    it("a transport failure leaves the change committed and the cohort pending; the next run catches up", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      const entry = await log("learner1", E1);
      fake.failNext = 1;
      const failed = await publisher.publishPendingProgress(await actor("coord"));
      expect(failed.failed).toEqual([{ cohortId: K1, reason: "error" }]);
      expect(
        (await q("SELECT count(*)::int AS n FROM hour_entries WHERE id = $1", [entry.id])).rows[0]
          .n,
      ).toBe(1);
      expect(await pub(K1)).toBeLessThan(await rev(K1));
      const caughtUp = await publisher.publishPendingProgress(await actor("coord"));
      expect(caughtUp.published).toEqual([
        { cohortId: K1, revision: await rev(K1), result: "stored" },
      ]);
      expect(await pub(K1)).toBe(await rev(K1));
    });

    it("a timeout counts as a failure (pending kept); the next run catches up", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      await log("learner1", E1);
      fake.delayMs = 1_000;
      const timedOut = await publisher.publishPendingProgress(await actor("coord"), {
        timeoutMs: 50,
      });
      expect(timedOut.failed).toEqual([{ cohortId: K1, reason: "timeout" }]);
      expect(fake.store.get(K1)).toBeUndefined();
      expect(await pub(K1)).toBeLessThan(await rev(K1));
      fake.delayMs = 0;
      await publisher.publishPendingProgress(await actor("coord"));
      expect(fake.store.get(K1)?.revision).toBe(await rev(K1));
    });

    it("an older snapshot never replaces a newer one (stale), even from concurrent publishers", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      await log("learner1", E1);
      await Promise.all([
        publisher.publishPendingProgress(await actor("coord")),
        publisher.publishPendingProgress(await actor("owner")),
      ]);
      const latest = await rev(K1);
      expect(fake.store.get(K1)?.revision).toBe(latest);
      const older = { ...fake.store.get(K1)!, revision: latest - 1 };
      expect(await fake.publish(older, new AbortController().signal)).toBe("stale");
      expect(fake.store.get(K1)?.revision).toBe(latest);
      expect(await pub(K1)).toBe(latest);
    });

    it("learner-triggered publish: only the learner's own cohort; other cohorts stay pending", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      await publisher.publishPendingProgress(await actor("coord")); // start clean
      await log("learner1", E1); // K1 pending
      await log("learnerQ", EQ); // KQ pending
      const report = await publisher.publishPendingProgress(await actor("learner1"));
      expect(report.published.map((p) => p.cohortId)).toEqual([K1]);
      expect(await pub(KQ)).toBeLessThan(await rev(KQ)); // not theirs: left for someone allowed
      const snap = fake.store.get(K1)!;
      // Other learners appear only as enrollment ids with numbers - no personal data.
      expect(snap.learners.map((l) => l.enrollmentId)).toContain(E3);
      const text = JSON.stringify(snap);
      expect(text).not.toContain(U.learner3.name);
      expect(text).not.toContain(U.learner3.email);
    });
  });

  // ------------------------------------------------------------------------ wiring
  describe("wiring: actions request a refresh after the commit; failures never affect them", () => {
    it("a mark-complete (practical) action publishes K1 in the background", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      await publisher.publishPendingProgress(await actor("coord"));
      const attemptsBefore = fake.attempts.length;
      as("coord");
      expect(
        await actions.recordCompletionAction(
          A.slug,
          E3,
          { status: "idle" },
          (() => {
            const f = new FormData();
            f.set("kind", "course");
            f.set("courseId", C2);
            return f;
          })(),
        ),
      ).toEqual({ status: "success", message: "Course marked as completed." });
      await waitFor(
        async () =>
          fake.attempts.length > attemptsBefore && fake.store.get(K1)?.revision === (await rev(K1)),
      );
      expect(fake.store.get(K1)?.revision).toBe(await rev(K1));
    });

    it("a failing transport never fails or rolls back the action", async () => {
      const broken: import("@/server/realtime/transport").SnapshotTransport = {
        name: "broken",
        publish: () => {
          throw new Error("transport exploded");
        },
      };
      transportMod.setSnapshotTransport(broken);
      const completion = (
        await q(
          "SELECT id FROM completions WHERE enrollment_id = $1 AND course_id = $2 AND status = 'active'",
          [E3, C2],
        )
      ).rows[0].id as string;
      as("coord");
      expect(await actions.revokeCompletionAction(A.slug, completion)).toEqual({
        status: "success",
        message: "Completion revoked.",
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(
        (await q("SELECT status FROM completions WHERE id = $1", [completion])).rows[0].status,
      ).toBe("revoked");
      expect(await pub(K1)).toBeLessThan(await rev(K1)); // pending for catch-up
      expect(() =>
        publisher.requestProgressRefresh({ user: { id: U.coord.id }, org: { id: A.id } }),
      ).not.toThrow();
    });

    it("a second mark-complete action publishes the learner's cohort", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      as("coord");
      expect(
        await actions.recordCompletionAction(
          A.slug,
          E3,
          { status: "idle" },
          (() => {
            const f = new FormData();
            f.set("kind", "course");
            f.set("courseId", C2);
            return f;
          })(),
        ),
      ).toMatchObject({
        status: "success",
      });
      await waitFor(async () => fake.store.get(K1)?.revision === (await rev(K1)));
      expect(fake.store.get(K1)?.revision).toBe(await rev(K1));
    });

    it("removing a member (action) publishes the cohorts whose enrollments were withdrawn", async () => {
      const fake = new transportMod.FakeTransport();
      transportMod.setSnapshotTransport(fake);
      await publisher.publishPendingProgress(await actor("coord"));
      const membership = (
        await q("SELECT id FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          A.id,
          U.learner4.id,
        ])
      ).rows[0].id as string;
      const before = fake.attempts.length;
      as("owner");
      expect(await memberActions.removeMemberAction(A.slug, membership)).toMatchObject({
        status: "success",
      });
      await waitFor(
        async () =>
          fake.attempts.some((a, i) => i >= before && a.cohortId === K1) &&
          fake.store.get(K1)?.revision === (await rev(K1)),
      );
      expect(fake.store.get(K1)?.revision).toBe(await rev(K1));
      expect(fake.store.get(K1)?.learners.find((l) => l.enrollmentId === E4)?.status).toBe(
        "withdrawn",
      );
    });
  });
});
