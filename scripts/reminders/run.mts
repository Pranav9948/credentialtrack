/**
 * The LOCAL reminder job (Stage 15): `npm run reminders`
 *
 * One run of the same code as the reminder Lambda, against DATABASE_URL from .env.local: creates
 * every due in-app reminder for ALL organizations in that database, then exits. Running it again
 * creates nothing twice. Needs migration 0058.
 *
 * Refuses to run in production or against a database that is not on this machine.
 */
import pg from "pg";
import { jsonLogger } from "@/lib/report-exports/worker";
import { createPgReminderStore, reminderPoolConfig, runReminders } from "@/server/reminders/worker";
import { localDatabaseUrl } from "./local-database.mts";

async function main(): Promise<number> {
  let url;
  try {
    url = localDatabaseUrl(process.env);
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const pool = new pg.Pool(reminderPoolConfig(url));
  pool.on("error", () => {});
  try {
    const summary = await runReminders({ store: createPgReminderStore(pool), log: jsonLogger() });
    return summary.stopped === "error" ? 1 : 0;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
