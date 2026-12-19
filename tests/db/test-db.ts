import { existsSync } from "node:fs";
import pg from "pg";

/**
 * Test database helpers (credentialtrack_test). Synthetic data only.
 *
 * - DATABASE_TEST_URL           restricted APP role: every RLS test runs through this.
 * - DATABASE_TEST_ADMIN_URL     superuser on the test DB: ONLY for loading fixtures.
 * - DATABASE_TEST_MIGRATION_URL owner role: applies migrations in global setup.
 * Locally these come from .env.db; in CI from the workflow.
 */
if (existsSync(".env.db")) process.loadEnvFile(".env.db");

if (!process.env.DATABASE_TEST_ADMIN_URL && process.env.DATABASE_ADMIN_URL) {
  const url = new URL(process.env.DATABASE_ADMIN_URL);
  url.pathname = "/credentialtrack_test";
  process.env.DATABASE_TEST_ADMIN_URL = url.toString();
}

export const TEST_DB = {
  app: process.env.DATABASE_TEST_URL,
  admin: process.env.DATABASE_TEST_ADMIN_URL,
  migration: process.env.DATABASE_TEST_MIGRATION_URL,
};

export const hasTestDatabase = Boolean(TEST_DB.app && TEST_DB.admin && TEST_DB.migration);

// ---------------------------------------------------------------------- safety guard

/** The ONLY database the test setup may migrate, truncate, seed or delete from. */
export const TEST_DATABASE_NAME = "credentialtrack_test";

/**
 * Hosts the test setup may connect to. Loopback only: the local Docker database publishes its
 * port on localhost, and CI runs PostgreSQL as a service container on localhost:5432
 * (.github/workflows/ci.yml). Exact matches only, never a substring test.
 */
export const ALLOWED_TEST_DATABASE_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);

export class UnsafeTestDatabaseError extends Error {
  override name = "UnsafeTestDatabaseError";
}

/**
 * Checks a connection string BEFORE any connection is opened. Uses the host and database that the
 * pg driver itself would use (so `?host=` overrides and PGHOST / PGDATABASE fallbacks count).
 * Fails closed: a missing or unreadable value is refused. Messages never contain the connection
 * string, user name or password - only the setting's label.
 */
export function assertSafeTestTarget(connectionString: string | undefined, label: string): void {
  if (!connectionString) {
    throw new UnsafeTestDatabaseError(`${label} is not set; refusing to use the test database.`);
  }
  let host: unknown;
  let database: unknown;
  try {
    const probe = new pg.Client({ connectionString }); // parses only; does not connect
    host = probe.host;
    database = probe.database;
  } catch {
    throw new UnsafeTestDatabaseError(`${label} could not be read; refusing to continue.`);
  }
  if (typeof database !== "string" || database !== TEST_DATABASE_NAME) {
    throw new UnsafeTestDatabaseError(
      `${label} does not name the ${TEST_DATABASE_NAME} database; refusing to continue.`,
    );
  }
  if (typeof host !== "string" || !ALLOWED_TEST_DATABASE_HOSTS.has(host.toLowerCase())) {
    throw new UnsafeTestDatabaseError(
      `${label} does not point at a local database host; refusing to continue.`,
    );
  }
}

/** Runtime check on an OPEN connection: the server must say it is credentialtrack_test. */
export async function verifyTestConnection(
  db: Pick<pg.ClientBase, "query">,
  label: string,
): Promise<void> {
  let name: unknown;
  try {
    const { rows } = await db.query<{ db: string }>("SELECT current_database() AS db");
    name = rows[0]?.db;
  } catch {
    throw new UnsafeTestDatabaseError(
      `${label}: could not confirm the database name; refusing to continue.`,
    );
  }
  if (name !== TEST_DATABASE_NAME) {
    throw new UnsafeTestDatabaseError(
      `${label}: connected database is not ${TEST_DATABASE_NAME}; refusing to continue.`,
    );
  }
}

/** Static check of every configured test connection (env overrides included). */
export function assertTestDatabaseConfig(db: typeof TEST_DB = TEST_DB): void {
  const entries: [string | undefined, string][] = [
    [db.app, "DATABASE_TEST_URL"],
    [db.admin, "DATABASE_TEST_ADMIN_URL"],
    [db.migration, "DATABASE_TEST_MIGRATION_URL"],
  ];
  // A value that is set is ALWAYS checked, even when the rest is missing and tests would skip.
  for (const [value, label] of entries) if (value !== undefined) assertSafeTestTarget(value, label);
}

