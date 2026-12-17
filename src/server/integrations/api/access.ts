import "server-only";
import { hasPermission, type Permission } from "@/server/authz/permissions";
import type { IntegrationScope } from "@/server/db/schema";
import type { ApiErrorCode } from "./errors";

/**
 * Access of one external API request (design 5.4, checks 3 to 8). The token only says WHO calls
 * and which scopes it was issued with; everything that can change comes from PostgreSQL on
 * every request and is never cached.
 */
export interface AuthorizationSnapshot {
  clientStatus: string;
  integrationId: string;
  integrationStatus: string;
  organizationId: string;
  organizationStatus: string;
  scopes: string[];
  actingUserId: string;
  actingMemberRole: string | null;
  actingMemberStatus: string | null;
}

/** Design 16.1. app.integration_scope_roles() holds the same rule; a test compares the two. */
export const SCOPE_PERMISSIONS: Record<IntegrationScope, Permission> = {
  "events.read": "integrations:manage",
  "events.replay": "integrations:manage",
  "members.read": "members:view",
  "enrollments.read": "enrollments:view",
  "enrollments.write": "learners:enroll",
  "certificates.read": "certificates:issue",
};

/** The scopes that work now: in the token AND allowed in PostgreSQL. */
export const effectiveScopes = (snapshot: AuthorizationSnapshot, tokenScopes: string[]) =>
  snapshot.scopes.filter((s) => tokenScopes.includes(s));

/**
 * Null when allowed, else the refusal. `required` empty: any one scope is enough, and the acting
 * member must be an Owner or Admin (the rule of app.integration_guard without a scope).
 */
export function accessProblem(
  snapshot: AuthorizationSnapshot | null,
  tokenScopes: string[],
  required: readonly IntegrationScope[],
): ApiErrorCode | null {
  if (!snapshot || snapshot.clientStatus !== "active") return "invalid_token";
  if (snapshot.integrationStatus !== "active") return "integration_disabled";
  if (snapshot.organizationStatus !== "active") return "organization_suspended";
  const usable = effectiveScopes(snapshot, tokenScopes);
  if (usable.length === 0 || !required.every((s) => usable.includes(s))) {
    return "insufficient_scope";
  }
  const permissions: Permission[] = required.length
    ? required.map((s) => SCOPE_PERMISSIONS[s])
    : ["integrations:manage"];
  const role = snapshot.actingMemberStatus === "active" ? snapshot.actingMemberRole : null;
  if (!role || !permissions.every((p) => hasPermission(role, p))) {
    return "integration_needs_reassignment";
  }
  return null;
}
