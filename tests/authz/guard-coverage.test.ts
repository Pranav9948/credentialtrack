import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { PERMISSIONS } from "@/server/authz/permissions";

/**
 * Step 10 (P1): authorization guard coverage - a static scan of the source code.
 *
 * Every Server Action and every route handler must check WHO is asking before it does anything
 * else. Today that holds by convention (shared helpers such as `run()` / `authorize()` and the
 * `apiRoute` wrapper); this test makes it a rule, so a future action or route that forgets its
 * check fails CI. PostgreSQL row-level security remains the second line of defense.
 *
 * Rules (checked on the TypeScript syntax tree, not with text search):
 *  1. Server Actions - every exported function of a "use server" file reaches an approved guard
 *     BEFORE any other awaited work and before calling any server module (services, database).
 *     A local helper counts as a guard when it itself starts with a guard (e.g. `run()`).
 *     The result of a non-throwing check (`check…` / `evaluate…`) must actually be inspected
 *     (its `.status`), so a check whose result is ignored does not count.
 *  2. API routes - handlers built with `apiRoute`:
 *     - under /api/v1/orgs/[slug]: `org: { slug: params.slug, permission: <a real permission>,
 *       required: true }`, never `auth: "none"`;
 *     - elsewhere: never `auth: "none"` unless allow-listed.
 *  3. Other route handlers - `evaluateOrgAccess` before any other work (reading the route params
 *     and the session cookie may come first, because the check needs them), with its result
 *     inspected; or an entry in the small explicit allow-list below, with its reason.
 *  4. The scanner itself is tested on synthetic code, so it cannot pass by seeing nothing.
 */

// ----------------------------------------------------------------------------- configuration

/** Guards that throw / redirect themselves when access is refused. */
const THROWING_GUARDS = new Set([
  "requireOrgPermission",
  "requirePlatformAdmin",
  "requireUserSession",
  "requireSession",
]);
/** Guards that return a decision the caller must inspect (`.status`). */
const CHECKING_GUARDS = new Set(["checkOrgPermission", "checkPlatformAdmin", "evaluateOrgAccess"]);
/** May run before the guard in plain route handlers: the guard needs the session as input. */
const PREAMBLE_CALLS = new Set(["readSession"]);
/** Pure input validation (Zod): may run before the guard - it reads no data and changes nothing. */
const VALIDATION_METHODS = new Set(["parse", "safeParse", "safeParseAsync", "parseAsync"]);
/**
 * Feature switches that may run before the guard: they read one environment setting only (no
 * session, no database, no data) and make the action refuse earlier. Matched by name AND module.
 */
const FEATURE_SWITCHES = new Map([["automationFeaturesEnabled", "@/server/automation/features"]]);
/** Module prefixes whose functions do real work (database, storage, services). */
const SERVER_MODULE = /^@\/(server|lib)\//;

/**
 * Route handlers that are deliberately NOT organization-scoped, with the reason and a property
 * of the file that must stay true (so the entry cannot silently go stale or hide a change).
 */
const ROUTE_ALLOW_LIST: Record<string, { reason: string; mustContain: string[] }> = {
  "src/app/api/health/route.ts": {
    reason: "Liveness probe for the load balancer: no session, no database, no data.",
    mustContain: ['status: "ok"'],
  },
  "src/app/api/health/ready/route.ts": {
    reason: "Readiness probe: answers only ok/unavailable for the database, never data.",
    mustContain: ['database: "ok"', '"unavailable"'],
  },
  "src/app/auth/login/route.ts": {
    reason: "Starts the Cognito sign-in itself (nobody is signed in yet).",
    mustContain: ["oidc."],
  },
  "src/app/auth/callback/route.ts": {
    reason: "Completes the Cognito sign-in (verifies the code, state, nonce and ID token).",
    mustContain: ["authorizationCodeGrant", "expectedState", "expectedNonce"],
  },
  "src/app/auth/logout/route.ts": {
    reason: "Signs the caller out (revokes their own refresh token, clears their cookie).",
    mustContain: ["clearSession"],
  },
  "src/app/api/files/local-upload/route.ts": {
    reason:
      "LOCAL storage driver only (404 otherwise); authorized by a signed, short-lived upload " +
      "token that is issued only after an organization permission check.",
    mustContain: ["instanceof LocalFileStorage", "verifyUploadToken"],
  },
  "src/app/api/integrations/local/webhooks/[publicId]/route.ts": {
    reason:
      "Stage 13.3 LOCAL webhook adapter only (404 unless not production + fake integrations " +
      "driver + an ingest-role database URL); authenticated by the webhook's HMAC signature, " +
      "checked by the ingest service before anything is stored.",
    mustContain: ["getLocalIngestService", "if (!service) return json(404", "service.ingest("],
  },
  "src/app/api/files/local/[token]/route.ts": {
    reason:
      "LOCAL storage driver only (404 otherwise); authorized by a signed, short-lived download " +
      "token that is issued only after an organization permission check.",
    mustContain: ["instanceof LocalFileStorage", "verifyDownloadToken"],
  },
};

