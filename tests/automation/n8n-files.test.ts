import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Stage 15.2: the committed n8n files. Workflows are stored WITHOUT credentials and secrets; the
 * local n8n is reachable from this computer only, pinned, and has no way to the database.
 */
const DIR = path.join("automation", "n8n", "workflows");
const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));
const workflows = files.map((f) => ({
  file: f,
  text: readFileSync(path.join(DIR, f), "utf8"),
  json: JSON.parse(readFileSync(path.join(DIR, f), "utf8")),
}));

/** Where the workflows reach the Automation API (the local gateway; design 4.2). */
const API_BASE = "http://host.docker.internal:4010/automation/v1";
/** The one HTTP node that does not call the Automation API (Stage 15.9). */
const OUTGOING = { file: "webhook-deliveries.json", node: "POST to the receiving endpoint" };
const ERROR_WORKFLOW = "ctErrorReport001";

/** Built-in nodes only (design E9). */
const ALLOWED_NODES = new Set([
  "n8n-nodes-base.manualTrigger",
  "n8n-nodes-base.scheduleTrigger",
  "n8n-nodes-base.errorTrigger",
  "n8n-nodes-base.httpRequest",
  "n8n-nodes-base.set",
  "n8n-nodes-base.if",
  "n8n-nodes-base.code",
]);
/** Anything that looks like a secret, a token or a connection string. */
const SECRET_PATTERNS = [
  /whsec_/i,
  /eyJ[A-Za-z0-9_-]{10,}\./, // a JWT
  /\bBearer\s+[A-Za-z0-9._-]{10,}/i,
  /\bBasic\s+[A-Za-z0-9+/=]{10,}/i,
  /postgres(ql)?:\/\//i,
  /"(clientSecret|client_secret|password|apiKey|accessToken|access_token|refreshToken|token|secret)"\s*:/i,
  /\$env\b|process\.env/,
  /N8N_ENCRYPTION_KEY|AUTOMATION_LOCAL_CLIENT_SECRET/,
  /AKIA[0-9A-Z]{16}/,
];

