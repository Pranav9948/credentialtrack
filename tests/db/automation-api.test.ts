import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAutomationHandler } from "@/lambda/automation-api";
import {
  FakeEmailSender,
  type EmailMessage,
  type EmailOutcome,
  type EmailSendContext,
  type EmailSender,
} from "@/server/automation/email";
import { createAutomationService, type AutomationService } from "@/server/automation/service";
import {
  AutomationRoleError,
  createPgAutomationStore,
  type AutomationPool,
  type AutomationStore,
} from "@/server/automation/store";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { generateSigningSecret, sealOutgoingSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import { matchSignature, readSignedHeaders } from "@/server/integrations/webhooks/signature";
import { APP_ROLE, Session, type Org } from "./integration-fixture";
import {
  TEST_DB,
  acquireAutomationLock,
  acquireExpiryJobLock,
  acquireExportJobLock,
  hasTestDatabase,
} from "./test-db";

/**
 * Stage 15.4: the Automation API on real PostgreSQL (credentialtrack_test only).
 *
 * The store connects as credentialtrack_automation through the admin URL with `-c role=...`
 * (the role has PASSWORD NULL: nobody can log in as it). Data is COMMITTED, because the fence is
 * about real transactions; this file's organizations are deleted afterwards. The automation
 * functions work across organizations, so the file holds the automation lock and every assertion
 * looks only at its own organizations.
 */
const AUTOMATION = "credentialtrack_automation";
const CLIENT = "7automationclientid0000000";
const NOW_S = () => Math.floor(Date.now() / 1000);
const KMS_KEY = "automation-db-test-fake-kms-key-0123456789";
const KEY_PREFIX = `t154:${randomUUID().slice(0, 8)}:`;
const RUN = "POST /automation/v1/jobs/{job}/run";
const CLAIM = "POST /automation/v1/webhook-deliveries/claim";
const RESULT = "POST /automation/v1/webhook-deliveries/{deliveryId}/result";

describe.skipIf(!hasTestDatabase)("Automation API on real PostgreSQL", () => {
  const clients: pg.Client[] = [];
  const orgs: Org[] = [];
  let admin: pg.Client;
  let pool: pg.Pool;
  let appPool: pg.Pool;
  let store: AutomationStore;
  let handler: ReturnType<typeof createAutomationHandler>;
  // This file COMMITS certificates and cohorts (createOrg), which the cross-organization expiry and
  // reminder jobs would see, and runs the scheduled-reports job, which queues exports: hold the
  // export and expiry job locks too (lock order: see tests/db/test-db.ts).
  const releases: (() => Promise<void>)[] = [];
  const kms = new FakeKms(KMS_KEY);

  const poolAs = (role: string) => {
    const url = new URL(TEST_DB.admin!);
    url.searchParams.set("options", `-c role=${role}`);
    const p = new pg.Pool({ connectionString: url.toString(), max: 2 });
    p.on("error", () => {});
    return p;
  };

  beforeAll(async () => {
    releases.push(await acquireExportJobLock());
    releases.push(await acquireExpiryJobLock());
    releases.push(await acquireAutomationLock());
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    clients.push(admin);
    pool = poolAs(AUTOMATION);
    appPool = poolAs(APP_ROLE);
    store = createPgAutomationStore(pool as unknown as AutomationPool);
    const service: AutomationService = createAutomationService({
      store,
      edge: new FakeEdgeStore(),
      automationClientId: CLIENT,
      limits: { [RUN]: 10_000, [CLAIM]: 10_000, [RESULT]: 10_000 },
      kms,
      email: null,
    });
    handler = createAutomationHandler(async () => service);
  }, 120_000); // may wait for the other files that hold these locks

  afterAll(async () => {
    try {
      if (orgs.length > 0) {
        const people = orgs.flatMap((o) => [
          o.owner,
          o.admin,
          o.coordinator,
          o.learner1,
          o.learner2,
        ]);
        await admin.query("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
        await admin.query("DELETE FROM users WHERE id = ANY($1)", [people]);
      }
      await admin?.query("DELETE FROM automation_job_runs WHERE idempotency_key LIKE $1", [
        `${KEY_PREFIX}%`,
      ]);
    } finally {
      await pool?.end();
      await appPool?.end();
      for (const c of clients) await c.end();
      for (const release of releases.reverse()) await release();
    }
  });

  /** A committed organization (fixture of integration-fixture.ts). */
  async function newOrg(label: string): Promise<Org> {
    await admin.query("BEGIN");
    try {
      const o = await new Session(admin).createOrg(label);
      // Committed events would be claimed by the event processor tests (as in reminders.test.ts).
      await admin.query("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      await admin.query("COMMIT");
      orgs.push(o);
      return o;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }

  /** Runs statements in one committed admin transaction. */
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

  /** Learner 1's open cohort ended two days ago: overdue (0060 decision E5). */
  const makeOverdue = (o: Org) =>
    committed(async (s) => {
      await s.q("SET LOCAL session_replication_role = replica");
      await s.q(
        `UPDATE cohorts SET start_date = '2020-01-01',
                            end_date = (now() AT TIME ZONE 'UTC')::date - 2
          WHERE id = $1`,
        [o.cohort],
      );
    });

  const overdueNotices = async (o: Org) =>
    (
      await admin.query(
        `SELECT count(*)::int AS n FROM notifications
          WHERE organization_id = $1 AND kind IN ('training_overdue', 'overdue_summary')`,
        [o.id],
      )
    ).rows[0].n as number;

  const call = async (input: {
    routeKey: string;
    path?: Record<string, string>;
    key?: string;
    body?: unknown;
    client?: string;
  }) => {
    const result = await handler({
      routeKey: input.routeKey,
      pathParameters: input.path,
      headers: {
        "content-type": "application/json",
        ...(input.key ? { "idempotency-key": input.key } : {}),
      },
      body: JSON.stringify(input.body ?? {}),
      requestContext: {
        requestId: "db-test",
        authorizer: {
          lambda: {
            clientId: input.client ?? CLIENT,
            scopes: "automation.jobs automation.webhooks",
            expiresAt: NOW_S() + 600,
          },
        },
      },
    });
    return { status: result.statusCode, body: JSON.parse(result.body) };
  };

  const jobRuns = async (key: string) =>
    (
      await admin.query(
        "SELECT job, status, execution, result FROM automation_job_runs WHERE idempotency_key = $1",
        [key],
      )
    ).rows;

  describe("connection role", () => {
    it("works only as credentialtrack_automation; the web app's role is refused", async () => {
      expect(await call({ routeKey: "GET /automation/v1/health" })).toEqual({
        status: 200,
        body: { ok: true },
      });
      const wrong = createPgAutomationStore(appPool as unknown as AutomationPool);
      await expect(wrong.ping()).rejects.toBeInstanceOf(AutomationRoleError);
    });

    it("the automation role cannot read any table directly", async () => {
      const c = await pool.connect();
      try {
        for (const table of ["organizations", "users", "notifications", "automation_job_runs"]) {
          await expect(c.query(`SELECT 1 FROM public.${table} LIMIT 1`)).rejects.toMatchObject({
            code: "42501",
          });
        }
      } finally {
        c.release();
      }
    });
  });

  describe("jobs: idempotency, replay and fencing", () => {
    it("runs a job once per key; a replay returns the stored answer and changes nothing", async () => {
      const a = await newOrg("a154a");
      const b = await newOrg("a154b");
      await makeOverdue(a);
      const key = `${KEY_PREFIX}overdue-1`;

      const first = await call({ routeKey: RUN, path: { job: "overdue-training" }, key });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ job: "overdue-training", state: "started" });
      expect(first.body.counts.created).toBeGreaterThanOrEqual(2);
      expect(Object.values(first.body.counts).every((n) => Number.isInteger(n))).toBe(true);
      // Tenant isolation: notices only in the overdue organization, for its own people.
      expect(await overdueNotices(a)).toBe(2);
      expect(await overdueNotices(b)).toBe(0);
      const { rows: people } = await admin.query(
        `SELECT DISTINCT n.user_id FROM notifications n
          WHERE n.organization_id = $1 AND n.kind IN ('training_overdue', 'overdue_summary')`,
        [a.id],
      );
      expect(people.map((r) => r.user_id).sort()).toEqual([a.coordinator, a.learner1].sort());

      // Replay: the same key -> the stored answer, no second execution.
      const again = await call({ routeKey: RUN, path: { job: "overdue-training" }, key });
      expect(again).toEqual({
        status: 200,
        body: { ...first.body, state: "done" },
      });
      expect(await jobRuns(key)).toEqual([
        {
          job: "overdue_training",
          status: "succeeded",
          execution: 1,
          result: { counts: first.body.counts, more: first.body.more },
        },
      ]);

      // The same key for another job is refused.
      expect(await call({ routeKey: RUN, path: { job: "retention-cleanup" }, key })).toMatchObject({
        status: 409,
        body: { error: { code: "idempotency_key_reused" } },
      });
    });

    it("answers 409 busy while another worker holds the key", async () => {
      const key = `${KEY_PREFIX}busy-1`;
      expect(await store.beginJob("report-notices", key)).toMatchObject({ state: "started" });
      expect(await call({ routeKey: RUN, path: { job: "report-notices" }, key })).toMatchObject({
        status: 409,
        body: { error: { code: "busy" } },
      });
    });

    it("a fenced-out worker's changes are rolled back completely (409 superseded)", async () => {
      const c = await newOrg("a154c");
      await makeOverdue(c);
      const key = `${KEY_PREFIX}fence-1`;
      const old = await store.beginJob("overdue-training", key);
      expect(old).toMatchObject({ state: "started", execution: 1 });
      // A newer execution takes the run over (as job_begin does for a stale run).
      await admin.query(
        `UPDATE automation_job_runs SET execution = execution + 1, started_at = now()
          WHERE idempotency_key = $1`,
        [key],
      );
      const outcome = await store.runFencedJob("overdue-training", 1000, {
        runId: old.runId,
        execution: old.execution,
      });
      expect(outcome).toEqual({ finished: false });
      // The job function ran, but nothing of it was kept.
      expect(await overdueNotices(c)).toBe(0);
      expect(await jobRuns(key)).toEqual([
        { job: "overdue_training", status: "running", execution: 2, result: null },
      ]);

      // The current execution can still finish and keep its work.
      const current = await store.runFencedJob("overdue-training", 1000, {
        runId: old.runId,
        execution: 2,
      });
      expect(current).toMatchObject({ finished: true });
      expect(await overdueNotices(c)).toBe(2);
      expect(await jobRuns(key)).toEqual([
        expect.objectContaining({ status: "succeeded", execution: 2 }),
      ]);
    });

    it("every job maps to a function the automation role may run", async () => {
      // Batch size 1: each job does at most a little work on the shared test database.
      for (const job of [
        "report-notices",
        "webhook-time-events",
        "retention-cleanup",
        "scheduled-reports",
      ]) {
        const answer = await call({
          routeKey: RUN,
          path: { job },
          key: `${KEY_PREFIX}map-${job}`,
          body: { batchSize: 1 },
        });
        expect(answer, job).toMatchObject({ status: 200, body: { job, state: "started" } });
      }
    });
  });

  describe("Stage 15.5: overdue-training job through the API (committed data)", () => {
    const OVERDUE = { job: "overdue-training" };
    /** This organization's overdue notices: who, which kind and key (no duplicates allowed). */
    const noticesOf = async (o: Org) =>
      (
        await admin.query(
          `SELECT user_id, kind::text AS kind, reminder_key FROM notifications
            WHERE organization_id = $1 AND kind IN ('training_overdue', 'overdue_summary')
            ORDER BY kind, user_id`,
          [o.id],
        )
      ).rows;

    it("a failed run is repeated safely with the same key; afterwards the key only replays", async () => {
      const o = await newOrg("a155fail");
      await makeOverdue(o);
      const key = `${KEY_PREFIX}od-failed`;
      // An earlier attempt with this key failed (e.g. a timeout) before it created anything.
      const begun = await store.beginJob("overdue-training", key);
      expect(begun.state).toBe("started");
      expect(await store.failJob(begun, "job_failed")).toBe(true);
      expect(await noticesOf(o)).toEqual([]);

      const retry = await call({ routeKey: RUN, path: OVERDUE, key });
      expect(retry).toMatchObject({ status: 200, body: { state: "started" } });
      expect(await jobRuns(key)).toMatchObject([{ status: "succeeded", execution: 2 }]);
      const created = await noticesOf(o);
      expect(created.map((r) => [r.kind, r.user_id])).toEqual([
        ["overdue_summary", o.coordinator],
        ["training_overdue", o.learner1],
      ]);

      // n8n retries the same call (lost answer): stored answer, nothing new.
      const replay = await call({ routeKey: RUN, path: OVERDUE, key });
      expect(replay).toEqual({ status: 200, body: { ...retry.body, state: "done" } });
      expect(await noticesOf(o)).toEqual(created);
      expect(await jobRuns(key)).toMatchObject([{ status: "succeeded", execution: 2 }]);
    });

    it("a new key (next day or next batch) creates no second copy of any notice", async () => {
      const o = await newOrg("a155again");
      await makeOverdue(o);
      expect(
        await call({ routeKey: RUN, path: OVERDUE, key: `${KEY_PREFIX}od-day1` }),
      ).toMatchObject({ status: 200 });
      const first = await noticesOf(o);
      expect(first).toHaveLength(2);
      for (const key of [`${KEY_PREFIX}od-day2`, `${KEY_PREFIX}od-day3`]) {
        expect(await call({ routeKey: RUN, path: OVERDUE, key })).toMatchObject({
          status: 200,
          body: { state: "started" },
        });
      }
      expect(await noticesOf(o)).toEqual(first);
    });

    it("two runs at the same time with different keys: every notice exists once", async () => {
      const o = await newOrg("a155race");
      await makeOverdue(o);
      const answers = await Promise.all(
        ["race-1", "race-2"].map((k) =>
          call({ routeKey: RUN, path: OVERDUE, key: `${KEY_PREFIX}od-${k}` }),
        ),
      );
      for (const a of answers) expect(a).toMatchObject({ status: 200, body: { state: "started" } });
      const n = await noticesOf(o);
      expect(n.map((r) => [r.kind, r.user_id])).toEqual([
        ["overdue_summary", o.coordinator],
        ["training_overdue", o.learner1],
      ]);
    });

    it("no coordinator: owner and admin get the summary; the other organization gets nothing", async () => {
      const o = await newOrg("a155fb");
      const other = await newOrg("a155fbo");
      await committed(async (s) => {
        await s.q("DELETE FROM memberships WHERE organization_id = $1 AND user_id = $2", [
          o.id,
          o.coordinator,
        ]);
      });
      await makeOverdue(o);
      await call({ routeKey: RUN, path: OVERDUE, key: `${KEY_PREFIX}od-fallback` });
      const summary = (await noticesOf(o)).filter((r) => r.kind === "overdue_summary");
      expect(summary.map((r) => r.user_id).sort()).toEqual([o.owner, o.admin].sort());
      expect(await noticesOf(other)).toEqual([]);
    });

    it("batch size 1: the answer says `more` and the next key continues; each notice once", async () => {
      const o = await newOrg("a155batch");
      await makeOverdue(o);
      let first: { body: { more: boolean; counts: Record<string, number> } } | undefined;
      for (let i = 1; i <= 30 && (await noticesOf(o)).length < 2; i++) {
        const answer = await call({
          routeKey: RUN,
          path: OVERDUE,
          key: `${KEY_PREFIX}od-batch-${i}`,
          body: { batchSize: 1 },
        });
        expect(answer.status).toBe(200);
        expect(answer.body.counts.created).toBeLessThanOrEqual(1);
        first ??= answer;
      }
      expect(first?.body).toMatchObject({ more: true, counts: { checked: 1 } });
      const n = await noticesOf(o);
      expect(n).toHaveLength(2);
      expect(new Set(n.map((r) => `${r.user_id}|${r.reminder_key}`)).size).toBe(2);
    });
  });

  describe("Stage 15.6: notification e-mails with the fake sender (committed data)", () => {
    const APP = "https://app.example.com";
    const EMAILS = { job: "notification-emails" };
    /** Fake sender with per-address scripted answers; everything else is "sent" by the fake. */
    class ScriptedSender implements EmailSender {
      readonly kind = "fake";
      readonly fake = new FakeEmailSender();
      readonly script = new Map<string, (EmailOutcome | "throw")[]>();
      readonly calls: EmailSendContext[] = [];
      async send(message: EmailMessage, context: EmailSendContext): Promise<EmailOutcome> {
        this.calls.push(context);
        const next = this.script.get(message.to)?.shift();
        if (next === "throw") throw new Error("connection reset");
        return next ?? this.fake.send(message, context);
      }
    }
    let sender: ScriptedSender;
    let emailHandler: ReturnType<typeof createAutomationHandler>;

    beforeAll(() => {
      sender = new ScriptedSender();
      const service = createAutomationService({
        store,
        edge: new FakeEdgeStore(),
        automationClientId: CLIENT,
        limits: { [RUN]: 10_000 },
        kms: null,
        email: { sender, appUrl: APP },
      });
      emailHandler = createAutomationHandler(async () => service);
    });

    const runEmails = async (key: string, h = emailHandler) => {
      const result = await h({
        routeKey: RUN,
        pathParameters: EMAILS,
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: "{}",
        requestContext: {
          requestId: "db-test",
          authorizer: {
            lambda: { clientId: CLIENT, scopes: "automation.jobs", expiresAt: NOW_S() + 600 },
          },
        },
      });
      return { status: result.statusCode, body: JSON.parse(result.body), raw: result.body };
    };

    /** An organization whose learner 1 and coordinator have an overdue notice and e-mail on. */
    async function withNotices(label: string, emailOn = true) {
      const o = await newOrg(label);
      await makeOverdue(o);
      await call({
        routeKey: RUN,
        path: { job: "overdue-training" },
        key: `${KEY_PREFIX}${label}-od`,
      });
      if (emailOn) {
        await committed(async (s) => {
          for (const user of [o.learner1, o.coordinator]) {
            await s.q(
              `INSERT INTO email_preferences (organization_id, user_id, reminder_emails)
               VALUES ($1, $2, true)`,
              [o.id, user],
            );
          }
        });
      }
      return o;
    }
    const addressOf = async (user: string) =>
      (await admin.query("SELECT email::text AS e FROM users WHERE id = $1", [user])).rows[0]
        .e as string;
    const deliveries = async (o: Org) =>
      (
        await admin.query(
          `SELECT e.id, e.user_id, e.notification_kind AS kind, e.template, e.status::text AS status,
                  e.attempts, e.max_attempts, e.last_error_code, e.provider_message_id,
                  e.next_attempt_at > now() AS waiting
             FROM email_deliveries e WHERE e.organization_id = $1 ORDER BY e.notification_kind`,
          [o.id],
        )
      ).rows;
    const makeDue = (o: Org) =>
      admin.query(
        `UPDATE email_deliveries SET next_attempt_at = now() - interval '1 second'
          WHERE organization_id = $1`,
        [o.id],
      );

    it("queued, sent once through the fake sender; replays and later runs send nothing more", async () => {
      const o = await withNotices("e156ok");
      const first = await runEmails(`${KEY_PREFIX}mail-1`);
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ job: "notification-emails", state: "started" });
      expect(first.body.counts.emailsSent).toBeGreaterThanOrEqual(2);
      expect(first.raw).not.toContain("@");

      const rows = await deliveries(o);
      expect(rows).toMatchObject([
        { kind: "overdue_summary", user_id: o.coordinator, status: "sent", attempts: 1 },
        { kind: "training_overdue", user_id: o.learner1, status: "sent", attempts: 1 },
      ]);
      for (const r of rows) {
        expect(r).toMatchObject({ template: "notification_v1", last_error_code: null });
        expect(r.provider_message_id).toMatch(/^fake-/);
        expect(sender.fake.sentCount(r.id)).toBe(1);
      }
      const sent = (id: string) => sender.fake.deliveries.find((d) => d.context.deliveryId === id)!;
      expect(sent(rows[0].id).message).toMatchObject({
        to: await addressOf(o.coordinator),
        subject: "Weekly overdue training summary in CredentialTrack",
      });
      expect(sent(rows[0].id).message.text).toContain(`/org/`);
      expect(sent(rows[0].id).message.text).toMatch(/\/cohorts\n/);
      expect(sent(rows[1].id).message.to).toBe(await addressOf(o.learner1));
      expect(sent(rows[1].id).message.html).toMatch(/\/my-training"/);

      // Replay of the same key: the stored answer; a new key: nothing left to send.
      expect(await runEmails(`${KEY_PREFIX}mail-1`)).toMatchObject({ body: { state: "done" } });
      expect(await runEmails(`${KEY_PREFIX}mail-2`)).toMatchObject({ status: 200 });
      for (const r of rows) expect(sender.fake.sentCount(r.id)).toBe(1);
      expect(await deliveries(o)).toEqual(rows);
    });

    it("retryable: waits (1 min backoff), then sent on attempt 2; dead letter after the last attempt", async () => {
      const o = await withNotices("e156retry");
      const learner = await addressOf(o.learner1);
      const coordinator = await addressOf(o.coordinator);
      const throttled: EmailOutcome = { outcome: "retryable", errorCode: "provider_throttled" };
      sender.script.set(learner, [throttled, throttled]);
      sender.script.set(coordinator, [throttled]);
      await runEmails(`${KEY_PREFIX}retry-1`);
      let rows = await deliveries(o);
      expect(rows).toMatchObject([
        { status: "retrying", attempts: 1, waiting: true, last_error_code: "provider_throttled" },
        { status: "retrying", attempts: 1, waiting: true, last_error_code: "provider_throttled" },
      ]);
      // Two attempts in total (the default is 5), so the learner's second failure is the last.
      await admin.query("UPDATE email_deliveries SET max_attempts = 2 WHERE organization_id = $1", [
        o.id,
      ]);

      // Not due yet: a run now does not touch them.
      await runEmails(`${KEY_PREFIX}retry-2`);
      expect((await deliveries(o)).map((r) => r.attempts)).toEqual([1, 1]);

      await makeDue(o);
      await runEmails(`${KEY_PREFIX}retry-3`);
      rows = await deliveries(o);
      const byUser = (u: string) => rows.find((r) => r.user_id === u)!;
      expect(byUser(o.coordinator)).toMatchObject({ status: "sent", attempts: 2 });
      expect(byUser(o.learner1)).toMatchObject({
        status: "dead_lettered",
        attempts: 2,
        last_error_code: "provider_throttled",
      });
      expect(sender.fake.sentCount(byUser(o.coordinator).id)).toBe(1);

      // Final states are never claimed again.
      await makeDue(o);
      const before = sender.calls.length;
      await runEmails(`${KEY_PREFIX}retry-4`);
      expect(sender.calls.slice(before).some((c) => rows.some((r) => r.id === c.deliveryId))).toBe(
        false,
      );
      expect(await deliveries(o)).toMatchObject(rows.map((r) => ({ status: r.status })));
      expect(sender.fake.sentCount(byUser(o.learner1).id)).toBe(0);
    });

    it("permanent refusal -> failed; adapter error -> unknown; neither is ever sent again", async () => {
      const o = await withNotices("e156final");
      sender.script.set(await addressOf(o.learner1), [
        { outcome: "permanent", errorCode: "provider_rejected" },
      ]);
      sender.script.set(await addressOf(o.coordinator), ["throw"]);
      await runEmails(`${KEY_PREFIX}final-1`);
      const rows = await deliveries(o);
      const byUser = (u: string) => rows.find((r) => r.user_id === u)!;
      expect(byUser(o.learner1)).toMatchObject({
        status: "failed",
        attempts: 1,
        last_error_code: "provider_rejected",
        provider_message_id: null,
      });
      expect(byUser(o.coordinator)).toMatchObject({
        status: "unknown",
        attempts: 1,
        last_error_code: "result_unknown",
        provider_message_id: null,
      });
      await makeDue(o);
      const calls = sender.calls.length;
      await runEmails(`${KEY_PREFIX}final-2`);
      expect(sender.calls.slice(calls).some((c) => rows.some((r) => r.id === c.deliveryId))).toBe(
        false,
      );
      for (const r of rows) expect(sender.fake.sentCount(r.id)).toBe(0);
    });

    it("no verified address (NULL): failed invalid_recipient, never handed to the sender", async () => {
      const o = await withNotices("e156noaddr");
      await admin.query("UPDATE users SET email = NULL WHERE id = $1", [o.learner1]);
      const calls = sender.calls.length;
      await runEmails(`${KEY_PREFIX}noaddr-1`);
      const row = (await deliveries(o)).find((r) => r.user_id === o.learner1)!;
      expect(row).toMatchObject({
        status: "failed",
        attempts: 1,
        last_error_code: "invalid_recipient",
      });
      expect(sender.calls.slice(calls).some((c) => c.deliveryId === row.id)).toBe(false);
    });

    it("gate closed: the job does not exist (404) and nothing is queued", async () => {
      const o = await withNotices("e156closed");
      const closed = await runEmails(`${KEY_PREFIX}closed-1`, handler);
      expect(closed).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
      expect(await deliveries(o)).toEqual([]);
    });

    it("the preference is required: no row or off -> no e-mail at all", async () => {
      const o = await withNotices("e156pref", false);
      await committed(async (s) => {
        await s.q(
          `INSERT INTO email_preferences (organization_id, user_id, reminder_emails)
           VALUES ($1, $2, false)`,
          [o.id, o.coordinator],
        );
      });
      await runEmails(`${KEY_PREFIX}pref-1`);
      expect(await deliveries(o)).toEqual([]);
    });
  });

  describe("webhook deliveries", () => {
    it("claim -> signed request -> result; a replayed or foreign claim token is refused", async () => {
      const d = await newOrg("a154d");
      const e = await newOrg("a154e");
      const setup = async (o: Org) => {
        const secret = generateSigningSecret();
        let endpointId = "";
        await committed(async (s) => {
          const ctx = { userId: o.owner, orgId: o.id };
          endpointId = (
            await s.as(
              APP_ROLE,
              "SELECT app.webhook_endpoint_create($1, $2, $3, $4) AS id",
              [
                o.id,
                o.integration,
                `https://hooks-${o.id.slice(0, 8)}.example.com/ct`,
                ["webhook.ping"],
              ],
              ctx,
            )
          ).rows[0].id as string;
          const secretId = randomUUID();
          const sealed = await sealOutgoingSigningSecret(
            kms,
            { organizationId: o.id, endpointId, secretId },
            secret,
          );
          await s.as(
            APP_ROLE,
            "SELECT app.webhook_endpoint_secret_add($1, $2, $3, $4, $5, $6, $7, $8)",
            [
              o.id,
              endpointId,
              secretId,
              sealed.kmsKeyArn,
              sealed.encryptedDataKey,
              sealed.iv,
              sealed.ciphertext,
              sealed.authTag,
            ],
            ctx,
          );
          await s.as(
            APP_ROLE,
            "SELECT app.webhook_endpoint_send_ping($1, $2)",
            [o.id, endpointId],
            ctx,
          );
        });
        return { secret, endpointId };
      };
      const dSetup = await setup(d);
      const eSetup = await setup(e);

      const claim = await call({ routeKey: CLAIM, body: { limit: 10 } });
      expect(claim.status).toBe(200);
      const mine = (claim.body.deliveries as { body: string }[]).filter((x) =>
        [d.id, e.id].includes(JSON.parse(x.body).organizationId),
      ) as {
        deliveryId: string;
        claimToken: string;
        url: string;
        headers: Record<string, string>;
        body: string;
      }[];
      expect(mine).toHaveLength(2);
      const byOrg = (o: Org) => mine.find((x) => JSON.parse(x.body).organizationId === o.id)!;
      const dd = byOrg(d);
      const ed = byOrg(e);

      // Each request is signed with ITS endpoint's secret only.
      for (const [delivery, own, other] of [
        [dd, dSetup.secret, eSetup.secret],
        [ed, eSetup.secret, dSetup.secret],
      ] as const) {
        const headers = new Map(Object.entries(delivery.headers));
        const signed = readSignedHeaders({ get: (n) => headers.get(n) ?? null }, NOW_S());
        expect(signed.ok).toBe(true);
        if (!signed.ok) return;
        const body = Buffer.from(delivery.body, "utf8");
        expect(matchSignature([{ key: 1, secret: Buffer.from(own) }], signed.value, body)).toBe(1);
        expect(
          matchSignature([{ key: 2, secret: Buffer.from(other) }], signed.value, body),
        ).toBeNull();
        expect(JSON.parse(delivery.body)).toMatchObject({ type: "webhook.ping" });
      }
      expect(JSON.parse(dd.body).data).toEqual({ endpointId: dSetup.endpointId });

      // Cross-organization: e's claim token cannot settle d's delivery.
      const result = (deliveryId: string, claimToken: string, httpStatus = 204) =>
        call({
          routeKey: RESULT,
          path: { deliveryId },
          body: { claimToken, httpStatus, durationMs: 80 },
        });
      expect(await result(dd.deliveryId, ed.claimToken)).toMatchObject({
        status: 409,
        body: { error: { code: "claim_lost" } },
      });
      expect(await result(dd.deliveryId, randomUUID())).toMatchObject({ status: 409 });

      // The right token settles it once; a replay of the same result is refused.
      expect(await result(dd.deliveryId, dd.claimToken)).toEqual({
        status: 200,
        body: { status: "succeeded" },
      });
      expect(await result(dd.deliveryId, dd.claimToken)).toMatchObject({
        status: 409,
        body: { error: { code: "claim_lost" } },
      });

      // A failure the database retries later.
      const retry = await call({
        routeKey: RESULT,
        path: { deliveryId: ed.deliveryId },
        body: { claimToken: ed.claimToken, errorCode: "timeout", durationMs: 10_000 },
      });
      expect(retry).toMatchObject({ status: 200, body: { status: "retrying" } });
      expect(Date.parse(retry.body.nextAttemptAt)).toBeGreaterThan(Date.now());

      const { rows } = await admin.query(
        `SELECT organization_id, status::text, last_error_code FROM webhook_deliveries
          WHERE organization_id = ANY($1) ORDER BY organization_id = $2 DESC`,
        [[d.id, e.id], d.id],
      );
      expect(rows).toEqual([
        { organization_id: d.id, status: "succeeded", last_error_code: null },
        { organization_id: e.id, status: "retrying", last_error_code: "timeout" },
      ]);
    });
  });
});
