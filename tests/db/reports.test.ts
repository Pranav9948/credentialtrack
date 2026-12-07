import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, hasTestDatabase } from "./test-db";

/**
 * Stage 12.2: report data functions (drizzle/0035_report_functions.sql) against the real
 * database as the application role.
 *
 * Organization R holds a small FIXED data set (fixed dates, statuses and minutes; certificate
 * expiry relative to the database clock), so every report number has an exact expected value
 * worked out by hand below. Organization B is the "other tenant". Organization L holds 230
 * learners with IDENTICAL names and 230 hour entries with identical dates, for paging (ties
 * must be broken by the id: no duplicates, no gaps). Fixture rows are written by the test
 * administrator with triggers off (the workflows themselves are covered by earlier stages),
 * except the assessment and its passing attempt, which go through the real services.
 *
 * Expected values for R (worked out from the fixture):
 *   e1 Ava/K1/active     hours: approved 400 classroom + 200 practical, submitted 60 online,
 *                        rejected 30 other, withdrawn 15 other, revoked 90 classroom; passed A1
 *                        -> min 600 met, practical 200>=120 met, A1 met: ELIGIBLE 3/3
 *                        certificate c1 valid, expires in 20 days (expiring_30)
 *   e2 Ben_/K1/completed approved 100 classroom (reviewer no longer a member) -> 0/3
 *   e3 Cara/K1/withdrawn approved 50 practical -> withdrawn, 0/3
 *   e4 Ava/K3(Beta)/completed approved 120 other; no requirements -> no_requirements 0/0
 *                        certificates c2 revoked (older), c3 valid-but-expired (latest)
 *   e5 Dan (no membership row any more)/K2/active -> 0/3, name/email hidden
 */