// Every test file imports this module, so a wrong target stops the file before any query runs.
assertTestDatabaseConfig();

/**
 * app.processor_claim_events works across EVERY organization (it claims any due event). Test
 * files that call it hold this lock for the whole file, so a file that COMMITS events
 * (event-processor.test.ts) never has them claimed by another file running in parallel. Same
 * mechanism as acquireExpiryJobLock below; do not take it twice in one file.
 */
export async function acquireProcessorQueueLock(): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: TEST_DB.admin });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('credentialtrack-test:processor-queue'))");
  return () => client.end();
}

/**
 * The assistant's worker functions (Stage 14: reading queue, deletion of old log rows) work across
 * EVERY organization. Test files that call them hold this lock for the whole file, like above.
 */
export async function acquireAssistantQueueLock(): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: TEST_DB.admin });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('credentialtrack-test:assistant-queue'))");
  return () => client.end();
}

/**
 * The certificate expiry job (app.flag_certificate_expiry) works across EVERY organization.
 * Test files that run it - or that need it to flag, or not flag, a particular certificate - hold
 * this lock for the whole file (beforeAll -> afterAll), so they never overlap when Vitest runs
 * files in parallel (as CI does). A session-level advisory lock on its own connection; the
 * returned function releases it by closing that connection. Do not take it twice in one file.
 *
 * A file that needs several of these locks takes them in ONE fixed order, so two files can never
 * wait for each other: export jobs -> expiry job -> automation. Release in reverse order.
 */
export async function acquireExpiryJobLock(): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: TEST_DB.admin });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('credentialtrack-test:expiry-job'))");
  return () => client.end();
}

// ---------------------------------------------------------------------- fixtures

const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, "0")}`;

export const USERS = {
  olivia: {
    id: id("a1"),
    sub: "sub-olivia",
    email: "olivia@northwind.example",
    name: "Olivia Owner",
  },
  priya: { id: id("a2"), sub: "sub-priya", email: "priya@northwind.example", name: "Priya Admin" },
  casey: {
    id: id("a3"),
    sub: "sub-casey",
    email: "casey@northwind.example",
    name: "Casey Coordinator",
  },
  alex: { id: id("b1"), sub: "sub-alex", email: "alex@acme.example", name: "Alex Owner" },
  sam: { id: id("b2"), sub: "sub-sam", email: "sam@acme.example", name: "Sam Learner" },
  pat: { id: id("c1"), sub: "sub-pat", email: "pat@platform.example", name: "Pat Platform" },
  nina: { id: id("d1"), sub: "sub-nina", email: "nina@example.com", name: "Nina Newcomer" },
} as const;

export const ORGS = {
  northwind: { id: id("1001"), slug: "northwind", name: "Northwind Training" },
  acme: { id: id("1002"), slug: "acme", name: "Acme Skills" },
} as const;

export const INVITES = {
  ninaNorthwind: id("2001"), // open, assessor
  ninaAcmeExpired: id("2002"), // expired, learner
};

export async function seed(): Promise<void> {
  assertSafeTestTarget(TEST_DB.admin, "DATABASE_TEST_ADMIN_URL");
  const admin = new pg.Client({ connectionString: TEST_DB.admin });
  await admin.connect();
  try {
    // Checked on THIS connection, before the TRUNCATE below.
    await verifyTestConnection(admin, "DATABASE_TEST_ADMIN_URL");
    await admin.query("BEGIN");
    await admin.query(
      "TRUNCATE audit_events, invitations, memberships, organizations, users CASCADE",
    );
    for (const u of Object.values(USERS)) {
      await admin.query(
        "INSERT INTO users (id, cognito_sub, email, name, is_platform_admin) VALUES ($1,$2,$3,$4,$5)",
        [u.id, u.sub, u.email, u.name, u === USERS.pat],
      );
    }
    for (const o of Object.values(ORGS)) {
      await admin.query(
        "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
        [o.id, o.slug, o.name, o === ORGS.northwind ? USERS.olivia.id : USERS.alex.id],
      );
    }
    const members: [string, string, string][] = [
      [ORGS.northwind.id, USERS.olivia.id, "owner"],
      [ORGS.northwind.id, USERS.priya.id, "admin"],
      [ORGS.northwind.id, USERS.casey.id, "coordinator"],
      [ORGS.acme.id, USERS.alex.id, "owner"],
      [ORGS.acme.id, USERS.sam.id, "learner"],
    ];
    for (const [org, user, role] of members) {
      await admin.query(
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)",
        [org, user, role],
      );
    }
    await admin.query(
      `INSERT INTO invitations (id, organization_id, email, role, invited_by_user_id, expires_at)
       VALUES ($1,$2,$3,'assessor',$4, now() + interval '7 days')`,
      [INVITES.ninaNorthwind, ORGS.northwind.id, USERS.nina.email, USERS.priya.id],
    );
    // An already-expired invitation (triggers disabled for this one fixture row only).
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO invitations (id, organization_id, email, role, invited_by_user_id, created_at, expires_at)
       VALUES ($1,$2,$3,'learner',$4, now() - interval '10 days', now() - interval '3 days')`,
      [INVITES.ninaAcmeExpired, ORGS.acme.id, USERS.nina.email, USERS.alex.id],
    );
    await admin.query("SET LOCAL session_replication_role = origin");
    await admin.query(
      `INSERT INTO audit_events (organization_id, actor_user_id, action) VALUES
       ($1,$2,'organization.created'), ($3,$4,'organization.created')`,
      [ORGS.northwind.id, USERS.olivia.id, ORGS.acme.id, USERS.alex.id],
    );
    await admin.query("COMMIT");
  } finally {
    await admin.end();
  }
}

