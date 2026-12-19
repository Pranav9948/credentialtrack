/**
 * The LOCAL Automation API gateway (Stage 15.2): `npm run automation:gateway`
 *
 * Serves, on 127.0.0.1 only, a local token endpoint and the five /automation/v1/* routes for the
 * local n8n (src/server/automation/local-gateway.ts). Settings come from .env.automation.local
 * (git-ignored; template: .env.automation.local.example):
 *
 *   AUTOMATION_LOCAL_CLIENT_ID       the local automation client (n8n's OAuth2 credential)
 *   AUTOMATION_LOCAL_CLIENT_SECRET   its secret (>= 32 characters)
 *   AUTOMATION_LOCAL_DATABASE_URL    a LOCAL database connection whose current_user is
 *                                    credentialtrack_automation (the store refuses any other role);
 *                                    the database must have migration 0060
 *   AUTOMATION_LOCAL_PORT            optional, default 4010
 *   INTEGRATIONS_FAKE_KMS_KEY        optional: signs outgoing webhooks with the fake KMS
 *
 * Refuses NODE_ENV=production and databases that are not on this machine. Never prints secrets,
 * tokens or the database URL.
 */
import { createServer } from "node:http";
import pg from "pg";
import { automationEmail, automationKms, createAutomationHandler } from "@/lambda/automation-api";
import { createLocalGateway } from "@/server/automation/local-gateway";
import { createAutomationService } from "@/server/automation/service";
import { createPgAutomationStore, type AutomationPool } from "@/server/automation/store";
import { resolveEdge } from "@/server/integrations/edge/config";
import { localDatabaseUrl } from "../reminders/local-database.mts";

const HOST = "127.0.0.1";

async function main(): Promise<number> {
  const env = process.env;
  if (env.NODE_ENV === "production") {
    console.error("The local Automation API gateway does not run with NODE_ENV=production");
    return 2;
  }
  let databaseUrl: string;
  try {
    databaseUrl = localDatabaseUrl(
      { DATABASE_URL: env.AUTOMATION_LOCAL_DATABASE_URL },
      "Automation API gateway",
    );
  } catch (error) {
    console.error(
      (error as Error).message.replace("DATABASE_URL", "AUTOMATION_LOCAL_DATABASE_URL"),
    );
    return 2;
  }
  const port = Number(env.AUTOMATION_LOCAL_PORT ?? "4010");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    console.error("AUTOMATION_LOCAL_PORT must be a port number from 1024 to 65535");
    return 2;
  }
  const clientId = env.AUTOMATION_LOCAL_CLIENT_ID?.trim() ?? "";
  const edge = resolveEdge({ ...env, INTEGRATIONS_EDGE_DRIVER: "fake" });
  if (edge.status !== "ready") {
    console.error("The edge settings are not valid");
    return 2;
  }

  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    application_name: "credentialtrack-automation-local-gateway",
    idle_in_transaction_session_timeout: 15_000,
    query_timeout: 27_000,
  });
  pool.on("error", () => {});
  let gateway;
  try {
    const service = createAutomationService({
      store: createPgAutomationStore(pool as unknown as AutomationPool),
      edge: edge.settings.edge,
      automationClientId: clientId,
      kms: automationKms(env),
      email: automationEmail(env),
    });
    gateway = await createLocalGateway({
      settings: {
        clientId,
        clientSecret: env.AUTOMATION_LOCAL_CLIENT_SECRET ?? "",
        issuer: `http://localhost:${port}/local-cognito`,
      },
      handler: createAutomationHandler(async () => service),
    });
  } catch (error) {
    console.error(`Cannot start: ${(error as Error).message}`);
    await pool.end();
    return 2;
  }

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= 65 * 1024) chunks.push(c);
    });
    req.on("end", async () => {
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k] = Array.isArray(v) ? v.join(",") : v;
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      try {
        const answer = await gateway.handle({
          method: req.method ?? "GET",
          path: url.pathname,
          headers,
          body: size > 64 * 1024 ? Buffer.alloc(64 * 1024 + 1) : Buffer.concat(chunks),
        });
        res.writeHead(answer.status, answer.headers).end(answer.body);
      } catch {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Internal Server Error" }));
      }
      // Route and status only: never headers, bodies or tokens.
      console.log(
        JSON.stringify({
          time: new Date().toISOString(),
          method: req.method,
          path: url.pathname,
          status: res.statusCode,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(port, HOST, resolve));
  console.log(`Local Automation API gateway on http://${HOST}:${port} (Ctrl+C to stop)`);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  server.close();
  await pool.end();
  return 0;
}

process.exitCode = await main();