describe.skipIf(!hasTestDatabase)("report data functions (real database)", () => {
  type Assessment = import("@/server/training/assessments").Assessment;
  let asm: typeof import("@/server/training/assessments");
  let att: typeof import("@/server/training/assessment-attempts");
  let ledger: typeof import("@/server/training/ledger");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;
  let appPool: pg.Pool;

  const run = randomUUID().slice(0, 6);
  type Role = "owner" | "admin" | "coordinator" | "assessor" | "learner";
  interface Org {
    id: string;
    slug: string;
  }
  const R: Org = { id: randomUUID(), slug: `t122-${run}-r` };
  const B: Org = { id: randomUUID(), slug: `t122-${run}-b` };
  const L: Org = { id: randomUUID(), slug: `t122-${run}-l` };
  const people: Record<string, { id: string; org: Org; role: Role | null }> = {};
  const q = (text: string, params: unknown[] = []) => admin.query(text, params);
  const actor = (who: string) => ({
    user: { id: people[who].id },
    org: { id: people[who].org.id },
    role: people[who].role as Role,
  });
  const access = (who: string) =>
    ({
      ...actor(who),
      org: { ...people[who].org, name: "x", status: "active" },
    }) as unknown as import("@/server/authz/org-access").OrgAccess;

  // Fixed ids.
  const [P1, P2, P3, PB, PL] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const [K1, K2, K3, KB, KL] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  const [e1, e2, e3, e4, e5, eB] = [1, 2, 3, 4, 5, 6].map(() => randomUUID());
  const H: Record<string, string> = {};
  const C: Record<string, { id: string; number: string }> = {};
  let A1: Assessment;

  /** A user; with a membership (3 years old) unless role is null. */
  async function addPerson(who: string, role: Role | null, org: Org, name = `T122 ${who}`) {
    const id = randomUUID();
    await q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
      id,
      `t122-${run}-${who}`,
      `t122-${run}-${who}@example.com`,
      name,
    ]);
    if (role) {
      await q("BEGIN");
      await q("SET LOCAL session_replication_role = replica");
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,$3, now() - interval '3 years')",
        [org.id, id, role],
      );
      await q("COMMIT");
    }
    people[who] = { id, org, role };
  }

  /** Runs statements with triggers off (fixture only). */
  async function replica(fn: () => Promise<void>) {
    await q("BEGIN");
    try {
      await q("SET LOCAL session_replication_role = replica");
      await fn();
      await q("COMMIT");
    } catch (error) {
      await q("ROLLBACK");
      throw error;
    }
  }

  interface Hour {
    enrollment: string;
    learner: string;
    minutes: number;
    category: string;
    status: string;
    activity: string;
    created: string;
    reviewed?: string;
    reviewer?: string;
    withdrawn?: string;
    revoked?: string;
  }
  async function hour(key: string, h: Hour) {
    const id = randomUUID();
    await q(
      `INSERT INTO hour_entries (id, organization_id, enrollment_id, learner_user_id, activity_date,
                                 minutes, description, status, category, reviewed_at,
                                 reviewed_by_user_id, review_note, withdrawn_at, revoked_at,
                                 revoked_by_user_id, revocation_reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,'Private activity description',$7::hour_entry_status,
               $8::hour_category,$9::timestamptz,$10,
               CASE WHEN $7 = 'rejected' THEN 'Private review note' END,
               $11::timestamptz,$12::timestamptz,
               CASE WHEN $12::timestamptz IS NOT NULL THEN $10::uuid END,
               CASE WHEN $12::timestamptz IS NOT NULL THEN 'Private revocation reason' END,
               $13::timestamptz)`,
      [
        id,
        people[h.learner].org.id,
        h.enrollment,
        people[h.learner].id,
        h.activity,
        h.minutes,
        h.status,
        h.category,
        h.reviewed ?? null,
        h.reviewed ? people[h.reviewer ?? "coord"].id : null,
        h.withdrawn ?? null,
        h.revoked ?? null,
        h.created,
      ],
    );
    H[key] = id;
  }

  async function certificate(
    key: string,
    org: Org,
    o: { enrollment: string; learner: string; program: string; issued: string },
    expires: string | null,
    revoked = false,
  ) {
    const id = randomUUID();
    await q(
      `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                 certificate_number, verification_code, title, issued_at,
                                 expires_at, status, requirements_snapshot, revoked_at,
                                 revocation_reason)
       VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
               'Certificate of Clinical Competence', $6::timestamptz,
               CASE WHEN $7::text IS NULL THEN NULL ELSE now() + $7::interval END,
               $8::text::certificate_status, '{"version":1,"requirements":[]}'::jsonb,
               CASE WHEN $8::text = 'revoked' THEN now() END,
               CASE WHEN $8::text = 'revoked' THEN 'Private certificate revocation reason' END)`,
      [
        id,
        org.id,
        o.enrollment,
        people[o.learner].id,
        o.program,
        o.issued,
        expires,
        revoked ? "revoked" : "valid",
      ],
    );
    const number = (await q("SELECT certificate_number FROM certificates WHERE id = $1", [id]))
      .rows[0].certificate_number as string;
    C[key] = { id, number };
  }

  /** One application-role transaction (rolled back). `session` = [userId, orgId] or a person. */
  async function asApp<T>(
    who: string | [string, string] | null,
    fn: (db: pg.PoolClient) => Promise<T>,
    timeZone?: string,
  ) {
    const db = await appPool.connect();
    try {
      await db.query("BEGIN");
      if (timeZone) await db.query(`SET LOCAL TimeZone = '${timeZone}'`);
      if (who) {
        const [u, o] = typeof who === "string" ? [people[who].id, people[who].org.id] : who;
        await db.query(
          "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true)",
          [u, o],
        );
      }
      return await fn(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
      db.release();
    }
  }
  type Row = Record<string, unknown>;
  const call = (
    who: string | [string, string] | null,
    sql: string,
    params: unknown[],
    timeZone?: string,
  ) => asApp(who, (db) => db.query(sql, params).then((r) => r.rows as Row[]), timeZone);
  const outcome = (who: string | [string, string] | null, sql: string, params: unknown[]) =>
    call(who, sql, params).then(
      (rows) => ({ rows: rows.length }),
      (e: { code?: string }) => ({ code: e.code }),
    );

  // ------------------------------------------------------------------ report callers
  const completionSql = "SELECT * FROM app.report_completion($1, $2, $3)";
  const completion = (
    who: string,
    f: { org?: string | null; program?: string; cohort?: string } = {},
  ) =>
    call(who, completionSql, [
      "org" in f ? f.org : people[who].org.id,
      f.program ?? null,
      f.cohort ?? null,
    ]);

  interface Page {
    org?: string | null;
    sort?: string;
    limit?: number;
    offset?: number;
  }
  const cohortsSql = "SELECT * FROM app.report_cohorts($1, $2, $3, $4, $5, $6, $7)";
  const cohortsArgs = (
    who: string,
    f: Page & { program?: string; cohort?: string; status?: string } = {},
  ) => [
    "org" in f ? f.org : people[who].org.id,
    f.program ?? null,
    f.cohort ?? null,
    f.status ?? "all",
    f.sort ?? "start_desc",
    f.limit ?? 100,
    f.offset ?? 0,
  ];
  const cohorts = (who: string, f: Parameters<typeof cohortsArgs>[1] = {}) =>
    call(who, cohortsSql, cohortsArgs(who, f));

  const learnersSql =
    "SELECT * FROM app.report_learners($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)";
  type LearnerFilters = Page & {
    program?: string;
    cohort?: string;
    learner?: string;
    enrollment?: string;
    assessment?: string;
    eligibility?: string;
    certificate?: string;
  };
  const learnersArgs = (who: string, f: LearnerFilters = {}) => [
    "org" in f ? f.org : people[who].org.id,
    f.program ?? null,
    f.cohort ?? null,
    f.learner ?? null,
    f.enrollment ?? "all",
    f.assessment ?? "all",
    f.eligibility ?? "all",
    f.certificate ?? "all",
    f.sort ?? "learner_asc",
    f.limit ?? 100,
    f.offset ?? 0,
  ];
  const learners = (who: string, f: LearnerFilters = {}, timeZone?: string) =>
    call(who, learnersSql, learnersArgs(who, f), timeZone);

  const summarySql = "SELECT * FROM app.report_hours_summary($1, $2, $3, $4, $5, $6, $7, $8)";
  type SummaryFilters = Page & {
    program?: string;
    cohort?: string;
    learner?: string;
    category?: string;
  };
  const summaryArgs = (who: string, f: SummaryFilters = {}) => [
    "org" in f ? f.org : people[who].org.id,
    f.program ?? null,
    f.cohort ?? null,
    f.learner ?? null,
    f.category ?? "all",
    f.sort ?? "learner_asc",
    f.limit ?? 100,
    f.offset ?? 0,
  ];
  const summary = (who: string, f: SummaryFilters = {}) =>
    call(who, summarySql, summaryArgs(who, f));

  const entriesSql = `SELECT * FROM app.report_hours_entries($1, $2, $3, $4, $5, $6, $7::date, $8::date,
                                                             $9::date, $10::date, $11, $12, $13)`;
  type EntryFilters = Page & {
    program?: string;
    cohort?: string;
    learner?: string;
    category?: string;
    status?: string;
    submittedFrom?: string;
    submittedTo?: string;
    approvedFrom?: string;
    approvedTo?: string;
  };
  const entriesArgs = (who: string, f: EntryFilters = {}) => [
    "org" in f ? f.org : people[who].org.id,
    f.program ?? null,
    f.cohort ?? null,
    f.learner ?? null,
    f.category ?? "all",
    f.status ?? "all",
    f.submittedFrom ?? null,
    f.submittedTo ?? null,
    f.approvedFrom ?? null,
    f.approvedTo ?? null,
    f.sort ?? "activity_desc",
    f.limit ?? 100,
    f.offset ?? 0,
  ];
  const entries = (who: string, f: EntryFilters = {}, timeZone?: string) =>
    call(who, entriesSql, entriesArgs(who, f), timeZone);

  const certArgsSql = `($1, $2, $3, $4, $5, $6::date, $7::date, $8::date, $9::date, $10, $11, $12)`;
  const certsSql = `SELECT * FROM app.report_certificates${certArgsSql}`;
  type CertFilters = Page & {
    status?: string;
    program?: string;
    learner?: string;
    number?: string;
    issuedFrom?: string;
    issuedTo?: string;
    expiresFrom?: string;
    expiresTo?: string;
  };
  const certsArgs = (who: string, f: CertFilters = {}) => [
    "org" in f ? f.org : people[who].org.id,
    f.status ?? "all",
    f.program ?? null,
    f.learner ?? null,
    f.number ?? null,
    f.issuedFrom ?? null,
    f.issuedTo ?? null,
    f.expiresFrom ?? null,
    f.expiresTo ?? null,
    f.sort ?? "issued_desc",
    f.limit ?? 100,
    f.offset ?? 0,
  ];
  const certs = (who: string, f: CertFilters = {}) => call(who, certsSql, certsArgs(who, f));

  const myReportSql = "SELECT * FROM app.my_report($1)";
  const myReport = (who: string, org?: string) =>
    call(who, myReportSql, [org ?? people[who].org.id]);

  const col = (rows: Row[], name: string) => rows.map((r) => r[name]);
  const byId = (rows: Row[], key: string, id: string) => rows.find((r) => r[key] === id)!;

  // Every staff report as one list (for the authorization matrix). `args(who, orgId)`.
  const STAFF: [string, string, (who: string, org: string) => unknown[]][] = [
    ["report_completion", completionSql, (_w, org) => [org, null, null]],
    ["report_cohorts", cohortsSql, (w, org) => cohortsArgs(w, { org })],
    ["report_learners", learnersSql, (w, org) => learnersArgs(w, { org })],
    ["report_hours_summary", summarySql, (w, org) => summaryArgs(w, { org })],
    ["report_hours_entries", entriesSql, (w, org) => entriesArgs(w, { org })],
    ["report_certificates", certsSql, (w, org) => certsArgs(w, { org })],
  ];

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    asm = await import("@/server/training/assessments");
    att = await import("@/server/training/assessment-attempts");
    ledger = await import("@/server/training/ledger");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
    // DATE columns as the YYYY-MM-DD text the reports define (pg would make local-time Dates).
    const types = {
      getTypeParser: ((oid: number, format?: "text" | "binary") =>
        oid === 1082 ? (v: string) => v : pg.types.getTypeParser(oid, format as "text")) as never,
    };
    appPool = new pg.Pool({ connectionString: TEST_DB.app, max: 4, types });

    // Organizations (each needs its creator) and their owners.
    for (const [org, who] of [
      [R, "owner"],
      [B, "ownerB"],
      [L, "ownerL"],
    ] as const) {
      await addPerson(who, null, org);
      await q(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [org.id, org.slug, `T122 ${org.slug}`, people[who].id],
      );
      await q(
        "INSERT INTO memberships (organization_id, user_id, role, created_at) VALUES ($1,$2,'owner', now() - interval '3 years')",
        [org.id, people[who].id],
      );
      people[who].role = "owner";
    }
    await addPerson("admin", "admin", R);
    await addPerson("coord", "coordinator", R);
    await addPerson("assessor", "assessor", R);
    await addPerson("l1", "learner", R, "Ava Learner");
    await addPerson("l2", "learner", R, "Ben_Learner");
    await addPerson("l3", "learner", R, "Cara Learner");
    await addPerson("l4", null, R, "Dan Former"); // enrolled, membership row since removed
    await addPerson("formerStaff", null, R, "Former Reviewer"); // reviewed e2's hours
    await addPerson("outsider", null, R); // never a member of anything
    await addPerson("lB", "learner", B, "Zed Other");

    await q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$6,'Alpha Program','active'), ($2,$6,'Beta Program','active'),
         ($3,$6,'Gamma Program','archived'), ($4,$7,'B Program','active'),
         ($5,$8,'L Program','active')`,
      [P1, P2, P3, PB, PL, R.id, B.id, L.id],
    );
    await replica(async () => {
      await q(
        `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status) VALUES
           ($1,$6,$7,'K1 Spring','2026-01-10','2026-12-31','active'),
           ($2,$6,$7,'K2 Summer','2026-06-01','2027-01-31','planned'),
           ($3,$6,$8,'K3 Beta','2025-06-01','2025-12-31','completed'),
           ($4,$9,$10,'KB','2026-01-01','2026-12-31','active'),
           ($5,$11,$12,'KL','2026-01-01','2026-12-31','active')`,
        [K1, K2, K3, KB, KL, R.id, P1, P2, B.id, PB, L.id, PL],
      );
      const en = (
        id: string,
        org: Org,
        cohort: string,
        who: string,
        status: string,
        created: string,
        extra = "",
      ) =>
        q(
          `INSERT INTO enrollments (id, organization_id, cohort_id, user_id, status, created_at,
                                    completed_at, withdrawn_at, withdrawal_reason, withdrawal_note)
           VALUES ($1,$2,$3,$4,$5::enrollment_status,$6::timestamptz, ${extra || "NULL, NULL, NULL, NULL"})`,
          [id, org.id, cohort, people[who].id, status, created],
        );
      await en(e1, R, K1, "l1", "active", "2026-02-01T10:00:00Z");
      await en(
        e2,
        R,
        K1,
        "l2",
        "completed",
        "2026-02-02T10:00:00Z",
        "'2026-10-01T08:00:00Z', NULL, NULL, NULL",
      );
      await en(
        e3,
        R,
        K1,
        "l3",
        "withdrawn",
        "2026-02-03T10:00:00Z",
        "NULL, '2026-04-01T08:00:00Z', 'staff', 'Private withdrawal note'",
      );
      await en(
        e4,
        R,
        K3,
        "l1",
        "completed",
        "2025-06-02T10:00:00Z",
        "'2025-12-15T08:00:00Z', NULL, NULL, NULL",
      );
      await en(e5, R, K2, "l4", "active", "2026-06-02T10:00:00Z");
      await en(eB, B, KB, "lB", "active", "2026-02-01T10:00:00Z");

      // Program 1's requirements (program 2 and 3 have none).
      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, min_minutes,
                                              hour_category, status) VALUES
           ($1,$2,'min_hours',600,NULL,'active'), ($1,$2,'category_hours',120,'practical','active')`,
        [R.id, P1],
      );

      const T = (s: string) => `2026-${s}Z`;
      await hour("h1", {
        enrollment: e1,
        learner: "l1",
        minutes: 400,
        category: "classroom",
        status: "approved",
        activity: "2026-03-01",
        created: T("03-02T09:00:00"),
        reviewed: T("03-05T12:00:00"),
      });
      await hour("h2", {
        enrollment: e1,
        learner: "l1",
        minutes: 200,
        category: "practical",
        status: "approved",
        activity: "2026-03-10",
        created: T("05-31T23:59:59.999"),
        reviewed: T("06-01T00:00:00"),
      });
      await hour("h3", {
        enrollment: e1,
        learner: "l1",
        minutes: 60,
        category: "online",
        status: "submitted",
        activity: "2026-06-01",
        created: T("06-01T00:00:00"),
      });
      await hour("h4", {
        enrollment: e1,
        learner: "l1",
        minutes: 30,
        category: "other",
        status: "rejected",
        activity: "2026-03-20",
        created: T("04-01T09:00:00"),
        reviewed: T("04-02T09:00:00"),
      });
      await hour("h5", {
        enrollment: e1,
        learner: "l1",
        minutes: 15,
        category: "other",
        status: "withdrawn",
        activity: "2026-03-21",
        created: T("04-03T09:00:00"),
        withdrawn: T("04-04T09:00:00"),
      });
      await hour("h6", {
        enrollment: e1,
        learner: "l1",
        minutes: 90,
        category: "classroom",
        status: "revoked",
        activity: "2026-03-22",
        created: T("04-05T09:00:00"),
        reviewed: T("04-06T09:00:00"),
        revoked: T("04-07T09:00:00"),
      });
      await hour("h7", {
        enrollment: e2,
        learner: "l2",
        minutes: 100,
        category: "classroom",
        status: "approved",
        activity: "2026-03-02",
        created: T("03-03T09:00:00"),
        reviewed: T("05-31T23:59:59.999"),
        reviewer: "formerStaff",
      });
      await hour("h8", {
        enrollment: e3,
        learner: "l3",
        minutes: 50,
        category: "practical",
        status: "approved",
        activity: "2026-02-09",
        created: T("02-10T09:00:00"),
        reviewed: T("02-11T09:00:00"),
      });
      await hour("h9", {
        enrollment: e4,
        learner: "l1",
        minutes: 120,
        category: "other",
        status: "approved",
        activity: "2025-06-30",
        created: "2025-07-01T09:00:00Z",
        reviewed: "2025-07-02T09:00:00Z",
      });
      await hour("hB", {
        enrollment: eB,
        learner: "lB",
        minutes: 700,
        category: "classroom",
        status: "approved",
        activity: "2026-03-01",
        created: T("03-02T09:00:00"),
        reviewed: T("03-03T09:00:00"),
        reviewer: "ownerB",
      });

      await certificate(
        "c1",
        R,
        { enrollment: e1, learner: "l1", program: P1, issued: "2026-11-01T10:00:00Z" },
        "20 days",
      );
      await certificate(
        "c2",
        R,
        { enrollment: e4, learner: "l1", program: P2, issued: "2025-12-20T10:00:00Z" },
        null,
        true,
      );
      await certificate(
        "c3",
        R,
        { enrollment: e4, learner: "l1", program: P2, issued: "2025-12-21T10:00:00Z" },
        "-5 days",
      );
      await certificate(
        "cB",
        B,
        { enrollment: eB, learner: "lB", program: PB, issued: "2026-11-01T10:00:00Z" },
        "400 days",
      );

      // Organization L: 230 learners with the SAME name, one enrollment each (identical
      // created_at) and one submitted hour entry each (identical dates).
      await q(
        `WITH u AS (
           INSERT INTO users (id, cognito_sub, email, name)
           SELECT gen_random_uuid(), 't122-${run}-bulk-' || g, 't122-${run}-bulk-' || g || '@example.com',
                  'Same Name'
             FROM generate_series(1, 230) g
           RETURNING id),
         m AS (
           INSERT INTO memberships (organization_id, user_id, role, created_at)
           SELECT $1, u.id, 'learner', now() - interval '3 years' FROM u RETURNING user_id),
         e AS (
           INSERT INTO enrollments (organization_id, cohort_id, user_id, created_at)
           SELECT $1, $2, m.user_id, '2026-02-01T10:00:00Z' FROM m RETURNING id, user_id)
         INSERT INTO hour_entries (organization_id, enrollment_id, learner_user_id, activity_date,
                                   minutes, description, status, category, created_at)
         SELECT $1, e.id, e.user_id, '2026-03-01', 30, 'x', 'submitted', 'other',
                '2026-03-02T09:00:00Z'
           FROM e`,
        [L.id, KL],
      );
    });

    // The assessment and the passing attempt through the real services; then its requirement.
    A1 = await asm.createAssessment(actor("coord"), P1, {
      title: "Final practical",
      passMark: 70,
      maxAttempts: 3,
      criteria: [{ name: "Only", maxPoints: 10 }],
    });
    await att.recordAttempt(actor("coord"), e1, A1.id, {
      scores: [{ criterionId: A1.criteria[0].id, points: 9 }],
    });
    await replica(async () => {
      await q(
        `INSERT INTO credential_requirements (organization_id, program_id, kind, assessment_id, status)
         VALUES ($1,$2,'pass_assessment',$3,'active')`,
        [R.id, P1, A1.id],
      );
    });
  }, 120_000);

  afterAll(async () => {
    await q("DELETE FROM organizations WHERE id = ANY($1)", [[R.id, B.id, L.id]]);
    await q("DELETE FROM users WHERE cognito_sub LIKE $1", [`t122-${run}-%`]);
    await appPool.end();
    await admin.end();
    await client.closeDb();
  });

  // ================================================================== function security
  describe("function security", () => {
    const REPORTS = [
      "report_completion",
      "report_cohorts",
      "report_learners",
      "report_hours_summary",
      "report_hours_entries",
      "report_certificates",
      "my_report",
    ];
    const HELPERS = ["report_enrollment_facts"];

    it("every function: helper-role owner, SECURITY DEFINER, STABLE, search_path pg_catalog, no PUBLIC", async () => {
      const { rows } = await q(
        `SELECT p.proname, p.prosecdef, p.provolatile, pg_get_userbyid(p.proowner) AS owner,
                p.proconfig, has_function_privilege('credentialtrack_app', p.oid, 'EXECUTE') AS app,
                coalesce((SELECT bool_or(a.grantee = 0) FROM aclexplode(p.proacl) a), false) AS public
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'app' AND p.proname = ANY($1) ORDER BY 1`,
        [[...REPORTS, ...HELPERS]],
      );
      expect(rows).toHaveLength(REPORTS.length + HELPERS.length);
      for (const r of rows) {
        expect(r.prosecdef, r.proname).toBe(true);
        expect(r.provolatile, r.proname).toBe("s");
        expect(r.owner, r.proname).toBe("credentialtrack_rls");
        // The PL/pgSQL reports are also planned per call (see the migration header); the SQL
        // functions (my_report and the helper) are not cached across calls anyway.
        const sqlLanguage = ["my_report", "report_enrollment_facts"].includes(r.proname);
        expect(r.proconfig, r.proname).toEqual(
          sqlLanguage
            ? ["search_path=pg_catalog"]
            : ["search_path=pg_catalog", "plan_cache_mode=force_custom_plan"],
        );
        expect(r.public, r.proname).toBe(false);
        expect(r.app, r.proname).toBe(REPORTS.includes(r.proname));
      }
    });

    it("the application role cannot call the unchecked helper directly", async () => {
      const sql = "SELECT * FROM app.report_enrollment_facts($1, $2::uuid[])";
      expect(await outcome("owner", sql, [R.id, [e1, e2]])).toEqual({ code: "42501" });
    });

    it("0035 grants nothing but EXECUTE on its functions; the app role still cannot change report sources", async () => {
      const { readFileSync } = await import("node:fs");
      const sql = readFileSync("drizzle/0035_report_functions.sql", "utf8");
      // Statements only (comments removed).
      const code = sql.replace(/--[^\n]*/g, "");
      const grants = code.match(/\bGRANT\b[^;]*;/g) ?? [];
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatch(/^GRANT EXECUTE ON FUNCTION[\s\S]*TO credentialtrack_app;$/);
      expect(code).not.toMatch(
        /\b(ALTER|CREATE|DROP)\s+(TABLE|POLICY|INDEX|ROLE)\b|\bALTER\s+DEFAULT\b/i,
      );
      const { rows } = await q(
        `SELECT t, p, has_table_privilege('credentialtrack_app', 'public.' || t, p) AS ok
           FROM unnest(ARRAY['certificates','hour_entries','enrollments','credential_requirements',
                             'assessment_attempts']) t,
                unnest(ARRAY['UPDATE','DELETE','TRUNCATE']) p`,
      );
      expect(rows.filter((r) => r.ok)).toEqual([]);
    });
  });

  // =============================================================== authorization matrix
  describe("authorization matrix", () => {
    it("owner, admin and coordinator may run every staff report", async () => {
      for (const who of ["owner", "admin", "coord"]) {
        for (const [name, sql, args] of STAFF) {
          const r = await outcome(who, sql, args(who, R.id));
          expect(r, `${who} ${name}`).not.toHaveProperty("code");
          expect((r as { rows: number }).rows, `${who} ${name}`).toBeGreaterThan(0);
        }
      }
    });

    it("assessors and learners are refused every staff report (42501)", async () => {
      for (const who of ["assessor", "l1"]) {
        for (const [name, sql, args] of STAFF) {
          expect(await outcome(who, sql, args(who, R.id)), `${who} ${name}`).toEqual({
            code: "42501",
          });
        }
      }
    });

    it("a user without a membership is refused; no session at all gets no rows", async () => {
      for (const [name, sql, args] of STAFF) {
        expect(await outcome("outsider", sql, args("outsider", R.id)), name).toEqual({
          code: "42501",
        });
        expect(await outcome(null, sql, args("owner", R.id)), name).toEqual({ rows: 0 });
        // A user but no organization in the session, and an organization but no user.
        expect(await outcome([people.owner.id, ""], sql, args("owner", R.id)), name).toEqual({
          rows: 0,
        });
        expect(await outcome(["", R.id], sql, args("owner", R.id)), name).toEqual({ rows: 0 });
      }
    });

    it("another organization's id, an unknown id or a NULL id returns no rows (no existence leak)", async () => {
      for (const [name, sql, args] of STAFF) {
        // R's owner asking for B (session says R), for an unknown id, and for NULL.
        for (const org of [B.id, randomUUID(), null]) {
          expect(await outcome("owner", sql, args("owner", org as string)), name).toEqual({
            rows: 0,
          });
        }
        // B's owner (session B) asking for R.
        expect(await outcome("ownerB", sql, args("ownerB", R.id)), name).toEqual({ rows: 0 });
      }
    });

    it("cross-tenant program and cohort ids behave exactly like unknown ids", async () => {
      const unknown = randomUUID();
      for (const [label, foreign] of [
        ["program", PB],
        ["cohort", KB],
      ] as const) {
        const f = (id: string) => ({ [label]: id });
        const stable = (rows: Row[]) =>
          rows.map(({ generated_at, ...r }) => (void generated_at, r));
        expect(stable(await completion("owner", f(foreign)))).toEqual(
          stable(await completion("owner", f(unknown))),
        );
        expect(await cohorts("owner", f(foreign))).toEqual([]);
        expect(await learners("owner", f(foreign))).toEqual([]);
        expect(await summary("owner", f(foreign))).toEqual([]);
        expect(await entries("owner", f(foreign))).toEqual([]);
      }
      expect(await certs("owner", { program: PB })).toEqual([]);
      // The foreign-filter summary is the all-zero row (not an error).
      const [s] = await completion("owner", { cohort: KB });
      expect(s).toMatchObject({
        row_kind: "summary",
        total_enrollments: 0,
        completion_percent: null,
      });
    });

    it("my_report: a learner sees only their own enrollments; staff and others see nothing", async () => {
      expect(col(await myReport("l1"), "enrollment_id")).toEqual([e1, e4]);
      expect(col(await myReport("l2"), "enrollment_id")).toEqual([e2]);
      for (const who of ["owner", "admin", "coord", "assessor", "outsider"]) {
        expect(await myReport(who), who).toEqual([]);
      }
      // Dan's membership row is gone: his enrollment is no longer his to see here.
      expect(await myReport("l4")).toEqual([]);
      // Wrong organization: the other tenant's learner, and l1 naming B while the session says R.
      expect(await myReport("lB", R.id)).toEqual([]);
      expect(await myReport("l1", B.id)).toEqual([]);
      expect(await call(null, myReportSql, [R.id])).toEqual([]);
      expect(await call([people.l1.id, B.id], myReportSql, [B.id])).toEqual([]);
    });
  });

  // ======================================================================= A. completion
  describe("organization completion report", () => {
    const zero = {
      total_learners: 0,
      total_enrollments: 0,
      active_enrollments: 0,
      completed_enrollments: 0,
      withdrawn_enrollments: 0,
      eligible_enrollments: 0,
      eligible_learners: 0,
      certificate_holders: 0,
      certificates_valid: 0,
      certificates_expired: 0,
      certificates_revoked: 0,
    };

    it("summary and one row per program (exact values)", async () => {
      const rows = await completion("coord");
      expect(rows.map((r) => [r.row_kind, r.program_name])).toEqual([
        ["summary", null],
        ["program", "Alpha Program"],
        ["program", "Beta Program"],
        ["program", "Gamma Program"],
      ]);
      expect(rows[0]).toMatchObject({
        organization_name: `T122 ${R.slug}`,
        program_id: null,
        total_learners: 4,
        total_enrollments: 5,
        active_enrollments: 2,
        completed_enrollments: 2,
        withdrawn_enrollments: 1,
        eligible_enrollments: 1,
        eligible_learners: 1,
        certificate_holders: 1,
        certificates_valid: 1,
        certificates_expired: 1,
        certificates_revoked: 1,
        completion_percent: 50, // floor(100 * 2 / (5 - 1))
      });
      expect(rows[0].generated_at).toBeInstanceOf(Date);
      expect(rows[1]).toMatchObject({
        program_id: P1,
        program_status: "active",
        total_learners: 4,
        total_enrollments: 4,
        active_enrollments: 2,
        completed_enrollments: 1,
        withdrawn_enrollments: 1,
        eligible_enrollments: 1,
        eligible_learners: 1,
        certificate_holders: 1,
        certificates_valid: 1,
        certificates_expired: 0,
        certificates_revoked: 0,
        completion_percent: 33, // floor(100 * 1 / 3)
      });
      expect(rows[2]).toMatchObject({
        program_id: P2,
        total_learners: 1,
        total_enrollments: 1,
        completed_enrollments: 1,
        eligible_enrollments: 0,
        certificate_holders: 0, // only an expired and a revoked certificate
        certificates_valid: 0,
        certificates_expired: 1,
        certificates_revoked: 1,
        completion_percent: 100,
      });
      expect(rows[3]).toMatchObject({
        program_id: P3,
        program_status: "archived",
        ...zero,
        completion_percent: null,
      });
    });

    it("program and cohort scope", async () => {
      const byCohort = await completion("owner", { cohort: K1 });
      expect(byCohort.map((r) => r.program_name)).toEqual([null, "Alpha Program"]);
      expect(byCohort[0]).toMatchObject({
        total_learners: 3,
        total_enrollments: 3,
        active_enrollments: 1,
        completed_enrollments: 1,
        withdrawn_enrollments: 1,
        eligible_enrollments: 1,
        certificates_valid: 1,
        completion_percent: 50,
      });
      expect(byCohort[1]).toMatchObject({ total_enrollments: 3 });
      const byProgram = await completion("owner", { program: P2 });
      expect(byProgram.map((r) => r.program_name)).toEqual([null, "Beta Program"]);
      expect(byProgram[0]).toMatchObject({ total_enrollments: 1, completion_percent: 100 });
      // A cohort of another program: nothing in scope.
      const mismatch = await completion("owner", { program: P1, cohort: K3 });
      expect(mismatch).toHaveLength(1);
      expect(mismatch[0]).toMatchObject({ row_kind: "summary", ...zero, completion_percent: null });
    });

    it("an organization with nothing yet: all zeros, completion percent NULL", async () => {
      const rows = await completion("ownerB", { program: randomUUID() });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ ...zero, completion_percent: null });
    });
  });

  // ========================================================================== B. cohorts
  describe("cohort report", () => {
    it("exact values per cohort (default sort: newest start first)", async () => {
      const rows = await cohorts("coord");
      expect(col(rows, "cohort_id")).toEqual([K2, K1, K3]);
      expect(col(rows, "total_count")).toEqual([3, 3, 3]);
      expect(byId(rows, "cohort_id", K1)).toEqual({
        cohort_id: K1,
        cohort_name: "K1 Spring",
        cohort_status: "active",
        start_date: "2026-01-10",
        end_date: "2026-12-31",
        program_id: P1,
        program_name: "Alpha Program",
        total_learners: 3,
        active_learners: 1,
        completed_learners: 1,
        withdrawn_learners: 1,
        requirements_total: 3,
        avg_requirements_met: "1.5", // (3 + 0) / 2 non-withdrawn
        approved_minutes_total: "750", // 600 + 100 + 50 (withdrawn's history included)
        assessments_required: 1,
        assessment_passes: 1,
        eligible_learners: 1,
        certificates_valid: 1,
        certificates_expired: 0,
        certificates_revoked: 0,
        total_count: 3,
      });
      expect(byId(rows, "cohort_id", K2)).toMatchObject({
        cohort_status: "planned",
        total_learners: 1,
        active_learners: 1,
        requirements_total: 3,
        avg_requirements_met: "0.0",
        approved_minutes_total: "0",
        assessment_passes: 0,
        eligible_learners: 0,
      });
      expect(byId(rows, "cohort_id", K3)).toMatchObject({
        program_name: "Beta Program",
        total_learners: 1,
        completed_learners: 1,
        requirements_total: 0,
        avg_requirements_met: "0.0",
        approved_minutes_total: "120",
        assessments_required: 0,
        certificates_valid: 0,
        certificates_expired: 1,
        certificates_revoked: 1,
      });
    });

    it("filters and sorts", async () => {
      expect(col(await cohorts("coord", { sort: "name_asc" }), "cohort_id")).toEqual([K1, K2, K3]);
      expect(col(await cohorts("coord", { sort: "program_asc" }), "cohort_id")).toEqual([
        K1,
        K2,
        K3,
      ]);
      expect(col(await cohorts("coord", { status: "planned" }), "cohort_id")).toEqual([K2]);
      expect(await cohorts("coord", { status: "cancelled" })).toEqual([]);
      expect(col(await cohorts("coord", { program: P2 }), "cohort_id")).toEqual([K3]);
      expect(col(await cohorts("coord", { cohort: K1 }), "cohort_id")).toEqual([K1]);
      const page = await cohorts("coord", { limit: 1, offset: 1 });
      expect(col(page, "cohort_id")).toEqual([K1]);
      expect(page[0].total_count).toBe(3);
      expect(await cohorts("coord", { offset: 3 })).toEqual([]);
    });
  });

  // ================================================================ C. learner progress
  describe("learner progress report", () => {
    it("exact values per enrollment", async () => {
      const rows = await learners("coord");
      // Dan (no name shown) sorts first, then Ava's two enrollments by program, Ben, Cara.
      expect(col(rows, "enrollment_id")).toEqual([e5, e1, e4, e2, e3]);
      expect(byId(rows, "enrollment_id", e1)).toEqual({
        enrollment_id: e1,
        learner_name: "Ava Learner",
        learner_email: `t122-${run}-l1@example.com`,
        program_id: P1,
        program_name: "Alpha Program",
        cohort_id: K1,
        cohort_name: "K1 Spring",
        enrollment_status: "active",
        enrolled_on: "2026-02-01",
        completed_on: null,
        withdrawn_on: null,
        withdrawal_reason: null,
        required_minutes: 600,
        approved_minutes: 600, // revoked 90 never counts
        pending_minutes: 60,
        requirements_met: 3,
        requirements_total: 3,
        assessments_passed: 1,
        assessments_required: 1,
        assessment_status: "passed_all",
        eligibility_status: "eligible",
        certificate_number: C.c1.number,
        certificate_status: "valid",
        certificate_expires_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        total_count: 5,
      });
      expect(byId(rows, "enrollment_id", e2)).toMatchObject({
        learner_name: "Ben_Learner",
        enrollment_status: "completed",
        completed_on: "2026-10-01",
        approved_minutes: 100,
        pending_minutes: 0,
        requirements_met: 0,
        assessment_status: "in_progress",
        eligibility_status: "requirements_not_met",
        certificate_number: null,
        certificate_status: "none",
      });
      expect(byId(rows, "enrollment_id", e3)).toMatchObject({
        enrollment_status: "withdrawn",
        withdrawn_on: "2026-04-01",
        withdrawal_reason: "staff",
        approved_minutes: 50,
        eligibility_status: "withdrawn",
      });
      expect(byId(rows, "enrollment_id", e4)).toMatchObject({
        program_name: "Beta Program",
        required_minutes: null,
        approved_minutes: 120,
        requirements_met: 0,
        requirements_total: 0,
        assessments_required: 0,
        assessment_status: "none_required",
        eligibility_status: "no_requirements",
        certificate_number: C.c3.number, // the LATEST certificate (expired), not the revoked one
        certificate_status: "expired",
      });
      expect(byId(rows, "enrollment_id", e5)).toMatchObject({
        learner_name: null, // no membership row any more: "(former member)"
        learner_email: null,
        cohort_name: "K2 Summer",
        eligibility_status: "requirements_not_met",
      });
    });

    it("never returns notes, reasons, codes or user ids", async () => {
      const rows = await learners("coord");
      const text = JSON.stringify(rows);
      expect(text).not.toContain("Private");
      expect(Object.keys(rows[0]).filter((k) => /note|reason_text|code|user_id/.test(k))).toEqual(
        [],
      );
      for (const p of Object.values(people)) expect(text).not.toContain(p.id);
    });

    it("filters", async () => {
      const ids = (f: LearnerFilters) => learners("coord", f).then((r) => col(r, "enrollment_id"));
      expect(await ids({ eligibility: "eligible" })).toEqual([e1]);
      expect(await ids({ eligibility: "requirements_not_met" })).toEqual([e5, e2]);
      expect(await ids({ eligibility: "withdrawn" })).toEqual([e3]);
      expect(await ids({ eligibility: "no_requirements" })).toEqual([e4]);
      expect(await ids({ assessment: "none_required" })).toEqual([e4]);
      expect(await ids({ assessment: "passed_all" })).toEqual([e1]);
      expect(await ids({ assessment: "in_progress" })).toEqual([e5, e2, e3]);
      expect(await ids({ certificate: "none" })).toEqual([e5, e2, e3]);
      expect(await ids({ certificate: "valid" })).toEqual([e1]);
      expect(await ids({ certificate: "expired" })).toEqual([e4]);
      expect(await ids({ certificate: "revoked" })).toEqual([]);
      expect(await ids({ enrollment: "completed" })).toEqual([e4, e2]);
      expect(await ids({ enrollment: "withdrawn" })).toEqual([e3]);
      expect(await ids({ program: P2 })).toEqual([e4]);
      expect(await ids({ cohort: K1 })).toEqual([e1, e2, e3]);
      // Learner search: literal, case-insensitive, name or email; wildcards are plain text.
      expect(await ids({ learner: "ben_" })).toEqual([e2]);
      expect(await ids({ learner: "ben%" })).toEqual([]);
      expect(await ids({ learner: "%" })).toEqual([]);
      expect(await ids({ learner: "_" })).toEqual([e2]); // only Ben's name has an underscore
      expect(await ids({ learner: `  t122-${run}-l1@  ` })).toEqual([e1, e4]);
      expect(await ids({ learner: "   " })).toEqual([e5, e1, e4, e2, e3]); // blank = no filter
      // A former member cannot be found by name.
      expect(await ids({ learner: "Dan" })).toEqual([]);
      // Combined.
      expect(await ids({ cohort: K1, eligibility: "requirements_not_met" })).toEqual([e2]);
    });

    it("sorts (stable, id as the last tie-breaker)", async () => {
      const ids = (sort: string) =>
        learners("coord", { sort }).then((r) => col(r, "enrollment_id"));
      expect(await ids("enrolled_desc")).toEqual([e5, e3, e2, e1, e4]);
      expect(await ids("eligibility_asc")).toEqual([e1, e5, e2, e4, e3]);
      expect(await ids("program_asc")).toEqual([e5, e1, e2, e3, e4]);
    });

    it("dates are UTC whatever the session time zone", async () => {
      for (const tz of ["Pacific/Kiritimati", "America/Adak", "UTC"]) {
        const row = byId(await learners("coord", {}, tz), "enrollment_id", e2);
        expect(row, tz).toMatchObject({ enrolled_on: "2026-02-02", completed_on: "2026-10-01" });
      }
    });
  });

  // ==================================================================== D. hours reports
  describe("training hours summary", () => {
    it("one row per enrollment and category, minutes by status", async () => {
      const rows = await summary("coord");
      expect(
        rows.map(
          (r) =>
            `${r.enrollment_id === e1 ? "e1" : r.enrollment_id === e2 ? "e2" : r.enrollment_id === e3 ? "e3" : "e4"}:${r.category}`,
        ),
      ).toEqual([
        "e1:classroom",
        "e1:online",
        "e1:other",
        "e1:practical",
        "e4:other",
        "e2:classroom",
        "e3:practical",
      ]);
      const pick = (e: string, cat: string) =>
        rows.find((r) => r.enrollment_id === e && r.category === cat)!;
      expect(pick(e1, "classroom")).toMatchObject({
        submitted_minutes: 490,
        approved_minutes: 400,
        pending_minutes: 0,
        rejected_minutes: 0,
        withdrawn_minutes: 0,
        revoked_minutes: 90,
        total_count: 7,
      });
      expect(pick(e1, "other")).toMatchObject({
        submitted_minutes: 30, // withdrawn entries are not "submitted"
        approved_minutes: 0,
        rejected_minutes: 30,
        withdrawn_minutes: 15,
      });
      expect(pick(e1, "online")).toMatchObject({ submitted_minutes: 60, pending_minutes: 60 });
      expect(pick(e1, "practical")).toMatchObject({ approved_minutes: 200 });
      expect(pick(e2, "classroom")).toMatchObject({
        learner_name: "Ben_Learner",
        approved_minutes: 100,
      });
    });

    it("filters and sorts", async () => {
      const practical = await summary("coord", { category: "practical" });
      expect(practical.map((r) => r.enrollment_id)).toEqual([e1, e3]);
      expect(practical[0].total_count).toBe(2);
      expect((await summary("coord", { learner: "cara" })).map((r) => r.enrollment_id)).toEqual([
        e3,
      ]);
      expect((await summary("coord", { program: P2 })).map((r) => r.enrollment_id)).toEqual([e4]);
      const approved = await summary("coord", { sort: "approved_desc" });
      expect(approved.map((r) => r.approved_minutes)).toEqual([400, 200, 120, 100, 50, 0, 0]);
      expect((await summary("coord", { limit: 2, offset: 6 })).length).toBe(1);
    });
  });

  describe("training hours entries", () => {
    it("rows, columns and nothing private", async () => {
      const rows = await entries("coord");
      expect(rows).toHaveLength(9);
      expect(rows[0].total_count).toBe(9);
      // Default: newest activity first.
      expect(col(rows, "hour_entry_id")[0]).toBe(H.h3);
      expect(byId(rows, "hour_entry_id", H.h1)).toEqual({
        hour_entry_id: H.h1,
        enrollment_id: e1,
        learner_name: "Ava Learner",
        learner_email: `t122-${run}-l1@example.com`,
        program_id: P1,
        program_name: "Alpha Program",
        cohort_id: K1,
        cohort_name: "K1 Spring",
        activity_date: "2026-03-01",
        category: "classroom",
        minutes: 400,
        status: "approved",
        submitted_at: new Date("2026-03-02T09:00:00Z"),
        reviewed_at: new Date("2026-03-05T12:00:00Z"),
        reviewer_name: "T122 coord",
        revoked_at: null,
        total_count: 9,
      });
      expect(byId(rows, "hour_entry_id", H.h7).reviewer_name).toBeNull(); // former member
      expect(byId(rows, "hour_entry_id", H.h3).reviewer_name).toBeNull(); // not reviewed
      expect(byId(rows, "hour_entry_id", H.h6)).toMatchObject({
        status: "revoked",
        revoked_at: new Date("2026-04-07T09:00:00Z"),
      });
      expect(JSON.stringify(rows)).not.toContain("Private");
      expect(JSON.stringify(rows)).not.toContain(H.hB);
    });

    it("status, category, learner and program filters", async () => {
      const ids = (f: EntryFilters) =>
        entries("coord", f).then((r) => col(r, "hour_entry_id").sort());
      expect(await ids({ status: "approved" })).toEqual([H.h1, H.h2, H.h7, H.h8, H.h9].sort());
      expect(await ids({ status: "revoked" })).toEqual([H.h6]);
      expect(await ids({ status: "withdrawn" })).toEqual([H.h5]);
      expect(await ids({ category: "other" })).toEqual([H.h4, H.h5, H.h9].sort());
      expect(await ids({ learner: "BEN" })).toEqual([H.h7]);
      expect(await ids({ program: P2 })).toEqual([H.h9]);
      expect(await ids({ cohort: K1, status: "approved", category: "practical" })).toEqual(
        [H.h2, H.h8].sort(),
      );
    });

    it("submission and approval date ranges are whole UTC days (boundaries exact)", async () => {
      for (const tz of ["UTC", "Pacific/Kiritimati", "America/Adak"]) {
        const ids = (f: EntryFilters) =>
          entries("coord", f, tz).then((r) => col(r, "hour_entry_id").sort());
        // h2 submitted 2026-05-31 23:59:59.999 UTC, h3 at 2026-06-01 00:00:00 UTC.
        expect(await ids({ submittedFrom: "2026-06-01", submittedTo: "2026-06-01" }), tz).toEqual([
          H.h3,
        ]);
        expect(await ids({ submittedFrom: "2026-05-31", submittedTo: "2026-05-31" }), tz).toEqual([
          H.h2,
        ]);
        expect(await ids({ submittedFrom: "2026-06-02" }), tz).toEqual([]);
        // h2 approved 2026-06-01 00:00:00, h7 approved 2026-05-31 23:59:59.999 UTC.
        expect(await ids({ approvedFrom: "2026-06-01", approvedTo: "2026-06-01" }), tz).toEqual([
          H.h2,
        ]);
        expect(await ids({ approvedFrom: "2026-05-31", approvedTo: "2026-05-31" }), tz).toEqual([
          H.h7,
        ]);
      }
      // Only APPROVED entries match an approval range: h6 (revoked, approved on 04-06) and h4
      // (rejected on 04-02) never do.
      const ids = (f: EntryFilters) => entries("coord", f).then((r) => col(r, "hour_entry_id"));
      expect(await ids({ approvedFrom: "2026-04-06", approvedTo: "2026-04-06" })).toEqual([]);
      expect(await ids({ approvedFrom: "2026-04-02", approvedTo: "2026-04-02" })).toEqual([]);
      expect(await ids({ approvedTo: "2026-03-05" })).toEqual([H.h1, H.h8, H.h9]);
    });

    it("sorts", async () => {
      const ids = (sort: string) => entries("coord", { sort }).then((r) => col(r, "hour_entry_id"));
      expect(await ids("activity_desc")).toEqual([
        H.h3,
        H.h6,
        H.h5,
        H.h4,
        H.h2,
        H.h7,
        H.h1,
        H.h8,
        H.h9,
      ]);
      expect(await ids("submitted_desc")).toEqual([
        H.h3,
        H.h2,
        H.h6,
        H.h5,
        H.h4,
        H.h7,
        H.h1,
        H.h8,
        H.h9,
      ]);
      // Learner name, then newest submitted first.
      expect(await ids("learner_asc")).toEqual([
        H.h3,
        H.h2,
        H.h6,
        H.h5,
        H.h4,
        H.h1,
        H.h9,
        H.h7,
        H.h8,
      ]);
    });
  });

  // ===================================================================== E. certificates
  describe("certificate report", () => {
    it("the register's rows, order and total, plus email and one status", async () => {
      const report = await certs("coord");
      const register = await call(
        "coord",
        `SELECT * FROM app.certificate_register${certArgsSql}`,
        certsArgs("coord"),
      );
      expect(col(report, "certificate_id")).toEqual(col(register, "certificate_id"));
      expect(col(report, "total_count")).toEqual(col(register, "total_count"));
      expect(col(report, "certificate_id")).toEqual([C.c1.id, C.c3.id, C.c2.id]);
      expect(byId(report, "certificate_id", C.c1.id)).toEqual({
        certificate_id: C.c1.id,
        enrollment_id: e1,
        certificate_number: C.c1.number,
        learner_name: "Ava Learner",
        learner_email: `t122-${run}-l1@example.com`,
        program_id: P1,
        program_name: "Alpha Program",
        certificate_title: "Certificate of Clinical Competence",
        issued_on: "2026-11-01",
        expires_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        days_remaining: 20,
        status: "expiring_30",
        revoked_on: null,
        total_count: 3,
      });
      expect(byId(report, "certificate_id", C.c3.id)).toMatchObject({
        status: "expired",
        days_remaining: -5,
      });
      expect(byId(report, "certificate_id", C.c2.id)).toMatchObject({
        status: "revoked",
        days_remaining: null,
        expires_on: null,
        revoked_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      });
      const text = JSON.stringify(report);
      expect(text).not.toContain("Private");
      expect(Object.keys(report[0]).some((k) => /code|reason|snapshot/.test(k))).toBe(false);
    });

    it("every register filter and sort gives the register's rows", async () => {
      const cases: CertFilters[] = [
        { status: "valid" },
        { status: "expiring_30" },
        { status: "expired" },
        { status: "revoked" },
        { status: "no_expiry" },
        { program: P2 },
        { learner: "ava" },
        { number: C.c3.number.slice(-4) },
        { issuedFrom: "2025-12-21", issuedTo: "2025-12-21" },
        { sort: "holder_asc" },
        { sort: "expiry_asc" },
        { limit: 1, offset: 1 },
      ];
      for (const f of cases) {
        const report = await certs("coord", f);
        const register = await call(
          "coord",
          `SELECT * FROM app.certificate_register${certArgsSql}`,
          certsArgs("coord", f),
        );
        expect(col(report, "certificate_id"), JSON.stringify(f)).toEqual(
          col(register, "certificate_id"),
        );
      }
      expect(col(await certs("coord", { status: "expiring_30" }), "certificate_id")).toEqual([
        C.c1.id,
      ]);
    });
  });

  // ===================================================================== my report
  describe("learner's own report", () => {
    it("matches the staff report for the same enrollments, without staff-only columns", async () => {
      const mine = await myReport("l1");
      const staff = await learners("coord", { learner: `t122-${run}-l1@` });
      for (const row of mine) {
        const s = byId(staff, "enrollment_id", row.enrollment_id as string);
        const { learner_name, learner_email, withdrawal_reason, total_count, ...shared } = s;
        void learner_name;
        void learner_email;
        void withdrawal_reason;
        void total_count;
        expect(row).toEqual(shared);
      }
      expect(Object.keys(mine[0])).not.toContain("learner_email");
      expect(Object.keys(mine[0])).not.toContain("withdrawal_reason");
    });
  });

  // ============================================================== input validation
  describe("filter validation (22023, before anything is read)", () => {
    const bad: [string, string, unknown[]][] = [
      ["cohort status", cohortsSql, cohortsArgs("owner", { org: R.id, status: "open" })],
      ["cohort sort", cohortsSql, cohortsArgs("owner", { org: R.id, sort: "name" })],
      ["cohort NULL status", cohortsSql, [R.id, null, null, null, "start_desc", 10, 0]],
      ["learner enrollment", learnersSql, learnersArgs("owner", { org: R.id, enrollment: "done" })],
      [
        "learner assessment",
        learnersSql,
        learnersArgs("owner", { org: R.id, assessment: "passed" }),
      ],
      [
        "learner eligibility",
        learnersSql,
        learnersArgs("owner", { org: R.id, eligibility: "yes" }),
      ],
      [
        "learner certificate",
        learnersSql,
        learnersArgs("owner", { org: R.id, certificate: "expiring_30" }),
      ],
      [
        "learner sort",
        learnersSql,
        learnersArgs("owner", { org: R.id, sort: "name; DROP TABLE users" }),
      ],
      [
        "learner text 101",
        learnersSql,
        learnersArgs("owner", { org: R.id, learner: "x".repeat(101) }),
      ],
      ["summary category", summarySql, summaryArgs("owner", { org: R.id, category: "lecture" })],
      ["summary sort", summarySql, summaryArgs("owner", { org: R.id, sort: "activity_desc" })],
      ["summary text", summarySql, summaryArgs("owner", { org: R.id, learner: "y".repeat(101) })],
      ["entries status", entriesSql, entriesArgs("owner", { org: R.id, status: "pending" })],
      ["entries category", entriesSql, entriesArgs("owner", { org: R.id, category: "ALL" })],
      ["entries sort", entriesSql, entriesArgs("owner", { org: R.id, sort: "learner_desc" })],
      [
        "entries submitted range",
        entriesSql,
        entriesArgs("owner", { org: R.id, submittedFrom: "2026-06-02", submittedTo: "2026-06-01" }),
      ],
      [
        "entries approved range",
        entriesSql,
        entriesArgs("owner", { org: R.id, approvedFrom: "2026-06-02", approvedTo: "2026-06-01" }),
      ],
      ["certs status", certsSql, certsArgs("owner", { org: R.id, status: "none" })],
      ["certs sort", certsSql, certsArgs("owner", { org: R.id, sort: "learner_asc" })],
      ["certs number 41", certsSql, certsArgs("owner", { org: R.id, number: "1".repeat(41) })],
      [
        "certs issued range",
        certsSql,
        certsArgs("owner", { org: R.id, issuedFrom: "2026-02-02", issuedTo: "2026-02-01" }),
      ],
    ];
    for (const [sql, build] of [
      [cohortsSql, (p: Page) => cohortsArgs("owner", p)],
      [learnersSql, (p: Page) => learnersArgs("owner", p)],
      [summarySql, (p: Page) => summaryArgs("owner", p)],
      [entriesSql, (p: Page) => entriesArgs("owner", p)],
      [certsSql, (p: Page) => certsArgs("owner", p)],
    ] as const) {
      const name = sql.match(/app\.(\w+)/)![1];
      bad.push([`${name} limit 0`, sql, build({ org: R.id, limit: 0 })]);
      bad.push([`${name} limit 101`, sql, build({ org: R.id, limit: 101 })]);
      bad.push([`${name} offset -1`, sql, build({ org: R.id, offset: -1 })]);
      bad.push([`${name} offset 100001`, sql, build({ org: R.id, offset: 100001 })]);
    }

    it("every invalid value is refused with 22023, also for a session that could not see data", async () => {
      for (const [label, sql, args] of bad) {
        for (const who of ["owner", "l1", null] as const) {
          expect(await outcome(who, sql, args), `${label} as ${who}`).toEqual({ code: "22023" });
        }
      }
    });

    it("the limits themselves are accepted: 100 rows, offset 100,000 (empty), 100-character search", async () => {
      expect(await outcome("owner", learnersSql, learnersArgs("owner", { limit: 100 }))).toEqual({
        rows: 5,
      });
      expect(
        await outcome("owner", learnersSql, learnersArgs("owner", { offset: 100000 })),
      ).toEqual({ rows: 0 });
      expect(
        await outcome("owner", learnersSql, learnersArgs("owner", { learner: "x".repeat(100) })),
      ).toEqual({ rows: 0 });
      expect(
        await outcome(
          "owner",
          entriesSql,
          entriesArgs("owner", { submittedFrom: "2026-06-01", submittedTo: "2026-06-01" }),
        ),
      ).toEqual({ rows: 1 });
    });
  });

  // =================================================== large data set: paging is exact
  describe("paging over 230 identical-looking rows", () => {
    async function pageAll(
      fetch: (offset: number) => Promise<Row[]>,
      key: string,
    ): Promise<{ ids: string[]; sizes: number[]; totals: unknown[] }> {
      const ids: string[] = [];
      const sizes: number[] = [];
      const totals: unknown[] = [];
      for (let offset = 0; ; offset += 100) {
        const rows = await fetch(offset);
        if (rows.length === 0) break;
        sizes.push(rows.length);
        totals.push(...new Set(rows.map((r) => r.total_count)));
        ids.push(...rows.map((r) => r[key] as string));
      }
      return { ids, sizes, totals };
    }

    it("learner report: 100 + 100 + 30, no duplicates, no gaps, same as one sorted list", async () => {
      for (const sort of ["learner_asc", "program_asc", "enrolled_desc", "eligibility_asc"]) {
        const { ids, sizes, totals } = await pageAll(
          (offset) => learners("ownerL", { sort, offset, limit: 100 }),
          "enrollment_id",
        );
        expect(sizes, sort).toEqual([100, 100, 30]);
        expect(new Set(totals), sort).toEqual(new Set([230]));
        expect(new Set(ids).size, sort).toBe(230);
        // Ties everywhere: the order must be the enrollment id order.
        expect(ids, sort).toEqual([...ids].sort());
      }
    }, 60_000);

    it("hours entries and summary page the same way", async () => {
      for (const sort of ["activity_desc", "submitted_desc", "learner_asc"]) {
        const { ids, sizes } = await pageAll(
          (offset) => entries("ownerL", { sort, offset }),
          "hour_entry_id",
        );
        expect(sizes, sort).toEqual([100, 100, 30]);
        expect(new Set(ids).size, sort).toBe(230);
        expect(ids, sort).toEqual([...ids].sort());
      }
      const { ids, sizes } = await pageAll(
        (offset) => summary("ownerL", { offset }),
        "enrollment_id",
      );
      expect(sizes).toEqual([100, 100, 30]);
      expect(new Set(ids).size).toBe(230);
    }, 60_000);

    it("the completion and cohort reports count all 230", async () => {
      const [s] = await completion("ownerL");
      expect(s).toMatchObject({
        total_learners: 230,
        total_enrollments: 230,
        active_enrollments: 230,
      });
      expect(await cohorts("ownerL")).toEqual([
        expect.objectContaining({ cohort_id: KL, total_learners: 230, requirements_total: 0 }),
      ]);
    }, 60_000);
  });

  // ========================= agreement with the existing sources (no second calculation)
  describe("agreement with the existing sources", () => {
    it("each learner row agrees with evaluate_eligibility, the hours ledger, the enrollment and the certificate state", async () => {
      const rows = await learners("coord");
      for (const row of rows) {
        const id = row.enrollment_id as string;
        const ev = await call("coord", "SELECT * FROM app.evaluate_eligibility($1, $2)", [
          R.id,
          id,
        ]);
        const reqs = ev.filter((r) => r.requirement_id !== null);
        expect(row.eligibility_status, id).toBe(ev[0].reason);
        expect(row.requirements_total, id).toBe(reqs.length);
        expect(row.requirements_met, id).toBe(reqs.filter((r) => r.met).length);
        expect(row.assessments_passed, id).toBe(
          reqs.filter((r) => r.kind === "pass_assessment" && r.met).length,
        );
        const led = await ledger.getEnrollmentHourLedger(access("coord"), id);
        expect(row.approved_minutes, id).toBe(led.totals.approvedMinutes);
        expect(row.enrollment_status, id).toBe(led.enrollment.status);
        const [state] = (
          await q(
            `SELECT app.certificate_state(status, expires_at) AS s, certificate_number AS n
               FROM certificates WHERE enrollment_id = $1 ORDER BY issued_at DESC, id DESC LIMIT 1`,
            [id],
          )
        ).rows;
        expect(row.certificate_status, id).toBe(state?.s ?? "none");
        expect(row.certificate_number, id).toBe(state?.n ?? null);
      }
    });

    it("the reports agree with each other", async () => {
      const [s, ...programs] = await completion("coord");
      const rows = await learners("coord");
      const coh = await cohorts("coord");
      const sum = await summary("coord");
      expect(s.total_enrollments).toBe(rows.length);
      expect(s.eligible_enrollments).toBe(
        rows.filter((r) => r.eligibility_status === "eligible").length,
      );
      expect(s.completed_enrollments).toBe(
        rows.filter((r) => r.enrollment_status === "completed").length,
      );
      expect(programs.reduce((n, p) => n + (p.total_enrollments as number), 0)).toBe(
        s.total_enrollments,
      );
      expect(coh.reduce((n, c) => n + Number(c.approved_minutes_total), 0)).toBe(
        rows.reduce((n, r) => n + (r.approved_minutes as number), 0),
      );
      expect(sum.reduce((n, r) => n + (r.approved_minutes as number), 0)).toBe(
        rows.reduce((n, r) => n + (r.approved_minutes as number), 0),
      );
      expect(sum.reduce((n, r) => n + (r.pending_minutes as number), 0)).toBe(
        rows.reduce((n, r) => n + (r.pending_minutes as number), 0),
      );
      const reg = await certs("coord");
      expect(s.certificates_valid).toBe(
        reg.filter((r) => /^(valid|expiring_)/.test(r.status as string)).length,
      );
      expect(s.certificates_expired).toBe(reg.filter((r) => r.status === "expired").length);
      expect(s.certificates_revoked).toBe(reg.filter((r) => r.status === "revoked").length);
    });

    it("revoking an approval lowers approved minutes and eligibility in every report", async () => {
      // Inside ONE application transaction (rolled back): revoke h2 (200 practical) through the
      // existing trusted function, then read the reports.
      await asApp("coord", async (db) => {
        await db.query("SELECT app.hours_revoke_approval($1, $2, $3)", [
          R.id,
          H.h2,
          "Report regression check",
        ]);
        const row = (await db.query(learnersSql, learnersArgs("coord", { cohort: K1 }))).rows.find(
          (r) => r.enrollment_id === e1,
        );
        expect(row).toMatchObject({
          approved_minutes: 400,
          requirements_met: 1, // only the assessment is still met
          eligibility_status: "requirements_not_met",
        });
        const [s] = (await db.query(completionSql, [R.id, null, null])).rows;
        expect(s.eligible_enrollments).toBe(0);
      });
    });
  });
});
