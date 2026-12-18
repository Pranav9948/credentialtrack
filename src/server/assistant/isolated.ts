import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
  type WorkerOptions,
} from "node:worker_threads";
import { READ_FAILURES, ReadError, extractText, type ReadFailure } from "./extract";
import { makePieces, type Piece } from "./pieces";

/**
 * Reads one file in a thread of its own (Stage 14.3). A prepared file can keep the reader busy, or
 * unpack to a huge size, inside ONE page, where it cannot stop itself. The main thread stays free:
 * it ends the thread when the time is over or the memory grows too much.
 *
 * Nothing the thread writes to the console is passed on: it could be text of the file.
 */
export type ReadPieces = (
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
) => Promise<Piece[]>;

/** In the same thread: for tests, and what the thread itself does. */
export const readPieces: ReadPieces = async (bytes, mimeType, signal) =>
  makePieces(await extractText(bytes, mimeType, signal));

type Reply = { pieces: Piece[] } | { failure: ReadFailure } | { error: true };

const TASK = "assistant-read";
export const MEMORY_LIMIT_MB = 1_000;
const MB = 1024 * 1024;

export interface IsolatedOptions {
  /** The program of the thread. It must call serveIsolatedReading() and do nothing else there. */
  entry: string | URL;
  memoryLimitMb?: number;
  execArgv?: string[];
}

export function isolatedReader(options: IsolatedOptions): ReadPieces {
  const { entry, memoryLimitMb = MEMORY_LIMIT_MB, execArgv } = options;
  return async (bytes, mimeType, signal) => {
    signal.throwIfAborted();
    const copy = new Uint8Array(bytes);
    const workerOptions: WorkerOptions = {
      workerData: { task: TASK, bytes: copy, mimeType },
      transferList: [copy.buffer],
      env: {}, // no password of the database or storage
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: memoryLimitMb },
      ...(execArgv ? { execArgv } : {}),
    };
    const before = process.memoryUsage().rss;
    const worker = new Worker(entry, workerOptions);
    worker.stdout.resume();
    worker.stderr.resume();

    let watch: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<Piece[]>((resolve, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        watch = setInterval(() => {
          if (process.memoryUsage().rss - before > memoryLimitMb * MB) {
            reject(new ReadError("too_large"));
          }
        }, 50);
        worker.once("message", (reply: Reply) => {
          if ("pieces" in reply) resolve(reply.pieces);
          else if ("failure" in reply && READ_FAILURES.includes(reply.failure)) {
            reject(new ReadError(reply.failure));
          } else reject(new Error("The reading thread failed"));
        });
        worker.once("error", (error: Error & { code?: string }) =>
          reject(
            error.code === "ERR_WORKER_OUT_OF_MEMORY"
              ? new ReadError("too_large")
              : new Error("The reading thread failed"),
          ),
        );
        worker.once("exit", () => reject(new Error("The reading thread ended early")));
      });
    } finally {
      clearInterval(watch);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      await worker.terminate();
    }
  };
}

/** The thread's side. Does nothing in the main thread or in a thread started for something else. */
export function serveIsolatedReading(): void {
  const data = workerData as { task?: string; bytes: Uint8Array; mimeType: string } | null;
  if (isMainThread || !parentPort || data?.task !== TASK) return;
  const port = parentPort;
  const reply = (message: Reply) => port.postMessage(message);
  // The main thread keeps the time. The text of an unexpected error stays here.
  readPieces(data.bytes, data.mimeType, new AbortController().signal).then(
    (pieces) => reply({ pieces }),
    (error: unknown) =>
      reply(error instanceof ReadError ? { failure: error.code } : { error: true }),
  );
}
