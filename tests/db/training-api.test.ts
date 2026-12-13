import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * /api/v1/orgs/{slug}/programs and /cohorts end to end (Stage 6.5): real route handlers,
 * apiRoute wrapper, services and the real test database as the restricted app role.
 * Own users and organizations only (see training-rls.test.ts for why).
 */
describe.skipIf(!hasTestDatabase)("programs and cohorts API (real database)", () => {
  type Handler = (req: NextRequest, ctx: { params: Promise<unknown> }) => Promise<Response>;
  type Routes = Record<string, Record<string, Handler>>;
  let routes: Routes;
  let helpers: typeof import("../helpers");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 6);
  const mkUser = (label: string) => {
    const sub = `t65api-${run}-${label}`;
    return { id: randomUUID(), sub, email: `${sub}@example.com`, name: `API ${label}` };
  };
  const ROLES = ["owner", "admin", "coordinator", "assessor", "learner"] as const;
  type Role = (typeof ROLES)[number];
  const U = Object.fromEntries(ROLES.map((r) => [r, mkUser(r)])) as Record<
    Role,
    ReturnType<typeof mkUser>
  >;
  const OUTSIDER = mkUser("outsider");
  const B_COORD = mkUser("b-coord");
  const S_COORD = mkUser("s-coord");
  const PAT = { ...USERS.pat }; // seeded Platform Admin (read-only use)
  const ALL = [...Object.values(U), OUTSIDER, B_COORD, S_COORD];

  const A = { id: randomUUID(), slug: `t65api-${run}-a` };
  const B = { id: randomUUID(), slug: `t65api-${run}-b` };
  const S = { id: randomUUID(), slug: `t65api-${run}-s` };
  const B_PROGRAM = randomUUID();
  const B_COHORT = randomUUID();

  type Who = { id: string; sub: string; email: string; name: string } | null;
  interface CallOptions {
    as: Who;
    method?: string;
    slug?: string;
    programId?: string;
    cohortId?: string;
    query?: string;
    body?: unknown;
    headers?: Record<string, string>;
  }

  /** Parsed response JSON. Loosely typed on purpose: the tests check its shape explicitly. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Json = Record<string, any>;

  /** Calls the real route handler for the path implied by the ids. */
  async function call(route: string, o: CallOptions) {
    const method = o.method ?? "GET";
    const handler = routes[route][method];
    if (!handler) throw new Error(`${method} ${route} not exported`);
    const headers = new Headers(o.headers);
    if (o.as) {
      const cookies = await helpers.sessionCookie(
        helpers.makeSession({
          user: { sub: o.as.sub, email: o.as.email, name: o.as.name, dbUserId: o.as.id },
        }),
      );
      headers.set("cookie", `ct_session=${cookies.ct_session}`);
    }
    if (o.body !== undefined) headers.set("content-type", "application/json");
    const req = new NextRequest(`http://localhost:3000/api/v1/x${o.query ?? ""}`, {
      method,
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const params = {
      slug: o.slug ?? A.slug,
      ...(o.programId ? { programId: o.programId } : {}),
      ...(o.cohortId ? { cohortId: o.cohortId } : {}),
    };
    const res = await handler(req, { params: Promise.resolve(params) });
    return { status: res.status, body: (await res.json()) as Json };
  }
  const programs = (o: CallOptions) => call("programs", o);
  const program = (o: CallOptions) => call("program", o);
  const cohortsOf = (o: CallOptions) => call("cohorts", o);
  const cohort = (o: CallOptions) => call("cohort", o);

  const audit = async (targetId: string) =>
    (
      await admin.query(
        "SELECT action, actor_user_id, details FROM audit_events WHERE target_id = $1 ORDER BY created_at, action",
        [targetId],
      )
    ).rows;

  const createProgram = async (name: string, extra: Record<string, unknown> = {}) => {
    const res = await programs({ as: U.coordinator, method: "POST", body: { name, ...extra } });
    expect(res.status).toBe(201);
    return res.body.data as { id: string; name: string };
  };
  const createCohort = async (programId: string, body: Record<string, unknown> = {}) => {
    const res = await cohortsOf({
      as: U.coordinator,
      method: "POST",
      programId,
      body: {
        name: `C ${randomUUID().slice(0, 6)}`,
        startDate: "2027-03-01",
        endDate: "2027-06-30",
        ...body,
      },
    });
    expect(res.status).toBe(201);
    return res.body.data as { id: string; status: string };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    routes = {
      programs: await import("@/app/api/v1/orgs/[slug]/programs/route"),
      program: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/route"),
      cohorts: await import("@/app/api/v1/orgs/[slug]/programs/[programId]/cohorts/route"),
      cohort: await import("@/app/api/v1/orgs/[slug]/cohorts/[cohortId]/route"),
    } as unknown as Routes;
    helpers = await import("../helpers");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();

    for (const u of ALL) {
      await admin.query("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        u.id,
        u.sub,
        u.email,
        u.name,
      ]);
    }
    for (const o of [A, B, S]) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'API Org',$3)",
        [o.id, o.slug, U.owner.id],
      );
    }
    const member = (o: { id: string }, u: { id: string }, role: string) =>
      admin.query("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        u.id,
        role,
      ]);
    for (const r of ROLES) await member(A, U[r], r);
    await member(B, U.owner, "owner");
    await member(B, B_COORD, "coordinator");
    await member(S, U.owner, "owner");
    await member(S, S_COORD, "coordinator");
    await admin.query(
      "INSERT INTO programs (id, organization_id, name, created_by_user_id) VALUES ($1,$2,'B Program',$3)",
      [B_PROGRAM, B.id, B_COORD.id],
    );
    await admin.query(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date)
       VALUES ($1,$2,$3,'B cohort','2027-01-01','2027-02-01')`,
      [B_COHORT, B.id, B_PROGRAM],
    );
    await admin.query("UPDATE organizations SET status = 'suspended' WHERE id = $1", [S.id]);
  });

  afterAll(async () => {
    await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [[A.id, B.id, S.id]]);
    await admin.query("DELETE FROM users WHERE id = ANY($1)", [ALL.map((u) => u.id)]);
    await admin.end();
    await client.closeDb();
  });

  // ------------------------------------------------------------------- permissions

  describe("who may do what", () => {
    it.each(ROLES)("%s", async (role) => {
      const view = role !== "learner";
      const manage = ["owner", "admin", "coordinator"].includes(role);
      const p = await createProgram(`Perm ${role} ${run}`);
      const c = await createCohort(p.id);

      expect((await programs({ as: U[role] })).status).toBe(view ? 200 : 403);
      expect((await program({ as: U[role], programId: p.id })).status).toBe(view ? 200 : 403);
      expect((await cohortsOf({ as: U[role], programId: p.id })).status).toBe(view ? 200 : 403);
      expect((await cohort({ as: U[role], cohortId: c.id })).status).toBe(view ? 200 : 403);

      const created = await programs({
        as: U[role],
        method: "POST",
        body: { name: `By ${role} ${run}` },
      });
      expect(created.status).toBe(manage ? 201 : 403);
      const patched = await program({
        as: U[role],
        method: "PATCH",
        programId: p.id,
        body: { description: `Edited by ${role}` },
      });
      expect(patched.status).toBe(manage ? 200 : 403);
      const newCohort = await cohortsOf({
        as: U[role],
        method: "POST",
        programId: p.id,
        body: { name: `By ${role}`, startDate: "2027-01-01", endDate: "2027-01-31" },
      });
      expect(newCohort.status).toBe(manage ? 201 : 403);
      expect(
        (
          await cohort({
            as: U[role],
            method: "PATCH",
            cohortId: c.id,
            body: { name: `Edit ${role}` },
          })
        ).status,
      ).toBe(manage ? 200 : 403);
    });

    it.each<[string, Who, string, number, string]>([
      ["not signed in", null, A.slug, 401, "UNAUTHENTICATED"],
      ["outsider", OUTSIDER, A.slug, 404, "NOT_FOUND"],
      ["member of another organization", B_COORD, A.slug, 404, "NOT_FOUND"],
      ["Platform Admin (not a member)", PAT, A.slug, 404, "NOT_FOUND"],
      ["member of a suspended organization", S_COORD, S.slug, 403, "FORBIDDEN"],
      ["unknown organization", U.owner, `nope-${run}`, 404, "NOT_FOUND"],
    ])("%s -> %i", async (_label, who, slug, status, code) => {
      for (const res of [
        await programs({ as: who, slug }),
        await programs({ as: who, slug, method: "POST", body: { name: "X" } }),
      ]) {
        expect(res.status).toBe(status);
        expect(res.body.error.code).toBe(code);
      }
    });

    it("cross-site POST/PATCH is refused (403) before anything else", async () => {
      const res = await programs({
        as: U.owner,
        method: "POST",
        body: { name: "Cross site" },
        headers: { origin: "https://evil.example" },
      });
      expect(res.status).toBe(403);
    });
  });

  // ----------------------------------------------------------------- programs

  describe("programs", () => {
    it("create: 201 with exactly the public fields, normalized input, and an audit event", async () => {
      const res = await programs({
        as: U.coordinator,
        method: "POST",
        body: { name: "  Individual Support  ", code: "CHC33021", description: "" },
      });
      expect(res.status).toBe(201);
      const p = res.body.data;
      expect(Object.keys(p).sort()).toEqual(
        [
          "assessorUserId", // Stage 13.1
          "certificateTitle", // Stage 11.4
          "certificateValidityMonths", // Stage 11.4
          "code",
          "createdAt",
          "description",
          "id",
          "name",
          "status",
          "updatedAt",
        ].sort(),
      );
      expect(p).toMatchObject({
        name: "Individual Support",
        code: "CHC33021",
        description: null,
        status: "active",
      });
      expect(await audit(p.id)).toEqual([
        {
          action: "program.created",
          actor_user_id: U.coordinator.id,
          details: { name: "Individual Support", code: "CHC33021", assessorUserId: null },
        },
      ]);
    });

    it("duplicate name or code (ignoring case) -> 409 with the field", async () => {
      await createProgram(`Unique ${run}`, { code: `U-${run}` });
      const name = await programs({ as: U.admin, method: "POST", body: { name: `UNIQUE ${run}` } });
      expect(name.status).toBe(409);
      expect(name.body.error.fieldErrors).toEqual({
        name: "A program with this name already exists.",
      });
      const code = await programs({
        as: U.admin,
        method: "POST",
        body: { name: `Other ${run}`, code: `u-${run}` },
      });
      expect(code.status).toBe(409);
      expect(code.body.error.fieldErrors).toEqual({
        code: "A program with this code already exists.",
      });
    });

    it.each([
      ["missing name", {}],
      ["blank name", { name: "   " }],
      ["name too long", { name: "x".repeat(201) }],
      ["control character", { name: "Bad\u0000name" }],
      ["unknown field", { name: "Ok", organizationId: B.id }],
      ["status on create", { name: "Ok", status: "archived" }],
      ["code too long", { name: "Ok", code: "c".repeat(51) }],
    ])("create rejects %s -> 400", async (_label, body) => {
      const res = await programs({ as: U.owner, method: "POST", body });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    });

    it("list: active by default, ?status=archived|all, sorted by name; bad status -> 400", async () => {
      const zed = await createProgram(`Zed ${run}`);
      const arch = await createProgram(`Arch ${run}`);
      await program({
        as: U.owner,
        method: "PATCH",
        programId: arch.id,
        body: { status: "archived" },
      });

      const ids = async (query?: string) =>
        (await programs({ as: U.assessor, query })).body.data as { id: string; name: string }[];
      const active = await ids();
      expect(active.map((p) => p.id)).toContain(zed.id);
      expect(active.map((p) => p.id)).not.toContain(arch.id);
      expect((await ids("?status=archived")).map((p) => p.id)).toContain(arch.id);
      const all = await ids("?status=all");
      expect(all.map((p) => p.id)).toEqual(expect.arrayContaining([zed.id, arch.id]));
      const names = all.map((p) => p.name.toLowerCase());
      expect(names).toEqual([...names].sort());
      expect((await programs({ as: U.assessor, query: "?status=deleted" })).status).toBe(400);
    });

    it("update, archive and unarchive are audited; unchanged values are not", async () => {
      const p = await createProgram(`Audit ${run}`);
      expect(
        (
          await program({
            as: U.admin,
            method: "PATCH",
            programId: p.id,
            body: { name: `Audit ${run} v2`, code: "AV2" },
          })
        ).body.data.name,
      ).toBe(`Audit ${run} v2`);
      await program({
        as: U.admin,
        method: "PATCH",
        programId: p.id,
        body: { status: "archived" },
      });
      await program({ as: U.admin, method: "PATCH", programId: p.id, body: { status: "active" } });
      const noop = await program({
        as: U.admin,
        method: "PATCH",
        programId: p.id,
        body: { code: "AV2" },
      });
      expect(noop.status).toBe(200);
      expect((await audit(p.id)).map((e) => [e.action, e.details])).toEqual([
        ["program.created", { name: `Audit ${run}`, code: null, assessorUserId: null }],
        ["program.updated", { fields: ["name", "code"] }],
        ["program.archived", { from: "active", to: "archived" }],
        ["program.unarchived", { from: "archived", to: "active" }],
      ]);
      const empty = await program({ as: U.admin, method: "PATCH", programId: p.id, body: {} });
      expect(empty.status).toBe(400);
    });

    it("another organization's program id behaves exactly like an id that does not exist", async () => {
      const foreign = await program({ as: U.owner, programId: B_PROGRAM });
      const missing = await program({ as: U.owner, programId: randomUUID() });
      expect(foreign.status).toBe(404);
      expect(missing.status).toBe(404);
      const strip = (b: Json) => ({ ...b.error, requestId: undefined });
      expect(strip(foreign.body)).toEqual(strip(missing.body));
      for (const res of [
        await program({
          as: U.owner,
          method: "PATCH",
          programId: B_PROGRAM,
          body: { name: "Hijack" },
        }),
        await cohortsOf({ as: U.owner, programId: B_PROGRAM }),
        await cohortsOf({
          as: U.owner,
          method: "POST",
          programId: B_PROGRAM,
          body: { name: "Hijack", startDate: "2027-01-01", endDate: "2027-01-02" },
        }),
      ]) {
        expect(res.status).toBe(404);
      }
      // Nothing changed in B.
      const { rows } = await admin.query("SELECT name FROM programs WHERE id = $1", [B_PROGRAM]);
      expect(rows[0].name).toBe("B Program");
      expect(
        (await admin.query("SELECT 1 FROM cohorts WHERE program_id = $1", [B_PROGRAM])).rowCount,
      ).toBe(1);
    });

    it("an id that is not a UUID -> 400", async () => {
      expect((await program({ as: U.owner, programId: "not-a-uuid" })).status).toBe(400);
      expect((await cohort({ as: U.owner, cohortId: "1 OR 1=1" })).status).toBe(400);
    });
  });

  // ------------------------------------------------------------------ cohorts

  describe("cohorts", () => {
    it("create: 201, default status planned, exactly the public fields, audited", async () => {
      const p = await createProgram(`Cohorts ${run}`);
      const res = await cohortsOf({
        as: U.coordinator,
        method: "POST",
        programId: p.id,
        body: { name: "March 2027", startDate: "2027-03-01", endDate: "2027-06-30" },
      });
      expect(res.status).toBe(201);
      const c = res.body.data;
      expect(Object.keys(c).sort()).toEqual(
        [
          "createdAt",
          "endDate",
          "id",
          "name",
          "programId",
          "startDate",
          "status",
          "updatedAt",
        ].sort(),
      );
      expect(c).toMatchObject({
        programId: p.id,
        name: "March 2027",
        startDate: "2027-03-01",
        endDate: "2027-06-30",
        status: "planned",
      });
      expect((await audit(c.id)).map((e) => [e.action, e.details])).toEqual([
        ["cohort.created", { programId: p.id, name: "March 2027", status: "planned" }],
      ]);
      expect((await createCohort(p.id, { status: "active" })).status).toBe("active");
    });

    it.each([
      ["end before start", { startDate: "2027-05-01", endDate: "2027-04-30" }, "endDate"],
      ["not a date", { startDate: "01/05/2027", endDate: "2027-06-30" }, "startDate"],
      ["impossible date", { startDate: "2027-02-30", endDate: "2027-06-30" }, "startDate"],
      ["starting as completed", { status: "completed" }, "status"],
      ["unknown field", { capacity: 20 }, "_"],
    ])("create rejects %s -> 400", async (_label, extra, field) => {
      const p = await createProgram(`Invalid ${_label} ${run}`);
      const res = await cohortsOf({
        as: U.owner,
        method: "POST",
        programId: p.id,
        body: { name: "Bad", startDate: "2027-01-01", endDate: "2027-02-01", ...extra },
      });
      expect(res.status).toBe(400);
      expect(Object.keys(res.body.error.fieldErrors ?? {})).toContain(field);
    });

    it("an archived program cannot receive new cohorts (422); unarchived it can", async () => {
      const p = await createProgram(`Archived ${run}`);
      const existing = await createCohort(p.id);
      await program({
        as: U.owner,
        method: "PATCH",
        programId: p.id,
        body: { status: "archived" },
      });
      const refused = await cohortsOf({
        as: U.owner,
        method: "POST",
        programId: p.id,
        body: { name: "Late", startDate: "2027-01-01", endDate: "2027-02-01" },
      });
      expect(refused.status).toBe(422);
      expect(refused.body.error.message).toBe("Archived programs cannot receive new cohorts.");
      // Existing cohorts stay available.
      expect((await cohort({ as: U.assessor, cohortId: existing.id })).status).toBe(200);
      expect(
        (
          await cohort({
            as: U.owner,
            method: "PATCH",
            cohortId: existing.id,
            body: { status: "active" },
          })
        ).status,
      ).toBe(200);
      await program({ as: U.owner, method: "PATCH", programId: p.id, body: { status: "active" } });
      expect((await createCohort(p.id)).status).toBe("planned");
    });

    it("status: allowed changes audited; others 422; final cohorts frozen", async () => {
      const p = await createProgram(`Status ${run}`);
      const c = await createCohort(p.id);
      const patch = (body: Record<string, unknown>) =>
        cohort({ as: U.coordinator, method: "PATCH", cohortId: c.id, body });

      const skip = await patch({ status: "completed" }); // planned -> completed: not allowed
      expect(skip.status).toBe(422);
      expect(skip.body.error.fieldErrors).toEqual({
        status: "A planned cohort can only become: active or cancelled.",
      });
      expect((await patch({ status: "active", name: "Renamed" })).status).toBe(200);
      expect((await patch({ status: "completed" })).status).toBe(200);
      for (const body of [{ name: "After" }, { endDate: "2027-12-31" }, { status: "active" }]) {
        const frozen = await patch(body);
        expect(frozen.status).toBe(422);
        expect(frozen.body.error.message).toBe("Completed or cancelled cohorts cannot be changed.");
      }
      expect((await audit(c.id)).map((e) => [e.action, e.details])).toEqual([
        ["cohort.created", expect.objectContaining({ status: "planned" })],
        ["cohort.status_changed", { from: "planned", to: "active" }],
        ["cohort.updated", { fields: ["name"] }],
        ["cohort.status_changed", { from: "active", to: "completed" }],
      ]);
    });

    it("update validation: dates checked against the stored values; duplicate name -> 409", async () => {
      const p = await createProgram(`Upd ${run}`);
      const first = await createCohort(p.id, { name: "First" });
      await createCohort(p.id, { name: "Second" });
      const backwards = await cohort({
        as: U.owner,
        method: "PATCH",
        cohortId: first.id,
        body: { endDate: "2027-01-01" }, // start is 2027-03-01
      });
      expect(backwards.status).toBe(400);
      expect(backwards.body.error.fieldErrors).toEqual({
        endDate: "End date cannot be before the start date.",
      });
      const dup = await cohort({
        as: U.owner,
        method: "PATCH",
        cohortId: first.id,
        body: { name: "SECOND" },
      });
      expect(dup.status).toBe(409);
      expect(dup.body.error.fieldErrors).toEqual({
        name: "A cohort with this name already exists in this program.",
      });
    });

    it("list: a program's cohorts by start date; another organization's cohort -> 404", async () => {
      const p = await createProgram(`List ${run}`);
      const late = await createCohort(p.id, { startDate: "2027-09-01", endDate: "2027-12-01" });
      const early = await createCohort(p.id, { startDate: "2027-01-01", endDate: "2027-02-01" });
      const list = await cohortsOf({ as: U.assessor, programId: p.id });
      expect(list.body.data.map((c: { id: string }) => c.id)).toEqual([early.id, late.id]);
      expect((await cohort({ as: U.owner, cohortId: B_COHORT })).status).toBe(404);
      expect(
        (await cohort({ as: U.owner, method: "PATCH", cohortId: B_COHORT, body: { name: "x" } }))
          .status,
      ).toBe(404);
    });
  });
});
