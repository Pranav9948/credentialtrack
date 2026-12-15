import { afterEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/integrations/local/webhooks/[publicId]/route";
import {
  INGEST_ROLE,
  ingestRoleGuard,
  localIngestSettings,
  resetLocalIngestForTests,
} from "@/server/integrations/webhooks/local";
import type { Queryable } from "@/server/integrations/webhooks/store";

/** Stage 13.3: the local webhook adapter is off unless explicitly set up, never in production. */
const FAKE = {
  INTEGRATIONS_DRIVER: "fake",
  INTEGRATIONS_FAKE_KMS_KEY: "local-test-fake-kms-key-0123456789abcdef",
  INTEGRATIONS_INGEST_DATABASE_URL: "postgres://ingest@localhost:5432/x",
};

afterEach(() => resetLocalIngestForTests());

describe("local webhook adapter", () => {
  it("is on only with the fake driver, a fake key and an ingest database URL, outside production", () => {
    expect(localIngestSettings({ ...FAKE, NODE_ENV: "development" })).toMatchObject({ ok: true });
    expect(localIngestSettings({ ...FAKE, NODE_ENV: "production" })).toEqual({
      ok: false,
      reason: "production",
    });
    expect(localIngestSettings({ ...FAKE, INTEGRATIONS_DRIVER: "aws" })).toMatchObject({
      ok: false,
    });
    expect(localIngestSettings({ ...FAKE, INTEGRATIONS_DRIVER: undefined })).toMatchObject({
      ok: false,
    });
    expect(localIngestSettings({ ...FAKE, INTEGRATIONS_FAKE_KMS_KEY: "short" })).toMatchObject({
      ok: false,
    });
    expect(localIngestSettings({ ...FAKE, INTEGRATIONS_INGEST_DATABASE_URL: " " })).toEqual({
      ok: false,
      reason: "no_ingest_database_url",
    });
  });

  it("refuses a database connection that is not the ingest role", async () => {
    const queries: string[] = [];
    const asApp: Queryable = {
      async query(text) {
        queries.push(text);
        return { rows: [{ role: "credentialtrack_app" }] as never[] };
      },
    };
    const guarded = ingestRoleGuard(asApp);
    await expect(guarded.query("SELECT 1")).rejects.toThrow("ingest database role");
    expect(queries).toEqual(["SELECT current_user AS role"]); // the real query never ran

    const asIngest: Queryable = {
      async query(text) {
        queries.push(text);
        return { rows: [{ role: INGEST_ROLE }] as never[] };
      },
    };
    const ok = ingestRoleGuard(asIngest);
    await ok.query("SELECT 2");
    await ok.query("SELECT 3");
    expect(queries.slice(1)).toEqual(["SELECT current_user AS role", "SELECT 2", "SELECT 3"]);
  });

  it("the route answers 404 when the adapter is off (the test environment)", async () => {
    const response = await POST(
      new Request("http://localhost/api/integrations/local/webhooks/int_x", {
        method: "POST",
        body: "{}",
      }) as never,
      { params: Promise.resolve({ publicId: "int_x" }) },
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
