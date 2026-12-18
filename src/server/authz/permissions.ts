import "server-only";
import { MEMBER_ROLES, type MemberRole } from "@/server/db/schema";

/**
 * Role-based access control: the ONE place that says what each organization role may do.
 *
 * Checked on the server (requireOrgPermission / checkOrgPermission). The UI may use it to
 * hide buttons, but hiding is never the protection. Row-level security in PostgreSQL is
 * the second line of defense for the data itself.
 *
 * Stage 5 uses the org:* and members:* permissions, Stage 6.5 programs:* and cohorts:*, Stage 6.6
 * enrollments:view, learners:enroll and records:view-own; the rest are defined now so later stages
 * (assessments, certificates, reports) simply use them.
 *
 * The training permissions are ALSO enforced by row-level security (drizzle/0007, 0008).
 * tests/db/training-rls.test.ts and enrollments-rls.test.ts derive the expected database behavior
 * from this matrix, so the two cannot drift apart.
 */
export const PERMISSIONS = [
  "org:view",
  "org:update",
  "org:delete",
  "members:view",
  "members:manage",
  "members:manage-owners",
  "programs:view",
  "cohorts:view",
  "enrollments:view",
  "programs:manage",
  "cohorts:manage",
  "learners:enroll",
  "assessments:conduct",
  "certificates:issue",
  "reports:view",
  "records:view-own",
  // Stage 13: create, rotate, disable, archive and reassign integrations; read their events.
  // Also enforced in PostgreSQL (drizzle/0048: owner, admin).
  "integrations:manage",
  // Stage 14: the AI assistant. Also enforced in PostgreSQL (drizzle/0059: reviewing for owner,
  // admin, coordinator; the on/off switch for owner, admin).
  "assistant:review",
  "assistant:switch",
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export { MEMBER_ROLES, type MemberRole };

// Learners see programs/cohorts only through their own enrollments (records:view-own, enforced by
// the learner-access policies in drizzle/0008_enrollments.sql), never through these permissions.
const STAFF_COMMON: Permission[] = [
  "org:view",
  "members:view",
  "programs:view",
  "cohorts:view",
  "enrollments:view",
];
const MANAGE_TRAINING: Permission[] = [
  "programs:manage",
  "cohorts:manage",
  "learners:enroll",
  "certificates:issue",
  "reports:view",
  "assistant:review",
];
const ASSESS: Permission[] = ["assessments:conduct"];

const MATRIX: Record<MemberRole, readonly Permission[]> = {
  owner: [
    ...STAFF_COMMON,
    "org:update",
    "org:delete",
    "members:manage",
    "members:manage-owners",
    ...MANAGE_TRAINING,
    ...ASSESS,
    "integrations:manage",
    "assistant:switch",
  ],
  admin: [
    ...STAFF_COMMON,
    "org:update",
    "members:manage",
    ...MANAGE_TRAINING,
    ...ASSESS,
    "integrations:manage",
    "assistant:switch",
  ],
  coordinator: [...STAFF_COMMON, ...MANAGE_TRAINING, ...ASSESS],
  assessor: [...STAFF_COMMON, ...ASSESS],
  // Training hours were removed (drizzle/0042, 0043): progress comes from course materials,
  // completions (practicals: recorded by trainers) and assessments.
  learner: ["org:view", "records:view-own"],
};

// Private lookup sets; only hasPermission()/permissionsOf() expose them (read-only).
const ROLE_PERMISSIONS: Readonly<Record<MemberRole, ReadonlySet<Permission>>> = Object.freeze({
  owner: new Set(MATRIX.owner),
  admin: new Set(MATRIX.admin),
  coordinator: new Set(MATRIX.coordinator),
  assessor: new Set(MATRIX.assessor),
  learner: new Set(MATRIX.learner),
});

/** Does this role have this permission? Unknown roles or permissions are always denied. */
export function hasPermission(role: string, permission: string): boolean {
  // Only look up real roles: names like "__proto__" or "constructor" exist on every
  // JavaScript object and must never be treated as a role.
  if (!isMemberRole(role)) return false;
  return (ROLE_PERMISSIONS[role] as ReadonlySet<string>).has(permission);
}

/** All permissions of a role (e.g. to decide which navigation links to show). */
export function permissionsOf(role: MemberRole): readonly Permission[] {
  return PERMISSIONS.filter((p) => ROLE_PERMISSIONS[role].has(p));
}

export function isMemberRole(value: unknown): value is MemberRole {
  return typeof value === "string" && (MEMBER_ROLES as readonly string[]).includes(value);
}
