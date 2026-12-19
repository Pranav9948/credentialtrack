import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MemberRole } from "@/server/db/schema";
import { Session, type Org } from "./integration-fixture";
import {
  TEST_DB,
  acquireAutomationLock,
  acquireExpiryJobLock,
  acquireExportJobLock,
  hasTestDatabase,
} from "./test-db";

/**
 * Stage 15.7: scheduled reports end to end on credentialtrack_test (controlled fixtures only;
 * committed, deleted afterwards). The path under test:
 *
 *   schedule service (web role) -> automation API `scheduled-reports` (automation role, through
 *   the real handler) -> report_exports (queued as the owner) -> the EXISTING export worker and
 *   CSV builders -> automation API `report-notices` -> in-app notice -> the EXISTING download
 *   (fresh authorization, requester only, short signed link).
 *
 * The automation functions work across organizations: the file holds the automation lock and the
 * export job lock and looks only at its own organizations.
 */
const AUTOMATION = "credentialtrack_automation";
const CLIENT = "7automationclientid0000000";
const RUN = "POST /automation/v1/jobs/{job}/run";
const KEY = `t157:${randomUUID().slice(0, 8)}`;
const silent = { info: () => {}, warn: () => {}, error: () => {} };
const NOW_S = () => Math.floor(Date.now() / 1000);

