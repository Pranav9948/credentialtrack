import { describe, expect, it, vi } from "vitest";
import type pg from "pg";
import {
  END_MARGIN_MS,
  createAssistantReaderHandler,
  handler,
  startReaderParts,
} from "@/lambda/assistant-reader";
import { AwsConfigError } from "@/lambda/aws-runtime";
import { ReadError } from "@/server/assistant/extract";
import { readPieces } from "@/server/assistant/isolated";
import type { S3Operations } from "@/server/storage/s3";
import type { ReadJob, ReaderStore } from "@/server/assistant/reader";
import { localDatabaseUrl } from "../../scripts/reminders/local-database.mts";

/** Stage 14.3: the Lambda around the reader. Nothing here talks to AWS. */
function setup(over: Partial<ReaderStore> = {}) {
  const store: ReaderStore = {
    claim: vi.fn(async () => null),
    complete: async () => true,
    fail: async () => "failed",
    purgeRequests: async () => 2,
    ...over,
  };
  const lines: unknown[] = [];
  const write = (...args: unknown[]) => void lines.push(args);
  return {
    store,
    parts: { store, readPieces, readFile: async () => new Uint8Array(0) },
    log: { info: write, warn: write, error: write },
    text: () => JSON.stringify(lines),
  };
}

describe("assistant reader Lambda", () => {
  it("returns the counts", async () => {
    const t = setup();
    const run = createAssistantReaderHandler({ getParts: async () => t.parts, log: t.log });
    expect(await run()).toMatchObject({ stopped: "done", purged: 2, ready: 0 });
  });
  it("takes no file when the time left is too short for one", async () => {
    const t = setup();
    const run = createAssistantReaderHandler({ getParts: async () => t.parts, log: t.log });
    const context = { getRemainingTimeInMillis: () => END_MARGIN_MS + 60_000 };
    expect(await run({}, context)).toMatchObject({ stopped: "budget", purged: 2 });
    expect(t.store.claim).not.toHaveBeenCalled();
  });
  it("a failed run and a failed start end with fixed texts", async () => {
    const hidden = "postgres://app:hidden@db.example.com/x";
    const t = setup({ claim: () => Promise.reject(new Error(hidden)) });
    const run = createAssistantReaderHandler({ getParts: async () => t.parts, log: t.log });
    await expect(run()).rejects.toThrow(/^The assistant reader failed$/);
    for (const error of [new AwsConfigError("DB_SECRET_ARN", hidden), new Error(hidden)]) {
      const start = createAssistantReaderHandler({
        getParts: () => Promise.reject(error),
        log: t.log,
      });
      await expect(start()).rejects.toThrow(/^The assistant reader cannot start$/);
    }
    expect(t.text()).toContain("DB_SECRET_ARN");
    expect(t.text()).not.toMatch(/hidden|example/);
  });
  it("the real handler needs its settings, before it asks AWS for anything", async () => {
    for (const env of [
      { DATABASE_URL: "", FILE_STORAGE_S3_BUCKET: "" },
      { DATABASE_URL: "postgres://app@localhost/x", FILE_STORAGE_S3_BUCKET: "" },
    ]) {
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      await expect(handler()).rejects.toThrow("The assistant reader cannot start");
    }
    vi.unstubAllEnvs();
  });
  it("the local command names itself when it refuses", () => {
    const url = { DATABASE_URL: "postgres://app:hidden@db.example.com/x" };
    expect(() => localDatabaseUrl(url, "assistant reader")).toThrow(
      "The local assistant reader only connects to a database on this machine",
    );
  });
});

