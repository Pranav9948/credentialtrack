/**
 * The LOCAL assistant reader (Stage 14.3): `npm run assistant:reader`
 *
 * One run of the same code as the reader Lambda, against DATABASE_URL and the local file storage
 * from .env.local: reads every waiting approved material, deletes question log rows older than 90
 * days, then exits. Needs migration 0059. It never talks to AWS.
 *
 * Refuses to run in production, with other storage than the local disk, or against a database that
 * is not on this machine.
 */
import pg from "pg";
import { jsonLogger } from "@/lib/report-exports/worker";
import { isolatedReader } from "@/server/assistant/isolated";
import { materialFileReader } from "@/server/assistant/material-file";
import { createPgReaderStore, readerPoolConfig, runReader } from "@/server/assistant/reader";
import { resolveFileStorage } from "@/server/storage/config";
import { localDatabaseUrl } from "../reminders/local-database.mts";

async function main(): Promise<number> {
  let url;
  try {
    url = localDatabaseUrl(process.env, "assistant reader");
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const files = resolveFileStorage();
  if (files.status !== "ready" || files.storage.driver !== "local") {
    console.error("The local assistant reader needs FILE_STORAGE_DRIVER=local (see .env.example)");
    return 2;
  }
  const pool = new pg.Pool(readerPoolConfig(url));
  pool.on("error", () => {});
  try {
    const summary = await runReader({
      store: createPgReaderStore(pool),
      readFile: materialFileReader(files.storage),
      readPieces: isolatedReader({
        entry: new URL("../../src/server/assistant/read-thread.ts", import.meta.url),
      }),
      log: jsonLogger(),
    });
    return summary.stopped === "error" ? 1 : 0;
  } finally {
    await pool.end();
  }
}

process.exitCode = await main();
