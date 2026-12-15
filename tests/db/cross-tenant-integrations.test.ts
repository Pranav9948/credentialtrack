import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { INTEGRATION_ROLES, inTransaction, type Org, type Session } from "./integration-fixture";
import { acquireProcessorQueueLock, hasTestDatabase } from "./test-db";

/**
 * Test 22e: a real two-organization database test. Organizations A and B each have a full
 * fixture (members, programs, cohorts, enrollment, certificate, integration, client, secret,
 * events). Every API, processor and ingest path running for A must see only A's rows, and any
 * attempt to name one of B's ids from A's context must behave exactly like "not found".
 */
const A_ROLE = INTEGRATION_ROLES.api;
const P_ROLE = INTEGRATION_ROLES.processor;
const I_ROLE = INTEGRATION_ROLES.ingest;

async function twoOrgs(fn: (s: Session, a: Org, b: Org) => Promise<void>) {
  await inTransaction(async (s) => {
    const a = await s.createOrg("a");
    const b = await s.createOrg("b");
    await fn(s, a, b);
  });
}

const ids = (rows: Record<string, unknown>[], key: string) => rows.map((r) => r[key]).sort();

describe.skipIf(!hasTestDatabase)("22e cross-tenant isolation of integration functions", () => {
  // This file claims events (processor_claim_events): see acquireProcessorQueueLock.
  let releaseQueueLock: () => Promise<void>;
  beforeAll(async () => {
    releaseQueueLock = await acquireProcessorQueueLock();
  }, 120_000);
  afterAll(async () => {
    await releaseQueueLock?.();
  });

  it("list functions return only the calling integration's organization", async () => {
    await twoOrgs(async (s, a, b) => {
      for (const [org, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const ctx = s.apiCtx(org);
        const members = await s.as(
          A_ROLE,
          "SELECT * FROM app.api_list_members(NULL, NULL, 100)",
          [],
          ctx,
        );
        expect(ids(members.rows, "user_id")).toEqual(
          [org.owner, org.admin, org.coordinator, org.learner1, org.learner2].sort(),
        );
        // Only ids, role and status: no names or emails leave the database.
        expect(Object.keys(members.rows[0]).sort()).toEqual(["role", "status", "user_id"]);

        const enrollments = await s.as(
          A_ROLE,
          "SELECT * FROM app.api_list_enrollments(NULL, NULL, 100)",
          [],
          ctx,
        );
        expect(ids(enrollments.rows, "enrollment_id")).toEqual([org.enrollment]);

        const certificates = await s.as(
          A_ROLE,
          "SELECT * FROM app.api_list_certificates(NULL, NULL, NULL, 100)",
          [],
          ctx,
        );
        expect(ids(certificates.rows, "certificate_id")).toEqual([org.certificate]);

        const events = await s.as(
          A_ROLE,
          "SELECT * FROM app.api_list_events(NULL, NULL, NULL, 100)",
          [],
          ctx,
        );
        expect(ids(events.rows, "event_id")).toEqual([org.eventPing, org.eventEnroll].sort());

        const me = await s.as(A_ROLE, "SELECT * FROM app.api_me()", [], ctx);
        expect(me.rows[0].organization_name).toBe(`Integration test ${org === a ? "a" : "b"}`);
        expect(other.id).not.toBe(org.id);
      }
    });
  });

  it("naming the other organization's ids behaves like not found", async () => {
    await twoOrgs(async (s, a, b) => {
      const ctx = s.apiCtx(a);
      const one = (sql: string, params: unknown[]) =>
        s.as(A_ROLE, sql, params, ctx).then((r) => r.rows);

      expect(await one("SELECT * FROM app.api_get_event($1)", [b.eventPing])).toEqual([]);
      expect(await one("SELECT * FROM app.api_get_certificate($1)", [b.certificate])).toEqual([]);
      expect(
        await one("SELECT * FROM app.api_list_enrollments($1, NULL, 100)", [b.cohort]),
      ).toEqual([]);
      expect(
        await s.refused(
          A_ROLE,
          "SELECT * FROM app.api_list_events(NULL, NULL, $1, 10)",
          [b.eventPing],
          ctx,
        ),
      ).toEqual({ code: "22023", message: "invalid_cursor" });
      expect(
        await s.refused(A_ROLE, "SELECT app.api_replay_event($1)", [b.eventPing], ctx),
      ).toEqual({
        code: "P0002",
        message: "event_not_found",
      });
      // Enrolling B's learner into A's cohort, or A's learner into B's cohort.
      expect(
        await s.refused(
          A_ROLE,
          "SELECT * FROM app.api_enroll_learner($1, $2)",
          [a.cohort, b.learner2],
          ctx,
        ),
      ).toEqual({ code: "P0002", message: "learner_not_found" });
      expect(
        await s.refused(
          A_ROLE,
          "SELECT * FROM app.api_enroll_learner($1, $2)",
          [b.cohort, a.learner2],
          ctx,
        ),
      ).toEqual({ code: "P0002", message: "cohort_not_found" });

      const bRows = await s.q(
        "SELECT count(*)::int AS n FROM enrollments WHERE organization_id = $1",
        [b.id],
      );
      expect(bRows.rows[0].n).toBe(1);
    });
  });

  it("A's context cannot be combined with B's integration, client or acting member", async () => {
    await twoOrgs(async (s, a, b) => {
      const me = "SELECT * FROM app.api_me()";
      const cases = [
        { ...s.apiCtx(a), integrationId: b.integration },
        { ...s.apiCtx(a), clientId: b.clientId },
        { ...s.apiCtx(a), orgId: b.id },
        { ...s.apiCtx(a), userId: b.owner },
        { ...s.apiCtx(b), orgId: a.id, userId: a.owner },
      ];
      for (const ctx of cases) {
        expect((await s.refused(A_ROLE, me, [], ctx)).code).toBe("42501");
      }
    });
  });

  it("idempotency keys are separate per integration", async () => {
    await twoOrgs(async (s, a, b) => {
      const begin =
        "SELECT * FROM app.api_idempotency_begin('same-key', 'POST /v1/enrollments', $1)";
      expect((await s.as(A_ROLE, begin, ["a".repeat(64)], s.apiCtx(a))).rows[0].state).toBe(
        "started",
      );
      expect((await s.as(A_ROLE, begin, ["b".repeat(64)], s.apiCtx(b))).rows[0].state).toBe(
        "started",
      );
      const rows = await s.q(
        "SELECT organization_id FROM api_idempotency_keys WHERE key = 'same-key' ORDER BY 1",
      );
      expect(rows.rows.map((r) => r.organization_id)).toEqual([a.id, b.id].sort());
    });
  });

  it("ingest records under the integration's own organization; B's secret cannot sign for A", async () => {
    await twoOrgs(async (s, a, b) => {
      const record = "SELECT * FROM app.ingest_record_event($1, $2, $3, 'ping', '{}'::jsonb, $4)";
      const r = await s.as(I_ROLE, record, [a.integration, a.secret, "cross-1", "f".repeat(64)]);
      const row = await s.q("SELECT organization_id FROM inbound_events WHERE id = $1", [
        r.rows[0].event_id,
      ]);
      expect(row.rows[0].organization_id).toBe(a.id);
      expect(
        (await s.refused(I_ROLE, record, [a.integration, b.secret, "cross-2", "f".repeat(64)]))
          .message,
      ).toBe("secret_invalid");
      expect(
        (
          await s.as(I_ROLE, "SELECT * FROM app.ingest_active_signing_secrets($1)", [b.integration])
        ).rows.map((x) => x.organization_id),
      ).toEqual([b.id]);
    });
  });

  it("a webhook event of A that names B's cohort or learner cannot enroll anyone", async () => {
    await twoOrgs(async (s, a, b) => {
      await s.q("UPDATE inbound_events SET payload = $2::jsonb WHERE id = $1", [
        a.eventEnroll,
        JSON.stringify({ cohortId: b.cohort, learnerId: b.learner2 }),
      ]);
      const claimed = (await s.as(P_ROLE, "SELECT * FROM app.processor_claim_events(100)")).rows;
      const mine = claimed.find((c) => c.event_id === a.eventEnroll);
      expect(mine).toBeTruthy();
      // The claim result never carries the payload (it stays in PostgreSQL).
      expect(Object.keys(mine).sort()).toEqual(["claim_token", "event_id", "event_type"]);
      expect(
        await s.refused(P_ROLE, "SELECT app.processor_process_event($1, $2)", [
          mine.event_id,
          mine.claim_token,
        ]),
      ).toEqual({ code: "P0002", message: "cohort_not_found" });
      const bEnrollments = await s.q(
        "SELECT count(*)::int AS n FROM enrollments WHERE organization_id = $1 AND user_id = $2",
        [b.id, b.learner2],
      );
      expect(bEnrollments.rows[0].n).toBe(0);
      // A random claim token cannot touch B's claimed event either.
      const theirs = claimed.find((c) => c.event_id === b.eventEnroll);
      expect(
        (
          await s.refused(P_ROLE, "SELECT app.processor_process_event($1, $2)", [
            theirs.event_id,
            randomUUID(),
          ])
        ).message,
      ).toBe("claim_invalid");
    });
  });
});