/** Every string value in a JSON document, with its path. */
function strings(value: unknown, at = "$"): [string, string][] {
  if (typeof value === "string") return [[at, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(v, `${at}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => strings(v, `${at}.${k}`));
  }
  return [];
}

describe("committed n8n workflows", () => {
  it("there is at least the heartbeat and the Automation API health check", () => {
    expect(files.sort()).toEqual(
      expect.arrayContaining(["automation-api-health.json", "heartbeat.json"]),
    );
  });

  it.each(workflows)("$file: inactive, built-in nodes only, no saved run data", ({ json }) => {
    expect(json.active).toBe(false);
    for (const node of json.nodes) expect(ALLOWED_NODES.has(node.type), node.type).toBe(true);
    expect(json.settings?.saveDataSuccessExecution).toBe("none");
    expect(json.pinData ?? {}).toEqual({});
    expect(json.staticData ?? null).toBeNull();
  });

  // Stage 15.10 (found by a tamper test): these runs hold claim tokens, delivery ids or error
  // details, so not even a FAILED run may be saved in n8n (docs/local-n8n.md).
  it.each(["webhook-deliveries.json", "workflow-errors.json"])(
    "%s: failed runs are not saved either",
    (file) => {
      const workflow = workflows.find((w) => w.file === file);
      expect(workflow, file).toBeDefined();
      expect(workflow!.json.settings?.saveDataErrorExecution).toBe("none");
    },
  );

  it.each(workflows)(
    "$file: no credentials and nothing that looks like a secret",
    ({ json, text }) => {
      for (const node of json.nodes) expect(node.credentials, node.name).toBeUndefined();
      for (const pattern of SECRET_PATTERNS) expect(text, String(pattern)).not.toMatch(pattern);
      // No long random-looking value anywhere (ids of nodes are uuids and allowed).
      for (const [at, value] of strings(json)) {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) continue;
        expect(/^[A-Za-z0-9+/_=-]{32,}$/.test(value), `${at} looks like a secret`).toBe(false);
      }
    },
  );

  it.each(workflows)(
    "$file: calls CredentialTrack only through the Automation API, with OAuth2",
    ({ file, json }) => {
      for (const node of json.nodes.filter(
        (n: { type: string }) => n.type === "n8n-nodes-base.httpRequest",
      )) {
        if (file === OUTGOING.file && node.name === OUTGOING.node) continue; // checked below
        // A fixed host and path; an expression may only fill in a path segment (a uuid).
        const raw = String(node.parameters.url);
        expect(raw.startsWith(`${API_BASE}/`) || raw.startsWith(`=${API_BASE}/`), node.name).toBe(
          true,
        );
        const url = new URL(raw.replace(/^=/, "").replace(/\{\{[^}]*\}\}/g, "x"));
        expect(url.pathname.startsWith("/automation/v1/"), node.name).toBe(true);
        expect(url.search, node.name).toBe("");
        expect(node.parameters.authentication).toBe("genericCredentialType");
        expect(node.parameters.genericAuthType).toBe("oAuth2Api");
        expect(node.parameters.options?.redirect?.redirect?.followRedirects).toBe(false);
      }
    },
  );

  it("the ONLY other HTTP call: the signed webhook delivery, as the backend built it", () => {
    // Stage 15.9 (design 4.3): n8n posts the claimed, signed request to the customer's endpoint.
    // No credential, no retry by n8n, no redirects, 10 s, and the answer is dropped.
    const others = workflows.flatMap(({ file, json }) =>
      json.nodes
        .filter((n: { type: string; parameters: { url: string } }) => {
          if (n.type !== "n8n-nodes-base.httpRequest") return false;
          return !String(n.parameters.url).replace(/^=/, "").startsWith(`${API_BASE}/`);
        })
        .map((n: { name: string }) => `${file}: ${n.name}`),
    );
    expect(others).toEqual([`${OUTGOING.file}: ${OUTGOING.node}`]);
    const wf = workflows.find((w) => w.file === OUTGOING.file)!.json;
    const send = wf.nodes.find((n: { name: string }) => n.name === OUTGOING.node);
    expect(send).toMatchObject({ retryOnFail: false, onError: "continueErrorOutput" });
    expect(send.credentials).toBeUndefined();
    expect(send.parameters).toEqual({
      method: "POST",
      url: "={{ $json.url }}",
      authentication: "none",
      sendHeaders: true,
      specifyHeaders: "json",
      jsonHeaders: "={{ JSON.stringify($json.headers) }}",
      sendBody: true,
      contentType: "raw",
      rawContentType: "application/json",
      body: "={{ $json.body }}",
      options: {
        timeout: 10000,
        redirect: { redirect: { followRedirects: false } },
        response: { response: { fullResponse: true, neverError: true, responseFormat: "text" } },
      },
    });
    // Its input is the checked claim answer, nothing else.
    const into = Object.entries(wf.connections).filter(([, c]) =>
      JSON.stringify(c).includes(`"node":"${OUTGOING.node}"`),
    );
    expect(into.map(([from]) => from)).toEqual(["Check the claim"]);
  });

  it("workflow ids are unique and every workflow reports failures to the error workflow", () => {
    const ids = workflows.map((w) => w.json.id);
    expect(new Set(ids).size).toBe(ids.length);
    const errorWorkflows = workflows.filter((w) =>
      w.json.nodes.some((n: { type: string }) => n.type === "n8n-nodes-base.errorTrigger"),
    );
    expect(errorWorkflows.map((w) => w.json.id)).toEqual([ERROR_WORKFLOW]);
    for (const { file, json } of workflows) {
      // The error workflow does not report to itself (n8n would not run it anyway).
      expect(json.settings.errorWorkflow, file).toBe(
        json.id === ERROR_WORKFLOW ? undefined : ERROR_WORKFLOW,
      );
    }
  });

  it("the secret check itself finds a secret", () => {
    const leaked = JSON.stringify({ nodes: [{ parameters: { clientSecret: "x".repeat(40) } }] });
    expect(SECRET_PATTERNS.some((p) => p.test(leaked))).toBe(true);
  });
});

describe("docker-compose.n8n.yml", () => {
  const compose = readFileSync("docker-compose.n8n.yml", "utf8");

  it("pins the image by version and digest", () => {
    expect(compose).toMatch(/image: n8nio\/n8n:\d+\.\d+\.\d+@sha256:[0-9a-f]{64}\n/);
  });
  it("publishes the editor on this computer only", () => {
    const ports = [...compose.matchAll(/^\s+- "([^"]*:\d+:\d+)"$/gm)].map((m) => m[1]);
    expect(ports).toEqual(["127.0.0.1:5678:5678"]);
  });
  it("is its own project and network, with no database settings and no secrets", () => {
    expect(compose).toMatch(/^name: credentialtrack-n8n$/m);
    expect(compose).not.toMatch(/credentialtrack_default|\bdb:|DATABASE_URL|DB_POSTGRESDB/);
    expect(compose).toMatch(/DB_TYPE: sqlite/);
    expect(compose).not.toMatch(/N8N_ENCRYPTION_KEY:/);
    expect(compose).toMatch(/path: \.env\.n8n/);
  });
  it("keeps the hardening settings", () => {
    for (const setting of [
      'N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"',
      'N8N_COMMUNITY_PACKAGES_ENABLED: "false"',
      'N8N_PUBLIC_API_DISABLED: "true"',
      'N8N_DIAGNOSTICS_ENABLED: "false"',
      "EXECUTIONS_DATA_SAVE_ON_SUCCESS: none",
      'EXECUTIONS_DATA_PRUNE: "true"',
      "n8n-nodes-base.executeCommand",
      "no-new-privileges:true",
    ]) {
      expect(compose).toContain(setting);
    }
  });
});

describe("local secrets stay out of Git", () => {
  it("the env files are ignored and only their templates are committed", () => {
    const ignored = (file: string) => {
      try {
        execFileSync("git", ["check-ignore", "-q", file]);
        return true;
      } catch {
        return false;
      }
    };
    expect(ignored(".env.n8n")).toBe(true);
    expect(ignored(".env.automation.local")).toBe(true);
    expect(ignored(".env.n8n.example")).toBe(false);
    expect(ignored(".env.automation.local.example")).toBe(false);
    for (const template of [".env.n8n.example", ".env.automation.local.example"]) {
      const values = readFileSync(template, "utf8")
        .split("\n")
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => l.split("=")[1]);
      expect(
        values.every((v) => v === "..."),
        template,
      ).toBe(true);
    }
  });
});
