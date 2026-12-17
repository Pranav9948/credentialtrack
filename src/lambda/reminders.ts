import pg from "pg";
import { safeErrorInfo } from "@/server/integrations/api/errors";
import { logger } from "@/server/log/logger";
import {
  DEFAULT_BUDGET_MS,
  createPgReminderStore,
  reminderPoolConfig,
  runReminders,
  type ReminderLogger,
  type ReminderStore,
  type ReminderSummary,
} from "@/server/reminders/worker";
import { AwsConfigError, loadDatabasePassword } from "./aws-runtime";

/**
 * The reminder Lambda (Stage 15). EventBridge starts it every 6 hours; the event is ignored.
 * Running it more often, twice at once or late is harmless (src/server/reminders/worker.ts).
 *
 * Settings: DATABASE_URL (the application role, without a password), DB_SECRET_ARN (its password).
 *
 * A run that could not do its work ends with an error with a fixed text, so that AWS counts it as
 * failed. AWS writes a thrown error to the log, so the original one never leaves.
 */
type Env = Record<string, string | undefined>;

/** Time kept free at the end for the last call (PostgreSQL stops it after 60 seconds). */
export const END_MARGIN_MS = 75_000;

export function createReminderHandler(deps: {
  getStore: () => Promise<ReminderStore>;
  log: ReminderLogger;
}) {
  return async (
    _event?: unknown,
    context?: { getRemainingTimeInMillis?: () => number },
  ): Promise<ReminderSummary> => {
    let store: ReminderStore;
    try {
      store = await deps.getStore();
    } catch (error) {
      deps.log.error(
        error instanceof AwsConfigError
          ? { code: error.code }
          : { code: "startup_failed", ...safeErrorInfo(error) },
        "The reminder job cannot start",
      );
      throw new Error("The reminder job cannot start");
    }
    const left = context?.getRemainingTimeInMillis?.() ?? DEFAULT_BUDGET_MS + END_MARGIN_MS;
    const summary = await runReminders(
      { store, log: deps.log },
      { budgetMs: Math.max(0, Math.min(DEFAULT_BUDGET_MS, left - END_MARGIN_MS)) },
    );
    if (summary.stopped === "error") throw new Error("The reminder job failed");
    return summary;
  };
}

async function startStore(env: Env) {
  if (!env.DATABASE_URL) throw new AwsConfigError("DATABASE_URL", "DATABASE_URL is not set");
  await loadDatabasePassword(env);
  const pool = new pg.Pool(reminderPoolConfig(env.DATABASE_URL));
  pool.on("error", () => {}); // a dropped idle connection must not crash the container
  return createPgReminderStore(pool);
}

/** One store per container. A failed start is tried again on the next run. */
let shared: ReturnType<typeof startStore> | undefined;
const getStore = () =>
  (shared ??= startStore(process.env).catch((error: unknown) => {
    shared = undefined;
    throw error;
  }));

export const handler = createReminderHandler({
  getStore,
  log: logger.child({ component: "reminders" }),
});
