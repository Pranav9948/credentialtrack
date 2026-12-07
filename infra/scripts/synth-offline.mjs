#!/usr/bin/env node
/**
 * Offline CDK synthesis (Stage 12.10): runs the CDK app DIRECTLY - not through the `cdk` CLI - so
 * nothing can contact AWS (the CLI may call STS to find a default account). Same context as the
 * CLI: cdk.json "context" + cdk.context.json, plus the values given on the command line.
 *
 *   node scripts/synth-offline.mjs --out <dir> filesPublicKeyFile=<pem> [lambdaCode=stub] [k=v...]
 *
 * The account stays unresolved (environment-agnostic), exactly as `cdk synth` without a profile.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const infra = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
if (outIndex < 0 || !args[outIndex + 1]) {
  console.error(
    "Usage: node scripts/synth-offline.mjs --out <dir> filesPublicKeyFile=<pem> [k=v...]",
  );
  process.exit(2);
}
const outdir = path.resolve(args[outIndex + 1]);
const extra = Object.fromEntries(
  args
    .filter((_, i) => i !== outIndex && i !== outIndex + 1)
    .map((a) => {
      const at = a.indexOf("=");
      if (at < 1) throw new Error(`Expected key=value, got: ${a}`);
      return [a.slice(0, at), a.slice(at + 1)];
    }),
);

const cdkJson = JSON.parse(readFileSync(path.join(infra, "cdk.json"), "utf8"));
const contextFile = path.join(infra, "cdk.context.json");
const context = {
  ...(cdkJson.context ?? {}),
  ...(existsSync(contextFile) ? JSON.parse(readFileSync(contextFile, "utf8")) : {}),
  ...extra,
};

const env = { ...process.env, CDK_OUTDIR: outdir, CDK_CONTEXT_JSON: JSON.stringify(context) };
// Never resolve an account or use AWS credentials during synthesis.
delete env.CDK_DEFAULT_ACCOUNT;
for (const k of [
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]) {
  delete env[k];
}
const r = spawnSync(process.execPath, ["--import", "tsx", path.join(infra, "bin", "infra.ts")], {
  cwd: infra,
  env,
  stdio: "inherit",
});
process.exit(r.status ?? 1);