/** apiRoute handlers that may be public (`auth: "none"`). Intentionally empty today. */
const PUBLIC_API_ALLOW_LIST = new Set<string>();

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

// ----------------------------------------------------------------------------- scanner

type Fn = ts.FunctionLikeDeclaration & { body?: ts.ConciseBody };

interface FileInfo {
  sf: ts.SourceFile;
  /** Imported local name -> module specifier. */
  imports: Map<string, string>;
  /** Top-level functions (declarations and `const x = async (...) =>`). */
  functions: Map<string, Fn>;
  exported: Set<string>;
}

function parse(path: string, text: string): FileInfo {
  const sf = ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const imports = new Map<string, string>();
  const functions = new Map<string, Fn>();
  const exported = new Set<string>();
  const isExported = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const from = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (clause?.name) imports.set(clause.name.text, from);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) imports.set(el.name.text, from);
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        imports.set(bindings.name.text, from);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      functions.set(stmt.name.text, stmt);
      if (isExported(stmt)) exported.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = decl.initializer;
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          functions.set(decl.name.text, init);
        }
        if (isExported(stmt)) exported.add(decl.name.text);
      }
    }
  }
  return { sf, imports, functions, exported };
}

/** The identifier a call is made on: `foo()` -> foo, `a.b.c()` -> a. */
function rootName(expr: ts.Expression): string | null {
  let e: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = e.expression;
  return ts.isIdentifier(e) ? e.text : null;
}

type Event =
  | { kind: "guard"; name: string; node: ts.CallExpression }
  | { kind: "preamble"; name: string }
  | { kind: "work"; what: string };

/**
 * The calls / awaits of a function body in source order. Nested functions (callbacks) are not
 * entered: they run later (e.g. `run(slug, …, () => service())` runs the service after the guard).
 */
function events(info: FileInfo, fn: Fn, guardedHelpers: Set<string>): Event[] {
  const out: Event[] = [];
  const visit = (node: ts.Node) => {
    if (node !== fn && ts.isFunctionLike(node)) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : null;
      const root = rootName(callee);
      if (name && (THROWING_GUARDS.has(name) || CHECKING_GUARDS.has(name))) {
        out.push({ kind: "guard", name, node });
      } else if (name && guardedHelpers.has(name)) {
        out.push({ kind: "guard", name, node });
      } else if (name && PREAMBLE_CALLS.has(name)) {
        out.push({ kind: "preamble", name });
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        VALIDATION_METHODS.has(callee.name.text)
      ) {
        // e.g. `inviteSchema.safeParse(raw)`: validation only, not work.
      } else if (
        name &&
        FEATURE_SWITCHES.has(name) &&
        info.imports.get(name) === FEATURE_SWITCHES.get(name)
      ) {
        // e.g. `automationFeaturesEnabled()`: reads one setting, not work.
      } else if (root && SERVER_MODULE.test(info.imports.get(root) ?? "")) {
        out.push({ kind: "work", what: `${node.expression.getText(info.sf)}()` });
      } else if (name && info.functions.has(name) && !guardedHelpers.has(name)) {
        // A local helper that is not itself a guard: whatever it does counts as work.
        const inner = events(info, info.functions.get(name)!, guardedHelpers);
        if (inner.some((e) => e.kind !== "preamble")) out.push({ kind: "work", what: `${name}()` });
      }
      ts.forEachChild(node, visit);
      return;
    }
    if (ts.isAwaitExpression(node)) {
      const inner = node.expression;
      // `await params` / `await context.params`: reading the route parameters.
      const isParams =
        (ts.isIdentifier(inner) && inner.text === "params") ||
        (ts.isPropertyAccessExpression(inner) && inner.name.text === "params");
      if (!ts.isCallExpression(inner) && !isParams) {
        out.push({ kind: "work", what: `await ${inner.getText(info.sf)}` });
      }
      ts.forEachChild(node, visit);
      return;
    }
    ts.forEachChild(node, visit);
  };
  if (fn.body) visit(fn.body);
  return out;
}