describe.skipIf(!hasTestDatabase)("scheduled reports - Stage 15.7 (real database)", () => {
  let schedules: typeof import("@/server/exports/schedules");
  let csv: typeof import("@/server/exports/csv-reports");
  let download: typeof import("@/server/exports/download");
  let worker: typeof import("@/lib/report-exports/worker");
  let pgStore: typeof import("@/lib/report-exports/pg-store");
  let builders: typeof import("@/server/exports/builders");
  let exportStorage: typeof import("@/server/exports/storage");
  let notifications: typeof import("@/server/training/notifications");
  let errors: typeof import("@/server/errors");
  let logger: typeof import("@/server/log/logger");
  let client: typeof import("@/server/db/client");
  let local: InstanceType<typeof import("@/server/storage/local").LocalFileStorage>;
  let handler: (event: unknown) => Promise<{ statusCode: number; body: string }>;
  let admin: pg.Client;
  let appPool: pg.Pool;
  let autoPool: pg.Pool;
  let dir: string;
  let clock = Date.now();
  let timeZone = "UTC";
  const releases: (() => Promise<void>)[] = [];
  const orgs: Org[] = [];
  const extraUsers: string[] = [];
  let A: Org;
  let B: Org;
  let D: Org;
  const E = { id: randomUUID(), owner: randomUUID(), slug: `t157-empty-${KEY.slice(5)}` };

  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const slugOf = (o: Org) => `it-${labelOf.get(o.id)}-${o.id.slice(0, 8)}`;
  const labelOf = new Map<string, string>();
  const actor = (org: { id: string; slug: string }, userId: string, role: MemberRole) => ({
    user: { id: userId },
    org: { id: org.id, slug: org.slug },
    role,
  });
  const orgRef = (o: Org) => ({ id: o.id, slug: slugOf(o) });
  const utcToday = async () =>
    (await q("SELECT ((now() AT TIME ZONE 'UTC')::date)::text AS d")).rows[0].d as string;

  async function committed(fn: (s: Session) => Promise<void>) {
    await admin.query("BEGIN");
    try {
      await fn(new Session(admin));
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }
  async function newOrg(label: string): Promise<Org> {
    let o!: Org;
    await committed(async (s) => {
      o = await s.createOrg(label);
      // Committed events would be claimed by the event processor tests (as in reminders.test.ts).
      await s.q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
    });
    labelOf.set(o.id, label);
    orgs.push(o);
    return o;
  }

  const call = async (job: string, key: string, body: unknown = { batchSize: 100 }) => {
    const result = await handler({
      routeKey: RUN,
      pathParameters: { job },
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
      requestContext: {
        requestId: "t157",
        authorizer: {
          lambda: { clientId: CLIENT, scopes: "automation.jobs", expiresAt: NOW_S() + 600 },
        },
      },
    });
    return {
      status: result.statusCode,
      body: JSON.parse(result.body) as {
        job: string;
        runId: string;
        state: string;
        counts: Record<string, number>;
        more: boolean;
      },
    };
  };

  const scheduleRows = async (orgIds: string[]) =>
    (
      await q(
        `SELECT id, organization_id, owner_user_id, report_type::text AS report_type,
                format::text AS format, parameters, status::text AS status, paused_reason,
                next_run_on::text AS next_run_on
           FROM report_schedules WHERE organization_id = ANY($1) ORDER BY created_at, id`,
        [orgIds],
      )
    ).rows;
  const runsOf = async (scheduleId: string) =>
    (
      await q(
        "SELECT run_on::text AS run_on, export_id, notified_at FROM report_schedule_runs WHERE schedule_id = $1",
        [scheduleId],
      )
    ).rows;
  const exportOf = async (id: string) =>
    (
      await q(
        `SELECT id, organization_id, requested_by_user_id, scope::text AS scope,
                report_type::text AS report_type, format::text AS format, parameters,
                status::text AS status, storage_key
           FROM report_exports WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const makeDue = (ids: string[]) =>
    q(
      "UPDATE report_schedules SET next_run_on = (now() AT TIME ZONE 'UTC')::date WHERE id = ANY($1)",
      [ids],
    );
  const fileOf = (key: string) => path.join(dir, "files-root", "exports", ...key.split("/"));
  const workerDeps = () => ({
    store: pgStore.createPgExportStore(appPool),
    storage: exportStorage.exportFileStorage(local),
    builders: builders.EXPORT_BUILDERS,
    log: silent,
  });

  beforeAll(async () => {
    // This file COMMITS certificates and cohorts: hold the expiry job lock too (order: test-db.ts).
    releases.push(await acquireExportJobLock());
    releases.push(await acquireExpiryJobLock());
    releases.push(await acquireAutomationLock());
    process.env.DATABASE_URL = TEST_DB.app;
    schedules = await import("@/server/exports/schedules");
    csv = await import("@/server/exports/csv-reports");
    download = await import("@/server/exports/download");
    worker = await import("@/lib/report-exports/worker");
    pgStore = await import("@/lib/report-exports/pg-store");
    builders = await import("@/server/exports/builders");
    exportStorage = await import("@/server/exports/storage");
    notifications = await import("@/server/training/notifications");
    errors = await import("@/server/errors");
    logger = await import("@/server/log/logger");
    client = await import("@/server/db/client");
    const { LocalFileStorage } = await import("@/server/storage/local");
    const { createAutomationHandler } = await import("@/lambda/automation-api");
    const { createAutomationService } = await import("@/server/automation/service");
    const { createPgAutomationStore } = await import("@/server/automation/store");
    const { FakeEdgeStore } = await import("@/server/integrations/edge/fake");

    dir = await mkdtemp(path.join(tmpdir(), "ct-sched-"));
    local = new LocalFileStorage({
      rootDir: "files-root",
      secret: "f".repeat(40),
      cwd: dir,
      now: () => clock,
    });

    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4 });

    // The automation connection runs in a time zone whose LOCAL date differs from the UTC date
    // right now, so a run date taken from the session's zone (instead of UTC) would be caught.
    timeZone = new Date().getUTCHours() >= 12 ? "Pacific/Kiritimati" : "Etc/GMT+12";
    const url = new URL(TEST_DB.admin!);
    url.searchParams.set("options", `-c role=${AUTOMATION} -c TimeZone=${timeZone}`);
    autoPool = new pg.Pool({ connectionString: url.toString(), max: 3 });
    autoPool.on("error", () => {});
    const service = createAutomationService({
      store: createPgAutomationStore(autoPool as never),
      edge: new FakeEdgeStore(),
      automationClientId: CLIENT,
      limits: { [RUN]: 10_000 },
      kms: null,
      email: null,
    });
    handler = createAutomationHandler(async () => service) as never;

    A = await newOrg("s157a");
    B = await newOrg("s157b");
    // Certificates of A and B expire in 20 days: the certificate expiry report (expiring_30).
    await committed(async (s) => {
      await s.q("SET LOCAL session_replication_role = replica");
      await s.q(
        "UPDATE certificates SET expires_at = now() + interval '20 days' WHERE id = ANY($1)",
        [[A.certificate, B.certificate]],
      );
    });
    // E: an organization with an owner and no training data at all.
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      E.owner,
      `sub-${E.owner}`,
      `owner-${E.owner.slice(0, 8)}@s157e.example`,
      "s157e owner",
    ]);
    extraUsers.push(E.owner);
    await q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,'Integration test s157e',$3)",
      [E.id, E.slug, E.owner],
    );
    await q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,'owner')", [
      E.id,
      E.owner,
    ]);
  }, 120_000); // may wait for the other files that hold these locks

  afterAll(async () => {
    try {
      const ids = [...orgs.map((o) => o.id), E.id];
      const people = [
        ...orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]),
        ...extraUsers,
      ];
      await q("DELETE FROM organizations WHERE id = ANY($1)", [ids]);
      await q("DELETE FROM users WHERE id = ANY($1)", [people]);
      await q("DELETE FROM automation_job_runs WHERE idempotency_key LIKE $1", [`${KEY}%`]);
    } finally {
      await autoPool?.end();
      await appPool?.end();
      await admin?.end();
      await client?.closeDb();
      if (dir) await rm(dir, { recursive: true, force: true });
      for (const release of releases.reverse()) await release();
    }
  });

  // -------------------------------------------------------------------- the four report types
  const plan = [
    { report: "completion", format: "csv", query: {}, frequency: "weekly", runDay: 1 },
    {
      report: "cohorts",
      format: "csv",
      query: { cohortStatus: "active" },
      frequency: "monthly",
      runDay: 28,
    },
    {
      report: "learners",
      format: "csv",
      query: { enrollmentStatus: "active" },
      frequency: "weekly",
      runDay: 7,
    },
    // The certificate expiry report: the register's "expiring within 30 days" filter.
    {
      report: "certificates",
      format: "csv",
      query: { status: "expiring_30" },
      frequency: "monthly",
      runDay: 1,
    },
  ] as const;
  const created: Record<string, string> = {};

  describe("creating and managing schedules (web role, RLS)", () => {
    it("creates one schedule per report type with exactly the manual export's filters", async () => {
      const owner = actor(orgRef(A), A.owner, "owner");
      for (const p of plan) {
        const { scheduleId } = await schedules.createReportSchedule(owner, { ...p });
        created[p.report] = scheduleId;
      }
      created.coord = (
        await schedules.createReportSchedule(actor(orgRef(A), A.coordinator, "coordinator"), {
          report: "learners",
          format: "pdf",
          query: {},
          frequency: "weekly",
          runDay: 3,
        })
      ).scheduleId;
      created.b = (
        await schedules.createReportSchedule(actor(orgRef(B), B.owner, "owner"), {
          report: "learners",
          format: "csv",
          query: { enrollmentStatus: "active" },
          frequency: "weekly",
          runDay: 1,
        })
      ).scheduleId;
      for (const report of ["completion", "learners"] as const) {
        created[`e-${report}`] = (
          await schedules.createReportSchedule(actor(E, E.owner, "owner"), {
            report,
            format: "csv",
            query: {},
            frequency: "monthly",
            runDay: 15,
          })
        ).scheduleId;
      }

      const rows = await scheduleRows([A.id]);
      for (const p of plan) {
        const row = rows.find((r) => r.id === created[p.report])!;
        expect(row).toMatchObject({
          organization_id: A.id,
          owner_user_id: A.owner,
          report_type: p.report,
          format: p.format,
          status: "active",
        });
        expect(row.parameters).toEqual(csv.exportParameters(p.report, p.query));
      }
    });

    it("next run dates are UTC dates on the chosen weekday / day of month", async () => {
      const today = await utcToday();
      const rows = await scheduleRows([A.id]);
      for (const p of plan) {
        const next = rows.find((r) => r.id === created[p.report])!.next_run_on as string;
        expect(next > today).toBe(true);
        const d = new Date(`${next}T00:00:00Z`);
        if (p.frequency === "weekly") expect(((d.getUTCDay() + 6) % 7) + 1).toBe(p.runDay);
        else expect(d.getUTCDate()).toBe(p.runDay);
        expect((d.getTime() - Date.parse(`${today}T00:00:00Z`)) / 86_400_000).toBeLessThanOrEqual(
          p.frequency === "weekly" ? 7 : 31,
        );
      }
      // Boundaries of app.report_schedule_next_run (always strictly after the given UTC date).
      const next = async (frequency: string, day: number, after: string) =>
        (
          await q("SELECT app.report_schedule_next_run($1, $2::smallint, $3::date)::text AS d", [
            frequency,
            day,
            after,
          ])
        ).rows[0].d;
      expect(await next("weekly", 7, "2026-12-20")).toBe("2026-12-27"); // Sunday -> next Sunday
      expect(await next("weekly", 1, "2026-12-20")).toBe("2026-12-21");
      expect(await next("monthly", 28, "2027-01-31")).toBe("2027-02-28");
      expect(await next("monthly", 28, "2027-01-28")).toBe("2027-02-28");
      expect(await next("monthly", 1, "2026-12-31")).toBe("2027-01-01");
      expect(await next("monthly", 28, "2028-02-27")).toBe("2028-02-28");
    });

    it("refuses invalid input, learners, and more than 5 schedules per person", async () => {
      const owner = actor(orgRef(A), A.owner, "owner");
      const base = {
        report: "completion",
        format: "csv",
        query: {},
        frequency: "weekly",
        runDay: 1,
      };
      const refused = async (input: object, who = owner) =>
        schedules.createReportSchedule(who, { ...base, ...input }).then(
          () => null,
          (e: unknown) => e,
        );
      expect(await refused({ frequency: "monthly", runDay: 29 })).toBeInstanceOf(
        errors.ValidationError,
      );
      expect(await refused({ runDay: 8 })).toBeInstanceOf(errors.ValidationError);
      expect(await refused({ frequency: "daily" })).toBeInstanceOf(errors.ValidationError);
      expect(await refused({ format: "zip" })).toBeInstanceOf(errors.ValidationError);
      expect(await refused({ report: "my_report" })).toBeInstanceOf(errors.ValidationError);
      expect(await refused({ query: { secret: "x" } })).toBeInstanceOf(errors.ValidationError);
      expect(
        await refused({}, actor(orgRef(A), A.learner1, "learner") as typeof owner),
      ).toBeInstanceOf(errors.ForbiddenError);
      // A learner who forges the "owner" role is refused by the database (42501).
      expect(await refused({}, actor(orgRef(A), A.learner1, "owner"))).toBeInstanceOf(
        errors.ForbiddenError,
      );
      const fifth = await schedules.createReportSchedule(owner, { ...base });
      expect(await refused({})).toBeInstanceOf(errors.RuleViolationError);
      await schedules.changeReportSchedule(owner, fifth.scheduleId, "delete");
      expect((await scheduleRows([A.id])).map((r) => r.id)).not.toContain(fifth.scheduleId);
    });

    it("lists by role and organization; other tenants can neither see nor change them", async () => {
      const ids = (items: { scheduleId: string }[]) => items.map((i) => i.scheduleId).sort();
      const aIds = [...plan.map((p) => created[p.report]), created.coord].sort();
      expect(ids(await schedules.listReportSchedules(actor(orgRef(A), A.owner, "owner")))).toEqual(
        aIds,
      );
      expect(ids(await schedules.listReportSchedules(actor(orgRef(A), A.admin, "admin")))).toEqual(
        aIds,
      );
      const coordList = await schedules.listReportSchedules(
        actor(orgRef(A), A.coordinator, "coordinator"),
      );
      expect(ids(coordList)).toEqual([created.coord]);
      expect(coordList[0]).toMatchObject({ mine: true, report: "learners", format: "pdf" });
      expect(ids(await schedules.listReportSchedules(actor(orgRef(B), B.owner, "owner")))).toEqual([
        created.b,
      ]);
      // B's owner pretending to be in A (not a member there): nothing visible.
      expect(await schedules.listReportSchedules(actor(orgRef(A), B.owner, "owner"))).toEqual([]);

      const change = (who: ReturnType<typeof actor>, id: string, action: string) =>
        schedules.changeReportSchedule(who, id, action).then(
          () => null,
          (e: unknown) => e,
        );
      // Another organization's schedule: "not found" from B, "forbidden" when claiming A.
      expect(
        await change(actor(orgRef(B), B.owner, "owner"), created.completion, "pause"),
      ).toBeInstanceOf(errors.NotFoundError);
      expect(
        await change(actor(orgRef(A), B.owner, "owner"), created.completion, "delete"),
      ).toBeInstanceOf(errors.ForbiddenError);
      // A coordinator cannot change the owner's schedule; an admin can change the coordinator's.
      expect(
        await change(actor(orgRef(A), A.coordinator, "coordinator"), created.completion, "pause"),
      ).toBeInstanceOf(errors.ForbiddenError);
      expect(await change(actor(orgRef(A), A.admin, "admin"), created.coord, "pause")).toBeNull();
      expect(await change(actor(orgRef(A), A.admin, "admin"), created.coord, "resume")).toBeNull();
      expect(
        await change(actor(orgRef(A), A.admin, "admin"), created.coord, "explode"),
      ).toBeInstanceOf(errors.ValidationError);
      const rows = await scheduleRows([A.id, B.id]);
      expect(rows.every((r) => r.status === "active")).toBe(true);
      expect(rows).toHaveLength(6);
    });
  });

  // -------------------------------------------------------------------- running through the API
  const exportsBySchedule: Record<string, string> = {};

  describe("the scheduled-reports job (automation API, automation role)", () => {
    it("queues one export per due schedule, as its owner, on the UTC date; replays never duplicate", async () => {
      const due = Object.values(created);
      await makeDue(due);
      const today = await utcToday();
      const scope = [A.id, B.id, E.id];
      const { result: first, text } = await logger.captureLogs(() =>
        call("scheduled-reports", `${KEY}:q:1`),
      );
      expect(first.status).toBe(200);
      expect(Object.keys(first.body).sort()).toEqual(["counts", "job", "more", "runId", "state"]);
      expect(first.body).toMatchObject({ job: "scheduled-reports", state: "started", more: false });
      expect(Object.keys(first.body.counts).sort()).toEqual([
        "checked",
        "paused",
        "queued",
        "waiting",
      ]);
      // A's owner has 4 due schedules but at most 2 exports may be active per person (the
      // existing export limit): 2 wait for the next run, nothing is skipped or lost.
      expect(first.body.counts.waiting).toBeGreaterThanOrEqual(2);
      const ownerRuns = async () =>
        (
          await q(
            `SELECT count(*)::int AS n FROM report_schedule_runs u
               JOIN report_schedules s ON s.id = u.schedule_id
              WHERE s.organization_id = $1 AND s.owner_user_id = $2`,
            [A.id, A.owner],
          )
        ).rows[0].n as number;
      expect(await ownerRuns()).toBe(2);

      // Same key again (a retry of the same HTTP call): the stored answer, nothing new.
      const again = await call("scheduled-reports", `${KEY}:q:1`);
      expect(again.body).toMatchObject({ state: "done", runId: first.body.runId });
      expect(again.body.counts).toEqual(first.body.counts);
      expect(await ownerRuns()).toBe(2);

      // A schedule forced due again while its export is still queued reuses that export (same
      // request hash), and the run (schedule, UTC day) stays unique.
      const queuedOne = (
        await q(
          `SELECT u.schedule_id FROM report_schedule_runs u
             JOIN report_schedules s ON s.id = u.schedule_id
            WHERE s.organization_id = $1 AND s.owner_user_id = $2 LIMIT 1`,
          [A.id, A.owner],
        )
      ).rows[0].schedule_id as string;
      const exportsBefore = (
        await q("SELECT count(*)::int AS n FROM report_exports WHERE organization_id = ANY($1)", [
          scope,
        ])
      ).rows[0].n;
      await makeDue([queuedOne]);
      await call("scheduled-reports", `${KEY}:q:1b`);
      expect(await runsOf(queuedOne)).toHaveLength(1);
      expect(
        (
          await q("SELECT count(*)::int AS n FROM report_exports WHERE organization_id = ANY($1)", [
            scope,
          ])
        ).rows[0].n,
      ).toBe(exportsBefore);

      // The worker finishes the queued exports; the next hourly run queues the waiting ones.
      const finish = async () => {
        const queued = await q(
          "SELECT id FROM report_exports WHERE organization_id = ANY($1) AND status = 'queued'",
          [scope],
        );
        for (const r of queued.rows) {
          const summary = await worker.runExportWorker(workerDeps(), {
            exportId: r.id,
            maxJobs: 1,
          });
          expect(summary.ready).toBe(1);
        }
      };
      await finish();
      const second = await call("scheduled-reports", `${KEY}:q:2`);
      expect(second.body.counts.queued).toBeGreaterThanOrEqual(2);
      expect(await ownerRuns()).toBe(4);
      await finish();
      // Running again later the same day (new key): nothing is due any more.
      await call("scheduled-reports", `${KEY}:q:3`);

      const rows = await scheduleRows(scope);
      for (const row of rows) {
        const runs = await runsOf(row.id);
        expect(runs).toHaveLength(1);
        expect(runs[0].run_on).toBe(today); // UTC, whatever the session's time zone
        expect(row.next_run_on > today).toBe(true);
        const exp = await exportOf(runs[0].export_id);
        expect(exp).toMatchObject({
          organization_id: row.organization_id,
          requested_by_user_id: row.owner_user_id,
          scope: "organization",
          report_type: row.report_type,
          format: row.format,
          status: "ready",
        });
        expect(exp.parameters).toEqual(row.parameters);
        exportsBySchedule[row.id] = exp.id;
      }
      const n = await q(
        "SELECT count(*)::int AS n FROM report_exports WHERE organization_id = ANY($1)",
        [scope],
      );
      expect(n.rows[0].n).toBe(due.length);
      const audit = await q(
        `SELECT count(*)::int AS n FROM audit_events
          WHERE action = 'report.export_requested' AND organization_id = ANY($1)
            AND details ? 'scheduleId'`,
        [scope],
      );
      expect(audit.rows[0].n).toBe(due.length);

      // The answer and the logs carry counts only: no names, e-mails, slugs or report data.
      for (const secret of [
        "s157a",
        "s157b",
        "s157e",
        "@",
        "Integration test",
        A.owner,
        ...Object.values(exportsBySchedule),
      ]) {
        expect(text).not.toContain(secret);
        expect(JSON.stringify(first.body)).not.toContain(secret);
      }
    });

    it("the existing worker builds each file as the owner, with only that organization's data", async () => {
      const fileText = async (scheduleId: string) => {
        const exp = await exportOf(exportsBySchedule[scheduleId]);
        expect(exp.status).toBe("ready");
        return readFile(fileOf(exp.storage_key), "utf8");
      };
      const owner = actor(orgRef(A), A.owner, "owner");
      for (const p of plan) {
        const content = await fileText(created[p.report]);
        expect(content.split("\n")[0]).toContain(csv.csvHeadings(p.report)[0]);
        expect(content).not.toMatch(/s157b|s157e/);
        if (p.report !== "completion") {
          // Byte for byte what a manual export with the same filters builds (the same builder).
          const manual = await csv.buildCsvExport(
            owner,
            p.report,
            csv.exportParameters(p.report, p.query),
          );
          expect(content).toBe(Buffer.from(manual.bytes).toString("utf8"));
        }
      }
      expect(await fileText(created.completion)).toContain("Integration test s157a");
      expect(await fileText(created.learners)).toContain("s157a learner");
      expect(await fileText(created.certificates)).toContain("s157a learner");
      const bLearners = await fileText(created.b);
      expect(bLearners).toContain("s157b learner");
      expect(bLearners).not.toContain("s157a");

      // The empty organization: a header-only learner file and a zero summary.
      const eLearners = (await fileText(created["e-learners"])).trim().split("\n");
      expect(eLearners).toHaveLength(1);
      const eCompletion = (await fileText(created["e-completion"])).trim().split("\n");
      expect(eCompletion).toHaveLength(2);
      expect(eCompletion[1]).toContain("Integration test s157e");
    });

    it("report-notices: one in-app notice per export, to the owner only; never twice", async () => {
      const first = await call("report-notices", `${KEY}:n:1`, { batchSize: 500 });
      expect(first.status).toBe(200);
      expect(Object.keys(first.body.counts).sort()).toEqual(["checked", "created"]);
      const notices = await q(
        `SELECT organization_id, user_id, kind::text AS kind, title, report_export_id
           FROM notifications WHERE organization_id = ANY($1) AND kind = 'scheduled_report'
          ORDER BY title`,
        [[A.id, B.id, E.id]],
      );
      const exportIds = Object.values(exportsBySchedule);
      expect(notices.rows).toHaveLength(exportIds.length);
      for (const n of notices.rows) {
        const exp = await exportOf(n.report_export_id);
        expect(n.user_id).toBe(exp.requested_by_user_id);
        expect(n.organization_id).toBe(exp.organization_id);
        expect(n.title).toMatch(
          /^Your scheduled (completion|cohorts|learners|certificates) report is ready$/,
        );
      }
      expect((await call("report-notices", `${KEY}:n:1`)).body.state).toBe("done");
      await call("report-notices", `${KEY}:n:2`, { batchSize: 500 });
      const again = await q(
        "SELECT count(*)::int AS n FROM notifications WHERE organization_id = ANY($1) AND kind = 'scheduled_report'",
        [[A.id, B.id, E.id]],
      );
      expect(again.rows[0].n).toBe(exportIds.length);

      const mine = await notifications.listNotifications(actor(orgRef(A), A.owner, "owner"));
      const notice = mine.find((n) => n.kind === "scheduled_report")!;
      expect(notifications.notificationHref(slugOf(A), notice)).toBe(
        `/org/${slugOf(A)}/reports/exports`,
      );
      // Nobody else in A got one.
      for (const who of [A.admin, A.learner1]) {
        const list = await notifications.listNotifications(actor(orgRef(A), who, "admin"));
        expect(list.filter((n) => n.kind === "scheduled_report")).toEqual([]);
      }
    });

    it("downloads: only the owner, through a short signed link that expires", async () => {
      const exportId = exportsBySchedule[created.learners];
      const owner = actor(orgRef(A), A.owner, "owner");
      clock = Date.now();
      const ok = await download.downloadExport(owner, exportId, local);
      expect(ok.ok).toBe(true);
      if (!ok.ok) return;
      expect(ok.link.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(5 * 60_000 + 1_000);
      expect(ok.link.url).not.toMatch(/s157a|exports\//);
      const token = ok.link.url.split("/").pop()!;
      expect(local.verifyDownloadToken(token).ok).toBe(true);
      clock = Date.now() + 6 * 60_000; // after the link's lifetime
      expect(local.verifyDownloadToken(token)).toMatchObject({ ok: false });
      clock = Date.now();

      const refused = { ok: false, refusal: "not_found" };
      for (const who of [
        actor(orgRef(A), A.admin, "admin"),
        actor(orgRef(A), A.coordinator, "coordinator"),
        actor(orgRef(A), A.learner1, "learner"),
        actor(orgRef(B), B.owner, "owner"),
        actor(orgRef(A), B.owner, "owner"),
      ]) {
        expect(await download.downloadExport(who, exportId, local)).toEqual(refused);
      }
      // An expired export cannot be downloaded any more (before the clean-up deletes it).
      await committed(async (t) => {
        await t.q("SET LOCAL session_replication_role = replica");
        await t.q(
          `UPDATE report_exports SET started_at = started_at - interval '8 days',
                  completed_at = completed_at - interval '8 days',
                  expires_at = expires_at - interval '8 days'
            WHERE id = $1`,
          [exportsBySchedule[created.cohorts]],
        );
      });
      expect(
        await download.downloadExport(owner, exportsBySchedule[created.cohorts], local),
      ).toEqual(refused);
    });

    it("pauses (permission_lost) instead of exporting when the owner lost the role", async () => {
      await committed(async (s) => {
        await s.q("SET LOCAL session_replication_role = replica");
        await s.q(
          "UPDATE memberships SET role = 'learner' WHERE organization_id = $1 AND user_id = $2",
          [A.id, A.coordinator],
        );
      });
      await makeDue([created.coord]);
      const before = await runsOf(created.coord);
      const res = await call("scheduled-reports", `${KEY}:q:lost`);
      expect(res.body.counts.paused).toBeGreaterThanOrEqual(1);
      const row = (await scheduleRows([A.id])).find((r) => r.id === created.coord)!;
      expect(row).toMatchObject({ status: "paused", paused_reason: "permission_lost" });
      expect(await runsOf(created.coord)).toHaveLength(before.length);
      const resume = await schedules
        .changeReportSchedule(actor(orgRef(A), A.admin, "admin"), created.coord, "resume")
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(resume).toBeInstanceOf(errors.RuleViolationError);
    });

    it("a failed run is retried with the same key and queues exactly once", async () => {
      const id = (
        await schedules.createReportSchedule(actor(orgRef(B), B.owner, "owner"), {
          report: "completion",
          format: "pdf",
          query: {},
          frequency: "weekly",
          runDay: 2,
        })
      ).scheduleId;
      await makeDue([id]);
      // Simulated failure: another transaction holds B's export lock longer than the job's
      // lock timeout (2 s).
      const blocker = new pg.Client({ connectionString: TEST_DB.admin });
      await blocker.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT app.lock_report_exports($1)", [B.id]);
        const failed = await call("scheduled-reports", `${KEY}:q:retry`);
        expect([409, 503]).toContain(failed.status);
        await blocker.query("ROLLBACK");
      } finally {
        await blocker.end();
      }
      const stored = await q(
        "SELECT status::text AS status, execution FROM automation_job_runs WHERE idempotency_key = $1",
        [`${KEY}:q:retry`],
      );
      expect(stored.rows[0]).toMatchObject({ status: "failed", execution: 1 });
      expect(await runsOf(id)).toHaveLength(0);

      const retried = await call("scheduled-reports", `${KEY}:q:retry`);
      expect(retried.status).toBe(200);
      expect(retried.body.state).toBe("started");
      const again = await call("scheduled-reports", `${KEY}:q:retry`);
      expect(again.body.state).toBe("done");
      const runs = await runsOf(id);
      expect(runs).toHaveLength(1);
      const n = await q(
        "SELECT count(*)::int AS n FROM report_exports WHERE organization_id = $1 AND format = 'pdf'",
        [B.id],
      );
      expect(n.rows[0].n).toBe(1);
      const execution = await q(
        "SELECT execution FROM automation_job_runs WHERE idempotency_key = $1",
        [`${KEY}:q:retry`],
      );
      expect(execution.rows[0].execution).toBe(2);
    });

    it("more than 100 due schedules: batches of 100, then the rest; replays add nothing", async () => {
      D = await newOrg("s157d");
      // Test data only: 120 identical schedules inserted directly (the web function allows 5 per
      // person / 25 per organization; this checks the job's batching, not those limits).
      await q(
        `INSERT INTO report_schedules (organization_id, owner_user_id, report_type, format,
                                       parameters, frequency, run_day, next_run_on)
         SELECT $1, $2, 'completion', 'csv', '{}'::jsonb, 'weekly', 1,
                (now() AT TIME ZONE 'UTC')::date
           FROM generate_series(1, 120)`,
        [D.id, D.owner],
      );
      const batch1 = await call("scheduled-reports", `${KEY}:bulk:1`, { batchSize: 1000 });
      expect(batch1.body.counts).toMatchObject({ checked: 100, queued: 100 });
      expect(batch1.body.more).toBe(true);
      const batch2 = await call("scheduled-reports", `${KEY}:bulk:2`, { batchSize: 100 });
      expect(batch2.body.counts).toMatchObject({ checked: 20, queued: 20 });
      expect(batch2.body.more).toBe(false);
      for (const key of [`${KEY}:bulk:1`, `${KEY}:bulk:2`]) {
        expect((await call("scheduled-reports", key)).body.state).toBe("done");
      }
      const runs = await q(
        "SELECT count(*)::int AS n, count(DISTINCT export_id)::int AS e FROM report_schedule_runs WHERE organization_id = $1",
        [D.id],
      );
      // 120 runs, ONE export: identical requests of one owner share the active export.
      expect(runs.rows[0]).toEqual({ n: 120, e: 1 });
      const still = await q(
        "SELECT count(*)::int AS n FROM report_schedules WHERE organization_id = $1 AND next_run_on <= (now() AT TIME ZONE 'UTC')::date",
        [D.id],
      );
      expect(still.rows[0].n).toBe(0);
    });
  });
});
