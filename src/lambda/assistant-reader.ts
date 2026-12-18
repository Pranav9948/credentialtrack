import pg from "pg";
import { isolatedReader, serveIsolatedReading } from "@/server/assistant/isolated";
import { materialFileReader } from "@/server/assistant/material-file";
import {
  createPgReaderStore,
  readerPoolConfig,
  runReader,
  type ReaderLogger,
  type ReaderSummary,
} from "@/server/assistant/reader";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { logger } from "@/server/log/logger";
import type { S3Operations } from "@/server/storage/s3";
import {
  AwsConfigError,
  loadDatabasePassword,
  s3StorageFromEnv,
  type SecretReader,
} from "./aws-runtime";

/**
 * The reading Lambda of the assistant (Stage 14.3): the SOURCE for a later deployment. Nothing here
 * is deployed or scheduled yet (14.9). A schedule will start it; the event is ignored. Runs at
 * the same moment, late or repeated runs are harmless (src/server/assistant/reader.ts).
 *
 * Settings: DATABASE_URL (the application role, without a password), DB_SECRET_ARN (its password),
 * FILE_STORAGE_S3_BUCKET. It never talks to Bedrock.
 *
 * A run that could not do its work ends with an error with a fixed text, so that AWS counts it as
 * failed. AWS writes a thrown error to the log, so the original one never leaves.
 */
type Env = Record<string, string | undefined>;
type Parts = Omit<Parameters<typeof runReader>[0], "log">;

/** Time kept free at the end: saving one text and the last report to the database. */
export const END_MARGIN_MS = 140_000;
const DEFAULT_BUDGET_MS = 240_000;

export function createAssistantReaderHandler(deps: {
  getParts: () => Promise<Parts>;
  log: ReaderLogger;
}) {
  return async (
    _event?: unknown,
    context?: { getRemainingTimeInMillis?: () => number },
  ): Promise<ReaderSummary> => {
    let parts: Parts;
    try {
      parts = await deps.getParts();
    } catch (error) {
      deps.log.error(
        error instanceof AwsConfigError
          ? { code: error.code }
          : { code: "startup_failed", ...safeErrorInfo(error) },
        "The assistant reader cannot start",
      );
      throw new Error("The assistant reader cannot start");
    }
    const left = context?.getRemainingTimeInMillis?.() ?? DEFAULT_BUDGET_MS + END_MARGIN_MS;
    const summary = await runReader(
      { ...parts, log: deps.log },
      { budgetMs: Math.max(0, left - END_MARGIN_MS) },
    );
    if (summary.stopped === "error") throw new Error("The assistant reader failed");
    return summary;
  };
}

/** What the start needs from AWS and the database; replaced by simulations in the tests. */
export interface ReaderStartDeps {
  secrets?: SecretReader;
  s3?: S3Operations;
  makePool?: (config: pg.PoolConfig) => Pick<pg.Pool, "query" | "on">;
  /** The program of the reading thread. Default: this bundle (one file). */
  entry?: string | URL;
}

/**
 * Checks every setting BEFORE anything is asked from AWS, then reads the database password from
 * Secrets Manager (once) and builds the S3 storage. Errors name a setting, never a value.
 */
export async function startReaderParts(env: Env, deps: ReaderStartDeps = {}): Promise<Parts> {
  if (!env.DATABASE_URL) throw new AwsConfigError("DATABASE_URL", "DATABASE_URL is not set");
  if (/:\/\/[^/@]*:[^/@]*@/.test(env.DATABASE_URL)) {
    // The password comes from Secrets Manager only, never from the function configuration.
    throw new AwsConfigError("DATABASE_URL", "DATABASE_URL must not contain a password");
  }
  const storage = s3StorageFromEnv(env, deps.s3);
  await loadDatabasePassword(env, deps.secrets);
  const pool = (deps.makePool ?? ((config) => new pg.Pool(config)))(
    readerPoolConfig(env.DATABASE_URL),
  );
  pool.on("error", () => {}); // a dropped idle connection must not crash the container
  return {
    store: createPgReaderStore(pool),
    readFile: materialFileReader(storage),
    // The bundle is one file: the same file is also the program of the reading thread.
    readPieces: isolatedReader({ entry: deps.entry ?? __filename }),
  };
}

/** Once per container. A failed start is tried again on the next run. */
let shared: Promise<Parts> | undefined;
const getParts = () =>
  (shared ??= startReaderParts(process.env).catch((error: unknown) => {
    shared = undefined;
    throw error;
  }));

export const handler = createAssistantReaderHandler({
  getParts,
  log: logger.child({ component: "assistant-reader" }),
});

serveIsolatedReading(); // only in the reading thread
