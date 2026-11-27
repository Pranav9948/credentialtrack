#!/usr/bin/env node
/**
 * Copies Cognito settings from the deployed CDK stack (and its Secrets Manager secret)
 * into the app's ../.env.local, so you never copy secrets by hand.
 *
 * Usage (from infra/):  node scripts/sync-env.mjs [--profile credentialtrack] [--stage dev]
 *
 * - Uses the AWS CLI with your profile (read-only calls).
 * - Updates only the auth variables; other lines in .env.local are kept.
 * - NEVER prints secret values.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const profile = arg("profile", "credentialtrack");
const stage = arg("stage", "dev");
const region = "ap-southeast-2";
const stackName = `CredentialTrack-Auth-${stage}`;
const envPath = resolve(dirname(fileURLToPath(import.meta.url)), "../../.env.local");

function aws(cliArgs) {
  const out = execFileSync(
    "aws",
    [...cliArgs, "--profile", profile, "--region", region, "--output", "json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(out);
}

// 1. Stack outputs (not secret).
const stack = aws(["cloudformation", "describe-stacks", "--stack-name", stackName]).Stacks[0];
const outputs = Object.fromEntries(stack.Outputs.map((o) => [o.OutputKey, o.OutputValue]));
for (const key of ["IssuerUrl", "CognitoDomainUrl", "UserPoolClientId", "AuthSecretName"]) {
  if (!outputs[key]) throw new Error(`Stack output ${key} is missing`);
}

// 2. Secrets (never printed).
const secret = JSON.parse(
  aws(["secretsmanager", "get-secret-value", "--secret-id", outputs.AuthSecretName]).SecretString,
);
if (!secret.clientSecret || !secret.sessionSecret) {
  throw new Error(`Secret ${outputs.AuthSecretName} is missing clientSecret or sessionSecret`);
}

const values = {
  COGNITO_ISSUER_URL: outputs.IssuerUrl,
  COGNITO_DOMAIN_URL: outputs.CognitoDomainUrl,
  COGNITO_CLIENT_ID: outputs.UserPoolClientId,
  COGNITO_CLIENT_SECRET: secret.clientSecret,
  SESSION_SECRET: secret.sessionSecret,
};

// 3. Update .env.local in place (replace existing lines, append missing ones).
let text = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
const updated = [];
for (const [key, value] of Object.entries(values)) {
  const line = `${key}=${value}`;
  const pattern = new RegExp(`^${key}=.*$`, "m");
  text = pattern.test(text) ? text.replace(pattern, () => line) : `${text.trimEnd()}\n${line}\n`;
  updated.push(key);
}
text = text.replace(
  '# --- Authentication (server only). Placeholders until "cdk deploy" (Step 4.6). ---',
  `# --- Authentication (server only). Synced from ${stackName} by infra/scripts/sync-env.mjs ---`,
);
writeFileSync(envPath, text);

console.log(`✅ Updated ${envPath}`);
console.log(`   from stack ${stackName} and secret ${outputs.AuthSecretName}`);
console.log(`   variables: ${updated.join(", ")} (values not shown)`);
