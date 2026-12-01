import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Stage 8.10 (Option B): browser code never gets a Convex token, the Convex secret or a Convex
 * client. Scans every client component ("use client") and the live-progress browser module.
 */
const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}
const read = (p: string) => readFileSync(p, "utf8");
const browserFiles = [
  ...files(SRC).filter((p) => /^\s*["']use client["']/.test(read(p))),
  join(SRC, "app/org/[slug]/_training/live-progress.ts"),
];

/** Value imports (type-only imports disappear from the browser bundle). */
const valueImports = (source: string) =>
  [...source.matchAll(/^import\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => m[1]);

describe("browser code and live progress", () => {
  it("finds the live panel among the client components", () => {
    expect(browserFiles.map((p) => relative(SRC, p).replace(/\\/g, "/"))).toContain(
      "app/org/[slug]/_training/live-progress-panel.tsx",
    );
  });

  it.each(browserFiles.map((p) => [relative(SRC, p).replace(/\\/g, "/"), p]))(
    "%s: no Convex, no server realtime modules, no secrets",
    (_name, path) => {
      const source = read(path);
      for (const spec of valueImports(source)) {
        expect(spec).not.toMatch(/^convex(\/|$)/);
        expect(spec).not.toMatch(/^@\/server\//);
        expect(spec).not.toMatch(/realtime|viewer-tokens|cognito/);
      }
      expect(source).not.toMatch(/CONVEX_|NEXT_PUBLIC_CONVEX|SYNC_SECRET|viewerToken|tokenHash/);
    },
  );

  it("the live module talks only to our own stream URL (EventSource, no fetch to elsewhere)", () => {
    const source = read(join(SRC, "app/org/[slug]/_training/live-progress.ts"));
    expect(source).toContain("new EventSource(url)");
    expect(source).not.toMatch(/fetch\(|WebSocket|https?:\/\//);
    const page = read(join(SRC, "app/org/[slug]/cohorts/[cohortId]/progress/page.tsx"));
    expect(page).toMatch(
      /streamUrl=\{`\/org\/\$\{s\}\/cohorts\/\$\{p\.cohort\.id\}\/progress\/stream`\}/,
    );
  });
});