// ------------------------------------------------------------------ app-role access

let pool: pg.Pool | undefined;
const appPool = () => (pool ??= new pg.Pool({ connectionString: TEST_DB.app, max: 4 }));

export async function closePools() {
  await pool?.end();
  pool = undefined;
}

export interface Ctx {
  userId?: string;
  orgId?: string;
  cognitoSub?: string;
}

/**
 * Runs `fn` as the restricted APP role inside a transaction with the given RLS context,
 * exactly like the application, then ROLLS BACK so tests never affect each other.
 */
export async function asApp<T>(ctx: Ctx, fn: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await appPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true),
              set_config('app.cognito_sub', $3, true)`,
      [ctx.userId ?? "", ctx.orgId ?? "", ctx.cognitoSub ?? ""],
    );
    return await fn(client);
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
}

/** Context for a fixture user, optionally inside an organization. */
export const as = (user: keyof typeof USERS, org?: keyof typeof ORGS): Ctx => ({
  userId: USERS[user].id,
  orgId: org ? ORGS[org].id : undefined,
});

/** Runs a statement inside a savepoint and returns the PostgreSQL error (or null). */
export async function attempt(
  db: pg.PoolClient,
  sql: string,
  params: unknown[] = [],
): Promise<{ code?: string; message: string } | null> {
  await db.query("SAVEPOINT attempt");
  try {
    await db.query(sql, params);
    await db.query("RELEASE SAVEPOINT attempt");
    return null;
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT attempt");
    return error as { code?: string; message: string };
  }
}

export async function count(db: pg.PoolClient, sql: string, params: unknown[] = []) {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM (${sql}) q`,
    params,
  );
  return rows[0].n;
}

/**
 * Stage 12.6: the export worker functions (app.claim_report_export, app.expire_report_exports)
 * work across EVERY organization. Test files that call them hold this lock for the whole file,
 * so two such files never take each other's jobs when Vitest runs files in parallel.
 */
export async function acquireExportJobLock(): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: TEST_DB.admin });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('credentialtrack-test:export-jobs'))");
  return () => client.end();
}

/**
 * Stage 15.4: the automation functions (app.automation_*: job runs, delivery and e-mail claims)
 * work across EVERY organization. Test files that call them hold this lock for the whole file, so
 * one file never claims what another file committed when Vitest runs files in parallel.
 */
export async function acquireAutomationLock(): Promise<() => Promise<void>> {
  const client = new pg.Client({ connectionString: TEST_DB.admin });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('credentialtrack-test:automation'))");
  return () => client.end();
}