/** Is the result of a checking guard inspected (`x.status`, or `(await check()).status`)? */
function resultInspected(info: FileInfo, fn: Fn, call: ts.CallExpression): boolean {
  let node: ts.Node = call;
  while (ts.isAwaitExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) {
    node = node.parent;
  }
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name.text === "status") return true;
  // `return check(...)` hands the decision to the caller (a guarded helper's own caller).
  if (ts.isReturnStatement(parent)) return true;
  if (!ts.isVariableDeclaration(parent) || !ts.isIdentifier(parent.name)) return false;
  const variable = parent.name.text;
  let inspected = false;
  const visit = (n: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(n) &&
      n.name.text === "status" &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === variable
    ) {
      inspected = true;
    }
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return inspected;
}

/** Problems with one function: [] when it reaches a (properly used) guard before any work. */
function guardProblems(
  info: FileInfo,
  name: string,
  guardedHelpers: Set<string>,
  allowPreamble: boolean,
): string[] {
  const fn = info.functions.get(name);
  if (!fn) return [`${name}: not a function`];
  const list = events(info, fn, guardedHelpers);
  for (const e of list) {
    if (e.kind === "preamble") {
      if (!allowPreamble) return [`${name}: calls ${e.name}() before its authorization check`];
      continue;
    }
    if (e.kind === "work") return [`${name}: ${e.what} runs before any authorization check`];
    if (CHECKING_GUARDS.has(e.name) && !resultInspected(info, fn, e.node)) {
      return [`${name}: the result of ${e.name}() is never checked (.status)`];
    }
    return [];
  }
  return [`${name}: no authorization check`];
}

/** Local helpers that begin with a guard (fixpoint: a helper may call another guarded helper). */
function guardedHelpersOf(info: FileInfo): Set<string> {
  const guarded = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const name of info.functions.keys()) {
      if (guarded.has(name) || info.exported.has(name)) continue;
      if (guardProblems(info, name, guarded, false).length === 0) {
        guarded.add(name);
        changed = true;
      }
    }
  }
  return guarded;
}

/** Problems of a "use server" file; [] when every exported action is guarded. */
export function checkServerActionFile(path: string, text: string): string[] {
  const info = parse(path, text);
  const guarded = guardedHelpersOf(info);
  const problems: string[] = [];
  for (const name of info.exported) {
    if (!info.functions.has(name)) {
      problems.push(`${name}: a "use server" file may export only async functions`);
      continue;
    }
    problems.push(...guardProblems(info, name, guarded, false));
  }
  return problems.map((p) => `${path} :: ${p}`);
}

