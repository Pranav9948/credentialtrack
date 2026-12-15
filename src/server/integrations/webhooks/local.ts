import "server-only";
import pg from "pg";
import { logger } from "@/server/log/logger";
import { resolveIntegrations } from "../config";
import { resolveEdge, type EdgeSettings } from "../edge/config";
import { FakeKms } from "../kms-fake";
import { createIngestService, type IngestService } from "./ingest";
import { createPgIngestStore, type Queryable } from "./store";

/**
 * LOCAL webhook adapter (Stage 13.3): lets a developer send signed webhooks to
 * POST /api/integrations/local/webhooks/{publicId} without AWS. In AWS the same ingest service
 * runs in the ingest Lambda behind API Gateway (Stage 13.8).
 *
 * On only when ALL of these hold - otherwise the route answers 404:
 *  - not production (NODE_ENV !== "production");
 *  - INTEGRATIONS_DRIVER=fake with a valid INTEGRATIONS_FAKE_KMS_KEY (the fake KMS decrypts);
 *  - INTEGRATIONS_INGEST_DATABASE_URL: a connection AS `credentialtrack_integration_ingest`
 *    (give the role a local password with CT_INTEGRATION_INGEST_DB_PASSWORD + db:bootstrap);
 *  - a valid edge store (Stage 13.4, edge/config.ts): the in-memory fake by default, or
 *    INTEGRATIONS_EDGE_DRIVER=dynamodb.
 * The connection is checked on first use: any other database role is refused, so the web app's
 * own role is never used for ingestion (role separation, design 14.2).
 */
export const INGEST_ROLE = "credentialtrack_integration_ingest";

type Env = Record<string, string | undefined>;

export function localIngestSettings(
  env: Env = process.env,
):
  | { ok: true; databaseUrl: string; fakeKey: string; edge: EdgeSettings }
  | { ok: false; reason: string } {
  if (env.NODE_ENV === "production") return { ok: false, reason: "production" };
  const resolved = resolveIntegrations(env);
  if (resolved.status !== "ready" || resolved.services.driver !== "fake") {
    return { ok: false, reason: "driver_not_fake" };
  }
  const databaseUrl = env.INTEGRATIONS_INGEST_DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) return { ok: false, reason: "no_ingest_database_url" };
  const edge = resolveEdge(env);
  if (edge.status !== "ready") return { ok: false, reason: "edge_misconfigured" };
  return {
    ok: true,
    databaseUrl,
    fakeKey: env.INTEGRATIONS_FAKE_KMS_KEY ?? "",
    edge: edge.settings,
  };
}

/** Wraps a pool so the first query proves we are connected as the ingest role. */
export function ingestRoleGuard(db: Queryable): Queryable {
  let checked: Promise<void> | undefined;
  const check = () =>
    (checked ??= db
      .query<{ role: string }>("SELECT current_user AS role")
      .then(({ rows }) => {
        if (rows[0]?.role !== INGEST_ROLE) {
          throw new Error("The local ingest connection must use the ingest database role");
        }
      })
      .catch((error: unknown) => {
        checked = undefined;
        throw error;
      }));
  return {
    async query(text, params) {
      await check();
      return db.query(text, params);
    },
  };
}

const g = globalThis as { ctLocalIngest?: { service: IngestService } | null };

/** The local ingest service, or null when the local adapter is off. */
export function getLocalIngestService(): IngestService | null {
  if (g.ctLocalIngest !== undefined) return g.ctLocalIngest?.service ?? null;
  const settings = localIngestSettings();
  if (!settings.ok) {
    g.ctLocalIngest = null;
    return null;
  }
  const pool = new pg.Pool({ connectionString: settings.databaseUrl, max: 2 });
  pool.on("error", () => logger.warn("Local ingest database connection error"));
  const store = createPgIngestStore(ingestRoleGuard(pool as unknown as Queryable));
  g.ctLocalIngest = {
    service: createIngestService({
      store,
      decryptor: new FakeKms(settings.fakeKey),
      edge: settings.edge.edge,
      webhookRateLimit: settings.edge.limits.webhook,
    }),
  };
  return g.ctLocalIngest.service;
}

/** Tests: forget the cached adapter. */
export function resetLocalIngestForTests(): void {
  g.ctLocalIngest = undefined;
}
