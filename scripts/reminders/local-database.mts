const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "db"]);

/**
 * DATABASE_URL, if this is a local development setup. Otherwise an error whose text never contains
 * the URL or its password. Tested in tests/reminders/reminder-worker.test.ts.
 */
export function localDatabaseUrl(
  env: Record<string, string | undefined>,
  job = "reminder job",
): string {
  if (env.NODE_ENV === "production") {
    throw new Error(`The local ${job} does not run with NODE_ENV=production`);
  }
  const url = env.DATABASE_URL?.trim() ?? "";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("DATABASE_URL is missing or not a valid postgres:// URL");
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) {
    throw new Error("DATABASE_URL must be a postgres:// URL");
  }
  if (!LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`The local ${job} only connects to a database on this machine`);
  }
  return url;
}
