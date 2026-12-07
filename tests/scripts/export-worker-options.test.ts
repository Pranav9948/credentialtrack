import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { USAGE, assertLocalSetup, parseWorkerArgs } from "../../scripts/exports/worker-options.mts";
import { TEST_DB, acquireExportJobLock, hasTestDatabase } from "../db/test-db";

/**
 * Stage 12.6: the local export worker process (`npm run exports:worker`) - its options, its
 * refusal to run outside local development, and one real `--once` run against the TEST
 * database with a temporary local storage folder.
 */

describe("parseWorkerArgs", () => {
  it("defaults: keep running, a pass every 5 seconds, with clean-up", () => {
    expect(parseWorkerArgs([])).toEqual({ once: false, intervalSeconds: 5, cleanup: true });
  });

  it("--once, --interval and --no-cleanup", () => {
    expect(parseWorkerArgs(["--once", "--interval=30", "--no-cleanup"])).toEqual({
      once: true,
      intervalSeconds: 30,
      cleanup: false,
    });
  });

  it("refuses unknown options and bad intervals", () => {
    expect(() => parseWorkerArgs(["--deploy"])).toThrow("Unknown option");
    for (const bad of [
      "--interval=0",
      "--interval=301",
      "--interval=1.5",
      "--interval=x",
      "--interval=",
    ]) {
      expect(() => parseWorkerArgs([bad]), bad).toThrow("--interval");
    }
    expect(USAGE).toContain("npm run exports:worker");
  });
});

describe("assertLocalSetup", () => {
  const good = {
    DATABASE_URL: "postgres://app:pw@localhost:5432/db",
    FILE_STORAGE_DRIVER: "local",
  };

  it("accepts a local database with local storage", () => {
    expect(assertLocalSetup(good)).toBe(good.DATABASE_URL);
    for (const host of ["127.0.0.1", "[::1]", "db"]) {
      expect(() =>
        assertLocalSetup({ ...good, DATABASE_URL: `postgresql://a:b@${host}/x` }),
      ).not.toThrow();
    }
  });

  it("refuses production, remote databases, other storage - without echoing the URL", () => {
    const cases: Record<string, string | undefined>[] = [
      { ...good, NODE_ENV: "production" },
      { ...good, DATABASE_URL: "postgres://app:pw@prod.example.rds.amazonaws.com/db" },
      { ...good, DATABASE_URL: "mysql://app:pw@localhost/db" },
      { ...good, DATABASE_URL: "not a url pw" },
      { ...good, DATABASE_URL: undefined },
      { ...good, FILE_STORAGE_DRIVER: "s3" },
      { ...good, FILE_STORAGE_DRIVER: undefined },
    ];
    for (const env of cases) {
      let message = "";
      try {
        assertLocalSetup(env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(env.NODE_ENV ?? env.FILE_STORAGE_DRIVER)).not.toBe("");
      expect(message).not.toContain("pw");
      expect(message).not.toContain("amazonaws");
    }
  });
});

function runWorker(args: string[], env: Record<string, string | undefined>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--conditions=react-server",
        "--experimental-transform-types",
        "--no-warnings",
        "--import",
        "./scripts/lib/register-src-hooks.mjs",
        "scripts/exports/report-export-worker.mts",
        ...args,
      ],
      { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("the local worker process", () => {
  it("refuses a bad option with a usage message (exit 2)", async () => {
    const r = await runWorker(["--bogus"], {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Unknown option");
    expect(r.stderr).toContain("Usage:");
  }, 60_000);

  it.skipIf(!hasTestDatabase)(
    "--once against the test database: starts with the CSV builders, cleans up, stops (exit 0)",
    async () => {
      const release = await acquireExportJobLock(); // its clean-up works across organizations
      const dir = await mkdtemp(path.join(tmpdir(), "ct-export-worker-"));
      try {
        const r = await runWorker(["--once"], {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          NODE_ENV: "test",
          DATABASE_URL: TEST_DB.app,
          FILE_STORAGE_DRIVER: "local",
          FILE_STORAGE_SIGNING_SECRET: "w".repeat(40),
          FILE_STORAGE_LOCAL_DIR: dir,
        });
        expect(r.stderr).toBe("");
        expect(r.code).toBe(0);
        const lines = r.stdout
          .trim()
          .split("\n")
          .map(
            (l) => JSON.parse(l) as { msg: string; builders?: string[]; stoppedBecause?: string },
          );
        expect(lines.map((l) => l.msg)).toEqual([
          "Local export worker started",
          "Export worker run finished",
          // Stage 12.9: the clean-up also forgets download attempts older than the limit window.
          "Export download attempts purged",
          "Export clean-up finished",
          "Local export worker stopped",
        ]);
        // Stage 12.5: the six report builders; Stage 12.8: evidence packs. The process still
        // starts without the web app's variables (the certificate module loads only for a pack).
        expect(lines[0].builders).toEqual([
          "completion",
          "cohorts",
          "learners",
          "hours_summary",
          "hours_entries",
          "certificates",
          "evidence_pack",
        ]);
        expect(lines[1].stoppedBecause).toBe("idle");
        expect(lines[3].stoppedBecause).toBe("done");
        expect(r.stdout).not.toContain(TEST_DB.app!);
      } finally {
        await rm(dir, { recursive: true, force: true });
        await release();
      }
    },
    90_000,
  );
});