/** Stage 14.7: the start of the reader Lambda with simulated Secrets Manager, S3 and database. */
describe("assistant reader Lambda start, simulated AWS", () => {
  const ARN = "arn:aws:secretsmanager:ap-southeast-2:000000000000:secret:ct-app-db-AbCdEf";
  const SECRET = "synthetic-db-password-1234";
  const ENV = {
    DATABASE_URL: "postgres://credentialtrack_app@db.internal:5432/credentialtrack",
    DB_SECRET_ARN: ARN,
    FILE_STORAGE_S3_BUCKET: "ct-files-test",
    AWS_REGION: "ap-southeast-2",
  };
  function aws(over: { secret?: () => Promise<string>; range?: () => Promise<Uint8Array> } = {}) {
    const secrets = { read: vi.fn(over.secret ?? (async () => SECRET)) };
    const getObjectRange = vi.fn<
      (input: {
        bucket: string;
        objectName: string;
        start: number;
        endInclusive: number;
      }) => Promise<Uint8Array>
    >(over.range ?? (async () => new Uint8Array([1, 2, 3, 4])));
    const s3 = { getObjectRange } as unknown as S3Operations;
    const query = vi.fn(async () => ({ rows: [] }));
    const pool = { query, on: vi.fn() };
    const makePool = vi.fn<(config: pg.PoolConfig) => never>(() => pool as never);
    return { secrets, getObjectRange, s3, makePool, query, deps: { secrets, s3, makePool } };
  }

  it("reads the password once from Secrets Manager and builds S3 storage and a database pool", async () => {
    const a = aws();
    const env: Record<string, string | undefined> = { ...ENV };
    const parts = await startReaderParts(env, a.deps);
    expect(a.secrets.read).toHaveBeenCalledWith(ARN);
    expect(env.PGPASSWORD).toBe(SECRET);
    const config = a.makePool.mock.calls[0][0];
    expect(config).toMatchObject({ connectionString: ENV.DATABASE_URL, max: 1 });
    expect(JSON.stringify(config)).not.toContain(SECRET);

    const job = {
      storageKey: "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      sizeBytes: 4,
      mimeType: "application/pdf",
    } as ReadJob;
    expect(await parts.readFile(job, new AbortController().signal)).toEqual(
      new Uint8Array([1, 2, 3, 4]),
    );
    expect(a.getObjectRange).toHaveBeenCalledWith(
      expect.objectContaining({ bucket: "ct-files-test", start: 0, endInclusive: 4 }),
    );
    // The object name in S3 is a hash in the files area, never the key itself.
    expect(a.getObjectRange.mock.calls[0][0].objectName).toMatch(/^files\/[0-9a-f]{64}$/);

    // A second start with the password already present asks Secrets Manager nothing.
    await startReaderParts(env, a.deps);
    expect(a.secrets.read).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["DATABASE_URL", { DATABASE_URL: "" }],
    ["DATABASE_URL", { DATABASE_URL: "postgres://credentialtrack_app:inline-pass@db/x" }],
    ["FILE_STORAGE_S3_BUCKET", { FILE_STORAGE_S3_BUCKET: "" }],
    ["FILE_STORAGE_S3_BUCKET", { FILE_STORAGE_S3_BUCKET: "Bad_Bucket" }],
    ["AWS_REGION", { AWS_REGION: "" }],
    ["DB_SECRET_ARN", { DB_SECRET_ARN: "not-an-arn" }],
  ])("refuses a wrong %s before it asks AWS for anything", async (code, over) => {
    const a = aws();
    const error = await startReaderParts({ ...ENV, ...over }, a.deps).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AwsConfigError);
    expect(error).toMatchObject({ code });
    expect((error as Error).message).not.toMatch(/inline-pass|Bad_Bucket|not-an-arn/);
    expect(a.secrets.read).not.toHaveBeenCalled();
    expect(a.makePool).not.toHaveBeenCalled();
  });
  it("a missing secret, a failed Secrets Manager or S3 call never shows a value in the log", async () => {
    const t = setup();
    for (const secret of [
      async () => "",
      async (): Promise<string> => {
        throw Object.assign(new Error(`AccessDenied for ${ARN} ${SECRET}`), {
          name: "AccessDeniedException",
        });
      },
    ]) {
      // The real reader of aws-runtime.ts refuses an empty value; here the same rule.
      const read = async () => {
        const value = await secret();
        if (!value) throw new Error("The database secret has no value");
        return value;
      };
      const a = aws({ secret: read });
      const env: Record<string, string | undefined> = { ...ENV };
      const run = createAssistantReaderHandler({
        getParts: () => startReaderParts(env, a.deps),
        log: t.log,
      });
      await expect(run()).rejects.toThrow(/^The assistant reader cannot start$/);
      expect(env.PGPASSWORD).toBeUndefined();
      expect(a.makePool).not.toHaveBeenCalled();
    }
    const a = aws({
      range: async () => {
        throw Object.assign(
          new Error(
            `NoSuchKey 11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222 ${SECRET}`,
          ),
          { name: "NoSuchKey" },
        );
      },
    });
    const parts = await startReaderParts({ ...ENV }, a.deps);
    const job = {
      storageKey: "11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      sizeBytes: 4,
      mimeType: "application/pdf",
    } as ReadJob;
    // Not a ReadError: the reader keeps the material waiting and tries again later.
    await expect(parts.readFile(job, new AbortController().signal)).rejects.not.toBeInstanceOf(
      ReadError,
    );
    expect(t.text()).not.toMatch(new RegExp(`${SECRET}|${ARN}|22222222-2222`));
  });
  it("loads no file that the database says is too large or of another kind", async () => {
    const a = aws();
    const parts = await startReaderParts({ ...ENV }, a.deps);
    const signal = new AbortController().signal;
    for (const job of [
      { storageKey: "k", sizeBytes: 4, mimeType: "video/mp4" } as ReadJob,
      { storageKey: "k", sizeBytes: 10 ** 10, mimeType: "application/pdf" } as ReadJob,
    ]) {
      await expect(parts.readFile(job, signal)).rejects.toBeInstanceOf(ReadError);
    }
    expect(a.getObjectRange).not.toHaveBeenCalled();
  });
});