/** Problems of a route.ts file (`allowListed`: not organization-scoped, see the allow-list). */
export function checkRouteFile(path: string, text: string, allowListed = false): string[] {
  const info = parse(path, text);
  const orgScoped = path.includes("/api/v1/orgs/[slug]/");
  const problems: string[] = [];
  for (const stmt of info.sf.statements) {
    if (!ts.canHaveModifiers(stmt)) continue;
    const exported = (ts.getModifiers(stmt) ?? []).some(
      (m) => m.kind === ts.SyntaxKind.ExportKeyword,
    );
    if (!exported) continue;

    if (ts.isFunctionDeclaration(stmt) && stmt.name && HTTP_METHODS.has(stmt.name.text)) {
      const method = stmt.name.text;
      if (allowListed) continue;
      if (orgScoped) problems.push(`${method}: /api/v1/orgs routes must use apiRoute`);
      const list = events(info, stmt, new Set());
      const first = list.find((e) => e.kind !== "preamble");
      if (!first || first.kind !== "guard" || first.name !== "evaluateOrgAccess") {
        problems.push(
          `${method}: must call evaluateOrgAccess() before any other work` +
            (first?.kind === "work" ? ` (found ${first.what})` : ""),
        );
      } else if (!resultInspected(info, stmt, first.node)) {
        problems.push(`${method}: the result of evaluateOrgAccess() is never checked (.status)`);
      }
      continue;
    }

    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !HTTP_METHODS.has(decl.name.text)) continue;
      const method = decl.name.text;
      const init = decl.initializer;
      if (
        !init ||
        !ts.isCallExpression(init) ||
        !ts.isIdentifier(init.expression) ||
        init.expression.text !== "apiRoute"
      ) {
        if (!allowListed) problems.push(`${method}: must be built with apiRoute(...)`);
        continue;
      }
      const options = init.arguments[0];
      if (!options || !ts.isObjectLiteralExpression(options)) {
        problems.push(`${method}: apiRoute options must be an object literal`);
        continue;
      }
      const prop = (obj: ts.ObjectLiteralExpression, key: string) =>
        obj.properties.find(
          (p): p is ts.PropertyAssignment =>
            ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === key,
        )?.initializer;

      const auth = prop(options, "auth");
      if (
        auth &&
        ts.isStringLiteral(auth) &&
        auth.text === "none" &&
        !PUBLIC_API_ALLOW_LIST.has(path)
      ) {
        problems.push(`${method}: public apiRoute (auth: "none") is not allow-listed`);
      }
      const org = prop(options, "org");
      if (!org) {
        if (orgScoped) problems.push(`${method}: organization route without org: { ... }`);
        continue;
      }
      if (!ts.isObjectLiteralExpression(org)) {
        problems.push(`${method}: org must be an object literal`);
        continue;
      }
      const permission = prop(org, "permission");
      if (
        !permission ||
        !ts.isStringLiteral(permission) ||
        !(PERMISSIONS as readonly string[]).includes(permission.text)
      ) {
        problems.push(`${method}: org.permission must be one of the defined permissions`);
      }
      if (orgScoped) {
        const required = prop(org, "required");
        if (!required || required.kind !== ts.SyntaxKind.TrueKeyword) {
          problems.push(`${method}: organization route must set org.required: true`);
        }
        const slug = prop(org, "slug");
        if (!slug || !/params\.slug\b/.test(slug.getText(info.sf))) {
          problems.push(`${method}: org.slug must come from the route's [slug] parameter`);
        }
      }
    }
  }
  return problems.map((p) => `${path} :: ${p}`);
}

// ----------------------------------------------------------------------------- the code base

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path.replace(/\\/g, "/")] : [];
  });
}

const ALL_SOURCES = sourceFiles("src");
const isUseServerFile = (text: string) => {
  const first = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, false).statements[0];
  return (
    !!first &&
    ts.isExpressionStatement(first) &&
    ts.isStringLiteral(first.expression) &&
    first.expression.text === "use server"
  );
};
const ACTION_FILES = ALL_SOURCES.filter((f) => isUseServerFile(readFileSync(f, "utf8")));
const ROUTE_FILES = ALL_SOURCES.filter((f) => f.startsWith("src/app/") && f.endsWith("/route.ts"));

