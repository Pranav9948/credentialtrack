import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * Stage 6.1 against REAL database errors: a genuine Drizzle error raised by PostgreSQL (as the
 * restricted app role) is translated centrally, and neither the HTTP error body nor the log
 * line contains SQL, query parameters or row values.
 */
describe.skipIf(!hasTestDatabase)("real database errors are translated and logged safely", () => {
  let errors: typeof import("@/server/errors");
  let log: typeof import("@/server/log/logger");
  let ctx: typeof import("@/server/db/context");
  let schema: typeof import("@/server/db/schema");
  let client: typeof import("@/server/db/client");

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    errors = await import("@/server/errors");
    log = await import("@/server/log/logger");
    ctx = await import("@/server/db/context");
    schema = await import("@/server/db/schema");
    client = await import("@/server/db/client");
  });

  afterAll(async () => {
    await client.getDb().$client.end();
  });

  /** Runs a query that PostgreSQL refuses and returns the real thrown error. */
  async function realError(run: () => Promise<unknown>): Promise<unknown> {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error("expected the database to refuse");
  }

  it("a unique violation (duplicate slug) -> 409, with no SQL or values anywhere", async () => {
    const slug = "northwind"; // already taken by the fixtures
    const secretLookingName = `Private name ${randomUUID()}`;
    const error = await realError(() =>
      ctx.withDbContext({ userId: USERS.nina.id }, (tx) =>
        tx
          .insert(schema.organizations)
          .values({ slug, name: secretLookingName, createdByUserId: USERS.nina.id }),
      ),
    );

    expect(errors.databaseError(error)).toMatchObject({
      code: "23505",
      constraint: "organizations_slug_key",
    });

    const { status, body } = errors.toErrorResponse(error, "req-db-123");
    expect(status).toBe(409);
    expect(body.error).toEqual({
      code: "CONFLICT",
      message: "That already exists.",
      requestId: "req-db-123",
    });

    const { text, lines } = await log.captureLogs(() =>
      log.logger.error({ err: error }, "Insert failed"),
    );
    expect(lines[0].err).toEqual(
      expect.objectContaining({ dbCode: "23505", constraint: "organizations_slug_key" }),
    );
    for (const leak of ["insert into", "params", secretLookingName, USERS.nina.id]) {
      expect(text).not.toContain(leak);
      expect(JSON.stringify(body)).not.toContain(leak);
    }
  });

  it("an RLS refusal -> 403 without naming the table or policy", async () => {
    const error = await realError(() =>
      ctx.withDbContext({}, (tx) =>
        tx
          .insert(schema.memberships)
          .values({ organizationId: randomUUID(), userId: USERS.nina.id, role: "owner" }),
      ),
    );
    expect(errors.databaseError(error)?.code).toBe("42501");
    const { status, body } = errors.toErrorResponse(error, "req-db-456");
    expect(status).toBe(403);
    expect(JSON.stringify(body)).not.toMatch(/row-level|memberships|policy|insert/i);
  });

  it("an invalid value (bad UUID) -> 400", async () => {
    const error = await realError(() =>
      ctx.withDbContext({ userId: USERS.nina.id }, (tx) =>
        tx.execute(sql`SELECT ${"not-a-uuid"}::uuid`),
      ),
    );
    expect(errors.toErrorResponse(error, "req-db-789").status).toBe(400);
  });
});
