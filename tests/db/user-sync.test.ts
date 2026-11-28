import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORGS, TEST_DB, asApp, attempt, hasTestDatabase } from "./test-db";

/**
 * User synchronization at sign-in (Step 5.3), against the real test database as the
 * restricted app role. Synthetic identities only; every test uses fresh Cognito subs.
 */
describe.skipIf(!hasTestDatabase)("syncUserFromCognito (app role, real database)", () => {
  let sync: typeof import("@/server/users/sync");
  let schema: typeof import("@/server/db/schema");
  let db: typeof import("@/server/db/context");
  let client: typeof import("@/server/db/client");
  let admin: pg.Client;

  const run = randomUUID().slice(0, 8);
  const newSub = (label: string) => `sync-test-${run}-${label}`;
  const email = (label: string) => `${label}.${run}@sync.example`;

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB.app;
    sync = await import("@/server/users/sync");
    schema = await import("@/server/db/schema");
    db = await import("@/server/db/context");
    client = await import("@/server/db/client");
    admin = new pg.Client({ connectionString: TEST_DB.admin });
    await admin.connect();
  });

  afterAll(async () => {
    await admin.query("DELETE FROM invitations WHERE email::text LIKE $1", [
      `%.${run}@sync.example`,
    ]);
    await admin.query("DELETE FROM users WHERE cognito_sub LIKE $1", [`sync-test-${run}-%`]);
    await admin.end();
    await client.getDb().$client.end();
  });

  /** Reads the stored row directly (superuser), to check what the app wrote. */
  const stored = async (sub: string) =>
    (await admin.query("SELECT * FROM users WHERE cognito_sub = $1", [sub])).rows;

  it("first sign-in creates the user (verified email, name, never Platform Admin)", async () => {
    const sub = newSub("first");
    const { id } = await sync.syncUserFromCognito({
      sub,
      email: email("first"),
      email_verified: true,
      name: "Test First",
    });

    const rows = await stored(sub);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id,
      cognito_sub: sub,
      email: email("first"),
      name: "Test First",
      is_platform_admin: false,
    });
    expect(rows[0].last_sign_in_at).toBeInstanceOf(Date);
  });

  it("repeat sign-in updates the same row (same id, new name, newer sign-in time)", async () => {
    const sub = newSub("repeat");
    const first = await sync.syncUserFromCognito({
      sub,
      email: email("repeat"),
      email_verified: true,
      name: "Before",
    });
    const before = (await stored(sub))[0].last_sign_in_at as Date;

    const second = await sync.syncUserFromCognito({
      sub,
      email: email("repeat"),
      email_verified: true,
      name: "After",
    });

    expect(second.id).toBe(first.id);
    const rows = await stored(sub);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("After");
    expect((rows[0].last_sign_in_at as Date).getTime()).toBeGreaterThanOrEqual(before.getTime());
  });

  it("a changed VERIFIED email replaces the old one; invitations follow the new email", async () => {
    const sub = newSub("changed");
    const { id } = await sync.syncUserFromCognito({
      sub,
      email: email("old"),
      email_verified: true,
      name: "C",
    });
    await admin.query(
      `INSERT INTO invitations (organization_id, email, role, expires_at) VALUES
       ($1, $2, 'learner', now() + interval '1 day'), ($3, $4, 'learner', now() + interval '1 day')`,
      [ORGS.acme.id, email("old"), ORGS.northwind.id, email("new")],
    );

    await sync.syncUserFromCognito({ sub, email: email("new"), email_verified: true, name: "C" });

    expect((await stored(sub))[0]).toMatchObject({ id, email: email("new") });
    await asApp({ userId: id }, async (conn) => {
      const { rows } = await conn.query("SELECT organization_id FROM invitations");
      expect(rows.map((r) => r.organization_id)).toEqual([ORGS.northwind.id]); // new email only
    });
  });

  it("an UNVERIFIED email is not stored, and cannot be used to accept invitations", async () => {
    const sub = newSub("unverified");
    await admin.query(
      "INSERT INTO invitations (organization_id, email, role, expires_at) VALUES ($1, $2, 'assessor', now() + interval '1 day')",
      [ORGS.northwind.id, email("unverified")],
    );

    const { id } = await sync.syncUserFromCognito({
      sub,
      email: email("unverified"),
      email_verified: false,
      name: "U",
    });

    expect((await stored(sub))[0].email).toBeNull();
    await asApp({ userId: id, orgId: ORGS.northwind.id }, async (conn) => {
      expect((await conn.query("SELECT * FROM invitations")).rowCount).toBe(0);
      const err = await attempt(
        conn,
        "INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'assessor')",
        [ORGS.northwind.id, id],
      );
      expect(err?.code).toBe("42501");
    });
  });

  it("a previously verified email is cleared if Cognito now reports it unverified", async () => {
    const sub = newSub("downgrade");
    await sync.syncUserFromCognito({
      sub,
      email: email("downgrade"),
      email_verified: true,
      name: "D",
    });
    await sync.syncUserFromCognito({
      sub,
      email: email("downgrade"),
      email_verified: false,
      name: "D",
    });
    expect((await stored(sub))[0].email).toBeNull();
  });

  it.each([
    ["the string 'true'", "true"],
    ["missing", undefined],
    ["1", 1],
  ])("email_verified %s is treated as unverified", async (_label, value) => {
    const sub = newSub(`flag-${String(value)}`);
    await sync.syncUserFromCognito({ sub, email: email("flag"), email_verified: value, name: "F" });
    expect((await stored(sub))[0].email).toBeNull();
  });

  it("never links accounts by email: two subs with the same email stay two users", async () => {
    const shared = email("shared");
    const a = await sync.syncUserFromCognito({
      sub: newSub("a"),
      email: shared,
      email_verified: true,
      name: "A",
    });
    const b = await sync.syncUserFromCognito({
      sub: newSub("b"),
      email: shared,
      email_verified: true,
      name: "B",
    });
    expect(a.id).not.toBe(b.id);
  });

  describe("Platform Admin flag is protected", () => {
    it("sign-in ignores any admin-looking fields in the identity", async () => {
      const sub = newSub("sneaky");
      const identity = {
        sub,
        email: email("sneaky"),
        email_verified: true,
        name: "S",
        is_platform_admin: true,
        isPlatformAdmin: true,
        "custom:role": "platform_admin",
      };
      await sync.syncUserFromCognito(identity);
      await sync.syncUserFromCognito(identity); // also via the update path
      expect((await stored(sub))[0].is_platform_admin).toBe(false);
    });

    it("sign-in does not remove an existing Platform Admin flag", async () => {
      const sub = newSub("admin");
      await admin.query(
        "INSERT INTO users (cognito_sub, email, name, is_platform_admin) VALUES ($1, $2, 'P', true)",
        [sub, email("admin")],
      );
      await sync.syncUserFromCognito({
        sub,
        email: email("admin"),
        email_verified: true,
        name: "P2",
      });
      expect((await stored(sub))[0]).toMatchObject({ is_platform_admin: true, name: "P2" });
    });

    it("the app role cannot set the flag even when it tries directly", async () => {
      const sub = newSub("direct");
      await sync.syncUserFromCognito({
        sub,
        email: email("direct"),
        email_verified: true,
        name: "D",
      });
      await expect(
        db.withDbContext({ cognitoSub: sub }, (tx) =>
          tx
            .update(schema.users)
            .set({ isPlatformAdmin: true })
            .where(eq(schema.users.cognitoSub, sub)),
        ),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      await expect(
        db.withDbContext({ cognitoSub: newSub("direct-insert") }, (tx) =>
          tx.insert(schema.users).values({
            cognitoSub: newSub("direct-insert"),
            email: email("direct-insert"),
            name: "X",
            isPlatformAdmin: true,
          }),
        ),
      ).rejects.toMatchObject({ cause: { code: "42501" } });
      expect((await stored(sub))[0].is_platform_admin).toBe(false);
    });
  });

  it("profile name updates change only the signed-in user's own row", async () => {
    const mine = newSub("mine");
    const other = newSub("other");
    await sync.syncUserFromCognito({
      sub: mine,
      email: email("mine"),
      email_verified: true,
      name: "Mine",
    });
    await sync.syncUserFromCognito({
      sub: other,
      email: email("other"),
      email_verified: true,
      name: "Other",
    });

    await sync.updateUserNameInDb(mine, "Mine Renamed");

    expect((await stored(mine))[0].name).toBe("Mine Renamed");
    expect((await stored(other))[0].name).toBe("Other");
  });

  it("rejects an invalid subject before touching the database", async () => {
    await expect(sync.syncUserFromCognito({ sub: "" })).rejects.toThrow(/Invalid Cognito subject/);
    await expect(sync.syncUserFromCognito({ sub: "x".repeat(129) })).rejects.toThrow(
      /Invalid Cognito subject/,
    );
  });
});
