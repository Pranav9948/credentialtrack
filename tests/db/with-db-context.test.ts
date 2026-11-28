import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORGS, TEST_DB, USERS, hasTestDatabase } from "./test-db";

/**
 * The application helper (src/server/db/context.ts) against the real test database,
 * connected as the restricted app role - exactly how the app will query tenant data.
 */
describe.skipIf(!hasTestDatabase)("withDbContext (Drizzle, app role)", () => {
  let mod: typeof import("@/server/db/context");
  let schema: typeof import("@/server/db/schema");
  let client: typeof import("@/server/db/client");

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    mod = await import("@/server/db/context");
    schema = await import("@/server/db/schema");
    client = await import("@/server/db/client");
  });

  afterAll(async () => {
    await client?.getDb().$client.end();
  });

  it("returns tenant rows with context + explicit organization filter", async () => {
    const rows = await mod.withDbContext(
      { userId: USERS.priya.id, organizationId: ORGS.northwind.id },
      (tx) =>
        tx
          .select({ userId: schema.memberships.userId, role: schema.memberships.role })
          .from(schema.memberships)
          .where(eq(schema.memberships.organizationId, ORGS.northwind.id)),
    );
    expect(rows).toHaveLength(3);
  });

  it("returns nothing for another tenant even when asked explicitly", async () => {
    const rows = await mod.withDbContext(
      { userId: USERS.priya.id, organizationId: ORGS.northwind.id },
      (tx) =>
        tx
          .select()
          .from(schema.memberships)
          .where(and(eq(schema.memberships.organizationId, ORGS.acme.id))),
    );
    expect(rows).toHaveLength(0);
  });

  it("returns nothing without context (fails closed)", async () => {
    const rows = await mod.withDbContext({}, (tx) => tx.select().from(schema.memberships));
    expect(rows).toHaveLength(0);
  });

  it("rejects malformed ids before touching the database", async () => {
    await expect(mod.withDbContext({ userId: "1 OR 1=1" }, async () => "never")).rejects.toThrow(
      /Invalid userId/,
    );
  });
});
