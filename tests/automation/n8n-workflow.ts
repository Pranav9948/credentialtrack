import { readFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";

/**
 * Test helpers for the committed n8n workflows (Stage 15.9): load a workflow file, find its nodes
 * and connections, and run a Code node's JavaScript the way n8n runs it ("Run Once for All
 * Items"): `$input.first()`, `$runIndex` and `$('Other node').first()` (the latest run of that
 * node, as in n8n - checked against n8n 3.6.8 in the local verification).
 */
export interface WorkflowNode {
  id: string;
  name: string;
  type: string;
  parameters: Record<string, unknown>;
  [key: string]: unknown;
}

export interface Workflow {
  id: string;
  name: string;
  active: boolean;
  nodes: WorkflowNode[];
  connections: Record<string, { main: { node: string }[][] }>;
  settings: Record<string, unknown>;
}

export function loadWorkflow(file: string): Workflow {
  return JSON.parse(readFileSync(path.join("automation", "n8n", "workflows", file), "utf8"));
}

export function nodeNamed(workflow: Workflow, name: string): WorkflowNode {
  const found = workflow.nodes.filter((n) => n.name === name);
  expect(found, name).toHaveLength(1);
  return found[0];
}

export function codeOf(workflow: Workflow, name: string): string {
  const node = nodeNamed(workflow, name);
  expect(node.type).toBe("n8n-nodes-base.code");
  expect(node.parameters.mode).toBe("runOnceForAllItems");
  return String(node.parameters.jsCode);
}

/** The nodes each output of `from` leads to ([] for an output that leads nowhere). */
export const next = (workflow: Workflow, from: string) =>
  (workflow.connections[from]?.main ?? []).map((out) => out.map((c) => c.node));

/** Runs a Code node. `nodes` holds the latest output item of the nodes it reads with $(). */
export function runCode(
  code: string,
  input: { json?: unknown; runIndex?: number; nodes?: Record<string, unknown> } = {},
): { json: Record<string, unknown> }[] {
  const $input = { first: () => ({ json: input.json }) };
  const $ = (name: string) => {
    if (!input.nodes || !(name in input.nodes)) throw new Error(`unknown node ${name}`);
    return { first: () => ({ json: input.nodes![name] }) };
  };
  // The n8n 3.6.8 Code-node sandbox has no URL or URLSearchParams (found in the local run).
  return new Function("$input", "$runIndex", "$", "URL", "URLSearchParams", code)(
    $input,
    input.runIndex ?? 0,
    $,
    undefined,
    undefined,
  );
}

/** n8n's expression syntax, enough for the Idempotency-Key and URL templates: {{ $json.x }}. */
export const render = (template: string, json: Record<string, unknown>) =>
  template.replace(/^=/, "").replace(/\{\{\s*\$json\.(\w+)\s*\}\}/g, (_, k) => String(json[k]));

/** n8n's `={{ JSON.stringify(...) }}` body expressions, evaluated with `$json`. */
export function evaluate(expression: string, json: Record<string, unknown>): unknown {
  const match = /^=\{\{\s*([\s\S]*?)\s*\}\}$/.exec(expression);
  if (!match) throw new Error(`not a single expression: ${expression}`);
  return new Function("$json", `return (${match[1]});`)(json);
}

export const httpHeaders = (node: WorkflowNode) =>
  (
    node.parameters.headerParameters as
      { parameters: { name: string; value: string }[] } | undefined
  )?.parameters ?? [];
