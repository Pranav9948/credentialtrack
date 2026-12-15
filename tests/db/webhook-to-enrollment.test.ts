import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakeEdgeStore } from "@/server/integrations/edge/fake";
import { generateSigningSecret, sealSigningSecret } from "@/server/integrations/envelope";
import { FakeKms } from "@/server/integrations/kms-fake";
import {
  createPgProcessorStore,
  type ProcessorPool,
  type ProcessorStore,
} from "@/server/integrations/processor/store";
import { runEventProcessor } from "@/server/integrations/processor/worker";
import { createIngestService, type IngestService } from "@/server/integrations/webhooks/ingest";
import { signWebhook } from "@/server/integrations/webhooks/signature";
import { createPgIngestStore, type Queryable } from "@/server/integrations/webhooks/store";
import { INTEGRATION_ROLES, Session, type Org } from "./integration-fixture";
import { TEST_DB, acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Stage 13.6 Gate 0: the COMPLETE flow, from a signed webhook to the enrollment.
 *
 * The real ingest service and the real processor run against the real test database, each as its
 * own database role. No event is inserted by hand: the processor only ever sees what intake
 * stored. (Intake and processor each had their own tests before, with different payload shapes,
 * so both passed although a real enrollment webhook could never succeed.)
 *
 * Isolation: committed data, so the file holds the processor queue lock, and every event is
 * made due long ago before it is processed: claiming one event takes exactly that event.
 * KMS and the edge store are the local fakes. Synthetic data only.
 */
describe.skipIf(!hasTestDatabase)("webhook -> event -> enrollment (real PostgreSQL)", () => {
  let releaseQueueLock: (() => Promise<void>) | undefined;
  let admin: pg.Client;
  const pools: pg.Pool[] = [];
  let ingestDb: Queryable;
  let service: IngestService;
  let processorStore: ProcessorStore;
  const kms = new FakeKms("t136-fake-kms-key-material-0123456789abcdef");
  const orgs: Org[] = [];
  const secrets = new Map<string, string>();

  const q = (sql: string, params: unknown[] = []) => admin.query(sql, params);
  const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    // Every connection of a pool IS the integration role (the roles cannot log in locally).
    const poolAs = (role: string) => {
      const p = new pg.Pool({ connectionString: TEST_DB.admin, max: 4 });
      p.on("connect", (c) => void c.query(`SET ROLE ${role}`).catch(() => undefined));
      pools.push(p);
      return p;
    };
    ingestDb = poolAs(INTEGRATION_ROLES.ingest) as unknown as Queryable;
    service = newService();
    processorStore = createPgProcessorStore(
      poolAs(INTEGRATION_ROLES.processor) as unknown as ProcessorPool,
    );
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (orgs.length > 0) {
      await q("DELETE FROM organizations WHERE id = ANY($1)", [orgs.map((o) => o.id)]);
      const people = orgs.flatMap((o) => [o.owner, o.admin, o.coordinator, o.learner1, o.learner2]);
      await q("DELETE FROM users WHERE id = ANY($1)", [people]);
    }
    await admin?.end();
    await releaseQueueLock?.();
  });

  // ------------------------------------------------------------------------------ helpers
  function newService(edge = new FakeEdgeStore()): IngestService {
    return createIngestService({ store: createPgIngestStore(ingestDb), decryptor: kms, edge });
  }

  /** A committed organization whose integration has a REAL (sealed) signing secret. */
  async function newOrg(label: string): Promise<Org> {
    const plaintext = generateSigningSecret();
    await q("BEGIN");
    try {
      const o = await new Session(admin).createOrg(label);
      // Only events that arrive through the webhook count in this file.
      await q("DELETE FROM inbound_events WHERE organization_id = $1", [o.id]);
      const sealed = await sealSigningSecret(
        kms,
        { organizationId: o.id, integrationId: o.integration, secretId: o.secret },
        plaintext,
      );
      await q(
        `UPDATE integration_signing_secrets
            SET kms_key_arn = $2, encrypted_data_key = $3, iv = $4, ciphertext = $5, auth_tag = $6
          WHERE id = $1`,
        [
          o.secret,
          sealed.kmsKeyArn,
          sealed.encryptedDataKey,
          sealed.iv,
          sealed.ciphertext,
          sealed.authTag,
        ],
      );
      await q("COMMIT");
      orgs.push(o);
      secrets.set(o.id, plaintext);
      return o;
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  const enroll = (data: Record<string, unknown>) => ({ type: "enrollment.requested", data });

  /** Signs and sends a webhook exactly as a sender would. */
  function send(o: Org, deliveryId: string, body: unknown, via: IngestService = service) {
    const raw = Buffer.from(JSON.stringify(body));
    return via.ingest({
      publicId: o.publicId,
      headers: new Headers(signWebhook(secrets.get(o.id)!, deliveryId, raw)),
      rawBody: raw,
    });
  }

  /** Sends a webhook that must be accepted; returns the event id from the answer. */
  async function accept(o: Org, deliveryId: string, body: unknown): Promise<string> {
    const answer = await send(o, deliveryId, body);
    expect(answer.status).toBe(202);
    return (answer.body as { data: { eventId: string } }).data.eventId;
  }

  /** One processor run for exactly this event. */
  async function processEvent(id: string) {
    await q(
      "UPDATE inbound_events SET next_attempt_at = now() - interval '10 years' WHERE id = $1",
      [id],
    );
    return runEventProcessor({ store: processorStore, log: silent }, { maxEvents: 1 });
  }

  async function event(id: string) {
    const { rows } = await q(
      `SELECT organization_id, integration_id, delivery_id, event_type, payload, status::text,
              attempts, last_error_code, result_ref
         FROM inbound_events WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  const eventCount = async (o: Org): Promise<number> =>
    (await q("SELECT count(*)::int AS n FROM inbound_events WHERE organization_id = $1", [o.id]))
      .rows[0].n;

  /** Every enrollment of the organization except the fixture's own. */
  async function enrollments(o: Org) {
    const { rows } = await q(
      `SELECT id, cohort_id, user_id, status::text, enrolled_by_user_id
         FROM enrollments WHERE organization_id = $1 AND id <> $2`,
      [o.id, o.enrollment],
    );
    return rows;
  }

  async function enrollmentAudits(o: Org) {
    const { rows } = await q(
      `SELECT actor_user_id, target_type, target_id, details FROM audit_events
        WHERE organization_id = $1 AND action = 'enrollment.created'`,
      [o.id],
    );
    return rows;
  }

  // -------------------------------------------------------------------------------- tests
  it("a signed enrollment webhook enrolls the right learner in the right cohort", async () => {
    const o = await newOrg("e2eok");
    const data = { cohortId: o.cohort, learnerId: o.learner2, externalReference: "hr-req-1" };
    const id = await accept(o, "enroll-1", enroll(data));

    // Stored: the validated data only, complete; the type has its own column.
    expect(await event(id)).toMatchObject({
      organization_id: o.id,
      integration_id: o.integration,
      delivery_id: "enroll-1",
      event_type: "enrollment.requested",
      payload: data,
      status: "pending",
      attempts: 0,
    });
    expect((await event(id)).payload).toEqual(data); // nothing lost, nothing added
    expect(await enrollments(o)).toEqual([]); // intake itself changes no business data

    expect(await processEvent(id)).toMatchObject({ claimed: 1, succeeded: 1, failed: 0 });

    const [enrollment, ...more] = await enrollments(o);
    expect(more).toEqual([]);
    expect(enrollment).toMatchObject({
      cohort_id: o.cohort,
      user_id: o.learner2,
      status: "active",
      enrolled_by_user_id: o.owner, // the integration's acting member
    });
    expect(await event(id)).toMatchObject({
      status: "succeeded",
      attempts: 1,
      last_error_code: null,
      result_ref: { enrollmentId: enrollment.id, outcome: "created" },
    });
    expect(await enrollmentAudits(o)).toEqual([
      {
        actor_user_id: o.owner,
        target_type: "enrollment",
        target_id: enrollment.id,
        details: {
          cohortId: o.cohort,
          userId: o.learner2,
          integrationId: o.integration,
          source: "webhook",
          eventId: id,
        },
      },
    ]);
  });

  it("duplicates never enroll twice: same delivery (edge and PostgreSQL) and a new delivery", async () => {
    const o = await newOrg("e2edup");
    const body = enroll({ cohortId: o.cohort, learnerId: o.learner2 });
    const id = await accept(o, "dup-1", body);
    const duplicate = { status: 200, body: { data: { eventId: id, status: "duplicate" } } };

    expect(await send(o, "dup-1", body)).toEqual(duplicate); // answered by the edge store
    expect(await send(o, "dup-1", body, newService())).toEqual(duplicate); // by PostgreSQL
    expect(await eventCount(o)).toBe(1);
    expect(await processEvent(id)).toMatchObject({ succeeded: 1 });

    // Delivered again after processing: still the same, finished event.
    expect(await send(o, "dup-1", body, newService())).toEqual(duplicate);
    expect(await event(id)).toMatchObject({ status: "succeeded", attempts: 1 });

    // The same request under a NEW delivery id is a new event, but not a second enrollment.
    const second = await accept(o, "dup-2", body);
    expect(second).not.toBe(id);
    expect(await processEvent(second)).toMatchObject({ succeeded: 1 });
    const rows = await enrollments(o);
    expect(rows).toHaveLength(1);
    expect((await event(second)).result_ref).toEqual({
      enrollmentId: rows[0].id,
      outcome: "already_enrolled",
    });
    expect(await enrollmentAudits(o)).toHaveLength(1);
  });

  it("upper-case and lower-case ids mean the same cohort and learner", async () => {
    const o = await newOrg("e2ecase");
    const upper = await accept(
      o,
      "upper-1",
      enroll({
        cohortId: o.cohort.toUpperCase(),
        learnerId: o.learner2.toUpperCase(),
        externalReference: "HR-Req-7",
      }),
    );
    // Ids are stored in PostgreSQL's own (lower-case) form; other text is left as it was sent.
    expect((await event(upper)).payload).toEqual({
      cohortId: o.cohort,
      learnerId: o.learner2,
      externalReference: "HR-Req-7",
    });
    expect(await processEvent(upper)).toMatchObject({ succeeded: 1 });
    expect((await event(upper)).result_ref).toMatchObject({ outcome: "created" });

    const lower = await accept(o, "lower-1", enroll({ cohortId: o.cohort, learnerId: o.learner2 }));
    expect(await processEvent(lower)).toMatchObject({ succeeded: 1 });
    expect((await event(lower)).result_ref).toMatchObject({ outcome: "already_enrolled" });
    expect(await enrollments(o)).toHaveLength(1);
  });

  it("malformed ids and unknown fields are refused at intake (422); nothing is stored", async () => {
    const o = await newOrg("e2ebad");
    const good = { cohortId: o.cohort, learnerId: o.learner2 };
    const bad: [string, unknown, string[]][] = [
      ["not an id", enroll({ ...good, cohortId: "cohort-1" }), ["data.cohortId"]],
      [
        "no hyphens",
        enroll({ ...good, learnerId: o.learner2.replace(/-/g, "") }),
        ["data.learnerId"],
      ],
      ["spaces", enroll({ ...good, cohortId: ` ${o.cohort}` }), ["data.cohortId"]],
      [
        "not hexadecimal",
        enroll({ ...good, cohortId: `Z${o.cohort.slice(1)}` }),
        ["data.cohortId"],
      ],
      ["number", enroll({ ...good, learnerId: 42 }), ["data.learnerId"]],
      ["missing learner", enroll({ cohortId: o.cohort }), ["data.learnerId"]],
      ["organization in the data", enroll({ ...good, organizationId: o.id }), ["data"]],
      ["ids outside data", { type: "enrollment.requested", ...good }, ["data", "(root)"]],
    ];
    for (const [n, [label, body, fields]] of bad.entries()) {
      const answer = await send(o, `bad-${n}`, body);
      expect(answer.status, label).toBe(422);
      expect(answer.body, label).toMatchObject({ error: { code: "invalid_payload", fields } });
    }
    expect(await eventCount(o)).toBe(0);
    expect(await enrollments(o)).toEqual([]);
  });

  it("well-formed ids that do not exist, or are not a learner, fail permanently without a change", async () => {
    const o = await newOrg("e2eunknown");
    const cases: [string, Record<string, unknown>, string][] = [
      ["unknown cohort", { cohortId: randomUUID(), learnerId: o.learner2 }, "cohort_not_found"],
      ["unknown learner", { cohortId: o.cohort, learnerId: randomUUID() }, "learner_not_found"],
      ["not a learner", { cohortId: o.cohort, learnerId: o.coordinator }, "learner_not_found"],
      ["closed cohort", { cohortId: o.closedCohort, learnerId: o.learner2 }, "business_rule"],
    ];
    for (const [n, [label, data, code]] of cases.entries()) {
      const id = await accept(o, `unknown-${n}`, enroll(data));
      expect(await processEvent(id), label).toMatchObject({ claimed: 1, failed: 1, succeeded: 0 });
      expect(await event(id), label).toMatchObject({
        status: "failed",
        attempts: 1,
        last_error_code: code,
        result_ref: null,
      });
    }
    expect(await enrollments(o)).toEqual([]);
    expect(await enrollmentAudits(o)).toEqual([]);
  });

  it("cross-tenant: nobody can be enrolled through another organization's integration", async () => {
    const a = await newOrg("e2ea");
    const b = await newOrg("e2eb");
    const cases: [string, Record<string, unknown>, string][] = [
      [
        "B's cohort, A's learner",
        { cohortId: b.cohort, learnerId: a.learner2 },
        "cohort_not_found",
      ],
      ["B's cohort and learner", { cohortId: b.cohort, learnerId: b.learner2 }, "cohort_not_found"],
      [
        "A's cohort, B's learner",
        { cohortId: a.cohort, learnerId: b.learner2 },
        "learner_not_found",
      ],
      [
        "B's cohort in capitals",
        { cohortId: b.cohort.toUpperCase(), learnerId: b.learner2.toUpperCase() },
        "cohort_not_found",
      ],
    ];
    for (const [n, [label, data, code]] of cases.entries()) {
      const id = await accept(a, `cross-${n}`, enroll(data));
      expect((await event(id)).organization_id, label).toBe(a.id);
      expect(await processEvent(id), label).toMatchObject({ claimed: 1, failed: 1, succeeded: 0 });
      expect(await event(id), label).toMatchObject({ status: "failed", last_error_code: code });
    }

    // A's secret does not open B's webhook address.
    const raw = Buffer.from(JSON.stringify(enroll({ cohortId: b.cohort, learnerId: b.learner2 })));
    const forged = await service.ingest({
      publicId: b.publicId,
      headers: new Headers(signWebhook(secrets.get(a.id)!, "forged-1", raw)),
      rawBody: raw,
    });
    expect(forged.status).toBe(401);

    expect(await eventCount(b)).toBe(0);
    for (const o of [a, b]) {
      expect(await enrollments(o)).toEqual([]);
      expect(await enrollmentAudits(o)).toEqual([]);
    }
  });

  it("ping still works from webhook to succeeded, and changes nothing", async () => {
    const o = await newOrg("e2eping");
    const id = await accept(o, "ping-1", { type: "ping", data: {} });
    expect(await event(id)).toMatchObject({ event_type: "ping", status: "pending" });
    expect((await event(id)).payload).toEqual({});
    expect(await processEvent(id)).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(await event(id)).toMatchObject({ status: "succeeded", result_ref: { result: "pong" } });
    expect(await enrollments(o)).toEqual([]);
  });
});