describe("authorization guard coverage (static scan)", () => {
  it("finds the code it is meant to check (cannot pass by seeing nothing)", () => {
    const actions = ACTION_FILES.flatMap((f) => [...parse(f, readFileSync(f, "utf8")).exported]);
    // Today: 9 files with 51 actions; 39 route files with 45 handlers (27 files / 33 handlers
    // under /api/v1/orgs). Lower bounds only, so
    // adding code never breaks this test - removing the scanner's view of it does.
    expect(ACTION_FILES.length).toBeGreaterThanOrEqual(9);
    expect(actions.length).toBeGreaterThanOrEqual(51);
    expect(ROUTE_FILES.length).toBeGreaterThanOrEqual(39);
  });

  it("every exported Server Action checks authorization before doing anything", () => {
    const problems = ACTION_FILES.flatMap((f) => checkServerActionFile(f, readFileSync(f, "utf8")));
    expect(problems).toEqual([]);
  });

  it("no inline 'use server' functions exist (they would escape the file-level scan)", () => {
    const inline = ALL_SOURCES.filter((f) => {
      const text = readFileSync(f, "utf8");
      return /["']use server["']/.test(text) && !isUseServerFile(text);
    });
    expect(inline).toEqual([]);
  });

  it("every route handler is authorized (apiRoute with a permission, or evaluateOrgAccess first)", () => {
    const problems = ROUTE_FILES.flatMap((f) =>
      checkRouteFile(f, readFileSync(f, "utf8"), f in ROUTE_ALLOW_LIST),
    );
    expect(problems).toEqual([]);
  });

  it("every /api/v1/orgs/[slug] handler uses apiRoute with a required organization", () => {
    const orgRoutes = ROUTE_FILES.filter((f) => f.includes("/api/v1/orgs/[slug]/"));
    expect(orgRoutes.length).toBeGreaterThanOrEqual(27);
    for (const f of orgRoutes) {
      const text = readFileSync(f, "utf8");
      const handlers = text.match(/^export const (GET|POST|PUT|PATCH|DELETE) = apiRoute\(/gm) ?? [];
      const anyHandler =
        text.match(/^export (const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/gm) ?? [];
      expect(handlers.length, f).toBeGreaterThan(0);
      expect(handlers.length, f).toBe(anyHandler.length);
    }
  });

  it.each(Object.entries(ROUTE_ALLOW_LIST))(
    "allow-listed route %s still exists and still has its safeguard",
    (path, { reason, mustContain }) => {
      expect(reason.length).toBeGreaterThan(20);
      expect(ROUTE_FILES).toContain(path);
      const text = readFileSync(path, "utf8");
      for (const needle of mustContain) expect(text, `${path}: ${needle}`).toContain(needle);
      // Allow-listed routes must never be organization API routes.
      expect(path.includes("/api/v1/orgs/")).toBe(false);
    },
  );
});

// ----------------------------------------------------------------------------- scanner self-tests

describe("the scanner catches unprotected code (synthetic examples)", () => {
  const action = (body: string) => `"use server";
import { checkOrgPermission, requireOrgPermission } from "@/server/authz/org-access";
import { requireUserSession } from "@/server/auth/current-user";
import { deleteProgram, programSchema } from "@/server/training/programs";
${body}`;

  it("accepts the real patterns: direct guard, throwing guard, guarded helper", () => {
    expect(
      checkServerActionFile(
        "a.ts",
        action(`export async function a(slug: string) {
  const access = await checkOrgPermission(slug, "programs:manage");
  if (access.status !== "ok") return { status: "error" };
  await deleteProgram(access, "x");
}`),
      ),
    ).toEqual([]);
    expect(
      checkServerActionFile(
        "b.ts",
        action(`export async function b(raw: unknown) {
  const session = await requireUserSession("/x");
  const parsed = programSchema.safeParse(raw);
  await deleteProgram(session, parsed);
}`),
      ),
    ).toEqual([]);
    expect(
      checkServerActionFile(
        "c.ts",
        action(`async function run(slug: string, op: (a: unknown) => Promise<void>) {
  const access = await checkOrgPermission(slug, "programs:manage");
  switch (access.status) { case "ok": break; default: return { status: "error" }; }
  await op(access);
}
export async function c(slug: string, id: string) {
  return run(slug, (a) => deleteProgram(a, id));
}`),
      ),
    ).toEqual([]);
  });

  it("allows pure input validation before the check (it reads and changes nothing)", () => {
    expect(
      checkServerActionFile(
        "v.ts",
        action(`export async function v(slug: string, raw: unknown) {
  const parsed = programSchema.safeParse(raw);
  if (!parsed.success) return { status: "error" };
  await requireOrgPermission(slug, "programs:manage");
  await deleteProgram(null, parsed.data);
}`),
      ),
    ).toEqual([]);
  });

  it("allows the automation feature switch before the check, but not as a replacement", () => {
    const withSwitch = (body: string) =>
      action(`import { automationFeaturesEnabled } from "@/server/automation/features";
${body}`);
    expect(
      checkServerActionFile(
        "f.ts",
        withSwitch(`export async function f(slug: string, id: string) {
  if (!automationFeaturesEnabled()) return { status: "error" };
  await requireOrgPermission(slug, "programs:manage");
  await deleteProgram(null, id);
}`),
      ),
    ).toEqual([]);
    // The switch alone is not an authorization check.
    expect(
      checkServerActionFile(
        "g.ts",
        withSwitch(`export async function g(id: string) {
  if (!automationFeaturesEnabled()) return { status: "error" };
  await deleteProgram(null, id);
}`),
      ),
    ).toEqual(["g.ts :: g: deleteProgram() runs before any authorization check"]);
    // Same name from another module is still work.
    expect(
      checkServerActionFile(
        "h.ts",
        action(`import { automationFeaturesEnabled } from "@/server/automation/other";
export async function h(slug: string) {
  if (!automationFeaturesEnabled()) return { status: "error" };
  await requireOrgPermission(slug, "programs:manage");
}`),
      ),
    ).toEqual(["h.ts :: h: automationFeaturesEnabled() runs before any authorization check"]);
  });

  it("reports an action without any check", () => {
    expect(
      checkServerActionFile(
        "x.ts",
        action(`export async function x(id: string) { await deleteProgram(null, id); }`),
      ),
    ).toEqual(["x.ts :: x: deleteProgram() runs before any authorization check"]);
    expect(
      checkServerActionFile("y.ts", action(`export async function y() { return 1; }`)),
    ).toEqual(["y.ts :: y: no authorization check"]);
  });

  it("reports work done BEFORE the check, and work returned without awaiting it", () => {
    expect(
      checkServerActionFile(
        "x.ts",
        action(`export async function x(slug: string, id: string) {
  await deleteProgram(null, id);
  await requireOrgPermission(slug, "programs:manage");
}`),
      ),
    ).toEqual(["x.ts :: x: deleteProgram() runs before any authorization check"]);
    expect(
      checkServerActionFile(
        "y.ts",
        action(`export async function y(id: string) { return deleteProgram(null, id); }`),
      ),
    ).toEqual(["y.ts :: y: deleteProgram() runs before any authorization check"]);
  });

  it("reports a check whose result is ignored", () => {
    expect(
      checkServerActionFile(
        "x.ts",
        action(`export async function x(slug: string, id: string) {
  await checkOrgPermission(slug, "programs:manage");
  await deleteProgram(null, id);
}`),
      ),
    ).toEqual(["x.ts :: x: the result of checkOrgPermission() is never checked (.status)"]);
  });

  it("does not trust a local helper that is not itself a guard", () => {
    expect(
      checkServerActionFile(
        "x.ts",
        action(`async function helper(id: string) { await deleteProgram(null, id); }
export async function x(id: string) { await helper(id); }`),
      ),
    ).toEqual(["x.ts :: x: helper() runs before any authorization check"]);
  });

  const route = (path: string, body: string) =>
    checkRouteFile(
      path,
      `import { apiRoute } from "@/server/api/handler";
import { evaluateOrgAccess } from "@/server/authz/org-access";
import { readSession } from "@/server/auth/session";
import { openMaterial } from "@/server/training/materials";
${body}`,
    );
  const ORG = "src/app/api/v1/orgs/[slug]/things/route.ts";

  it("accepts a correct organization API route and a correct page route", () => {
    expect(
      route(
        ORG,
        `export const GET = apiRoute(
  { route: "/x", org: { slug: ({ params }) => params.slug, permission: "programs:view", required: true } },
  async () => 1,
);`,
      ),
    ).toEqual([]);
    expect(
      route(
        "src/app/org/[slug]/things/route.ts",
        `export async function GET(request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const session = await readSession(request.cookies);
  const access = await evaluateOrgAccess(session, slug, "org:view");
  if (access.status !== "ok") return new Response(null, { status: 404 });
  return openMaterial(access);
}`,
      ),
    ).toEqual([]);
  });

  it("reports organization API routes without org, without required, or with an unknown permission", () => {
    expect(route(ORG, `export const GET = apiRoute({ route: "/x" }, async () => 1);`)).toEqual([
      `${ORG} :: GET: organization route without org: { ... }`,
    ]);
    expect(
      route(
        ORG,
        `export const GET = apiRoute({ route: "/x", org: { slug: ({ params }) => params.slug, permission: "programs:view" } }, async () => 1);`,
      ),
    ).toEqual([`${ORG} :: GET: organization route must set org.required: true`]);
    expect(
      route(
        ORG,
        `export const GET = apiRoute({ route: "/x", org: { slug: ({ params }) => params.slug, permission: "everything", required: true } }, async () => 1);`,
      ),
    ).toEqual([`${ORG} :: GET: org.permission must be one of the defined permissions`]);
    expect(
      route(
        ORG,
        `export const GET = apiRoute({ route: "/x", org: { slug: ({ query }) => query.org, permission: "org:view", required: true } }, async () => 1);`,
      ),
    ).toEqual([`${ORG} :: GET: org.slug must come from the route's [slug] parameter`]);
  });

  it("reports public API routes, plain handlers without a check, and checks done too late", () => {
    expect(
      route(
        "src/app/api/v1/x/route.ts",
        `export const GET = apiRoute({ route: "/x", auth: "none" }, async () => 1);`,
      ),
    ).toEqual([
      `src/app/api/v1/x/route.ts :: GET: public apiRoute (auth: "none") is not allow-listed`,
    ]);
    expect(
      route(
        "src/app/org/[slug]/x/route.ts",
        `export async function GET() { return openMaterial(null); }`,
      ),
    ).toEqual([
      "src/app/org/[slug]/x/route.ts :: GET: must call evaluateOrgAccess() before any other work (found openMaterial())",
    ]);
    expect(
      route(
        "src/app/org/[slug]/x/route.ts",
        `export async function GET(request: Request) {
  const session = await readSession(request.cookies);
  await openMaterial(session);
  const access = await evaluateOrgAccess(session, "a", "org:view");
  return access.status;
}`,
      ),
    ).toEqual([
      "src/app/org/[slug]/x/route.ts :: GET: must call evaluateOrgAccess() before any other work (found openMaterial())",
    ]);
    expect(route(ORG, `export async function POST() { return new Response("x"); }`)).toEqual([
      `${ORG} :: POST: /api/v1/orgs routes must use apiRoute`,
      `${ORG} :: POST: must call evaluateOrgAccess() before any other work`,
    ]);
  });
});

// ----------------------------------------------------------------------------- mutation tests

/**
 * The same scanner on REAL files with their guard removed - in memory only (the files on disk are
 * never changed). Proves the rules catch a regression in the code as it is actually written.
 */
describe("removing a real guard is detected (in-memory mutations of real files)", () => {
  const mutate = (path: string, from: string, to: string) => {
    const text = readFileSync(path, "utf8");
    expect(text, `${path} no longer contains the line this test removes`).toContain(from);
    return text.replace(from, to);
  };
  const exportedCount = (path: string) => parse(path, readFileSync(path, "utf8")).exported.size;

  it("training actions: the check inside run() is removed -> every action is reported", () => {
    const path = "src/app/org/[slug]/_training/actions.ts";
    const problems = checkServerActionFile(
      path,
      mutate(
        path,
        "const access = await checkOrgPermission(slug, TRAINING_ACTION_PERMISSIONS[action]);",
        'const access = { status: "ok" } as never as Awaited<ReturnType<typeof checkOrgPermission>>;',
      ),
    );
    expect(exportedCount(path)).toBeGreaterThanOrEqual(36);
    expect(problems).toHaveLength(exportedCount(path));
  });

  it("member actions: the check inside authorize() is removed -> every action is reported", () => {
    const path = "src/app/org/[slug]/members/actions.ts";
    const problems = checkServerActionFile(
      path,
      mutate(
        path,
        'const result = await checkOrgPermission(slug, "members:manage");',
        'const result = { status: "ok" } as never as Awaited<ReturnType<typeof checkOrgPermission>>;',
      ),
    );
    expect(problems).toHaveLength(exportedCount(path));
  });

  it("material open route: evaluateOrgAccess removed -> reported", () => {
    const path = "src/app/org/[slug]/materials/[materialId]/open/route.ts";
    const problems = checkRouteFile(
      path,
      mutate(
        path,
        'const access = await evaluateOrgAccess(session, slug, "org:view");',
        'const access = { status: "ok" } as never as Awaited<ReturnType<typeof evaluateOrgAccess>>;',
      ),
    );
    expect(problems.join("\n")).toContain(
      "GET: must call evaluateOrgAccess() before any other work",
    );
  });

  it("withdraw API route: required: true removed -> reported", () => {
    const path = "src/app/api/v1/orgs/[slug]/enrollments/[enrollmentId]/withdraw/route.ts";
    const problems = checkRouteFile(
      path,
      mutate(
        path,
        'permission: "learners:enroll", required: true',
        'permission: "learners:enroll"',
      ),
    );
    expect(problems).toEqual([`${path} :: POST: organization route must set org.required: true`]);
  });
});
