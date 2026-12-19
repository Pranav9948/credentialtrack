import { sql } from "drizzle-orm";
import {
  ALLOWED_MIME_TYPES,
  FILE_KINDS,
  FILE_TYPES,
  MB,
  VIDEO_MIME_TYPES,
} from "../../lib/file-rules";
import {
  REPORT_EXPORT_FAILURE_CODES,
  REPORT_EXPORT_FORMATS,
  REPORT_EXPORT_SCOPES,
  REPORT_EXPORT_STATUSES,
  REPORT_EXPORT_TYPES,
  type ReportExportFailureCode,
  type ReportExportFormat,
  type ReportExportScope,
  type ReportExportStatus,
  type ReportExportType,
} from "../../lib/report-exports/model";
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Database schema (Drizzle ORM). Stage 5: multi-tenancy and RBAC.
 *
 * Tenancy: an organization is a tenant. Every tenant-owned table has organization_id.
 * Row-level security (RLS) policies for these tables are hand-written in
 * drizzle/0002_rls.sql - see that file for who can see/change which rows.
 *
 * Roles and permissions live here in PostgreSQL, never in Cognito.
 */

/** Case-insensitive text (PostgreSQL citext extension, enabled in 0000_init.sql). */
const citext = customType<{ data: string }>({ dataType: () => "citext" });

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

// --------------------------------------------------------------------------------- Enums

export const MEMBER_ROLES = ["owner", "admin", "coordinator", "assessor", "learner"] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];

export const memberRole = pgEnum("member_role", MEMBER_ROLES);
export const membershipStatus = pgEnum("membership_status", ["active", "disabled"]);
export const organizationStatus = pgEnum("organization_status", ["active", "suspended"]);

// --------------------------------------------------------------------------------- users

/** One row per person, linked to Cognito by `sub` (never by email, which can change). */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    cognitoSub: text("cognito_sub").notNull(),
    /**
     * Email ONLY when Cognito reports email_verified === true, otherwise NULL.
     * Used for invitation matching, so an unverified email can never accept an invitation.
     * Never used to identify or link accounts (that is cognito_sub).
     */
    email: citext("email"),
    name: text("name").notNull().default(""),
    /** Platform Admin. Only changeable by an administrator script, never by the app. */
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("users_cognito_sub_key").on(t.cognitoSub),
    index("users_email_idx").on(t.email),
    check("users_cognito_sub_not_blank", sql`char_length(${t.cognitoSub}) BETWEEN 1 AND 128`),
    check(
      "users_email_format",
      sql`char_length(${t.email}) <= 320 AND ${t.email}::text ~ '^[^@\\s]+@[^@\\s]+$'`,
    ),
    check("users_name_length", sql`char_length(${t.name}) <= 100`),
  ],
);

// ------------------------------------------------------------------------- organizations

/** A tenant: one training provider. */
export const organizations = pgTable(
  "organizations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** URL name, e.g. "northwind" in /org/northwind. Lowercase letters, digits, hyphens. */
    slug: citext("slug").notNull(),
    status: organizationStatus("status").notNull().default("active"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** Stage 7.1 settings (owner/admin only; organizations_guard). The slug never changes. */
    contactEmail: citext("contact_email"),
    contactPhone: text("contact_phone"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("organizations_slug_key").on(t.slug),
    check(
      "organizations_contact_email_format",
      sql`${t.contactEmail} IS NULL OR (char_length(${t.contactEmail}) <= 320 AND ${t.contactEmail}::text ~ '^[^@\\s]+@[^@\\s]+$')`,
    ),
    check(
      "organizations_contact_phone_format",
      sql`${t.contactPhone} IS NULL OR (${t.contactPhone} ~ '^\\+?[0-9 ()-]{6,30}$' AND char_length(regexp_replace(${t.contactPhone}, '[^0-9]', '', 'g')) >= 6)`,
    ),
    check("organizations_name_length", sql`char_length(btrim(${t.name})) BETWEEN 1 AND 100`),
    check(
      "organizations_slug_format",
      sql`${t.slug}::text ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' AND ${t.slug}::text NOT LIKE '%--%'`,
    ),
  ],
);

// --------------------------------------------------------------------------- memberships

/** A user's role in one organization. A user can belong to several organizations. */
export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: memberRole("role").notNull(),
    status: membershipStatus("status").notNull().default("active"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("memberships_organization_user_key").on(t.organizationId, t.userId),
    index("memberships_user_idx").on(t.userId),
    index("memberships_organization_role_idx").on(t.organizationId, t.role),
  ],
);

// --------------------------------------------------------------------------- invitations

/** Pending invitation by email. Accepted when that verified email signs in. */
export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    email: citext("email").notNull(),
    role: memberRole("role").notNull(),
    invitedByUserId: uuid("invited_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    acceptedByUserId: uuid("accepted_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // At most one open invitation per email per organization.
    uniqueIndex("invitations_open_organization_email_key")
      .on(t.organizationId, t.email)
      .where(sql`${t.acceptedAt} IS NULL AND ${t.revokedAt} IS NULL`),
    index("invitations_email_idx").on(t.email),
    check(
      "invitations_email_format",
      sql`char_length(${t.email}) <= 320 AND ${t.email}::text ~ '^[^@\\s]+@[^@\\s]+$'`,
    ),
    check("invitations_expiry_after_creation", sql`${t.expiresAt} > ${t.createdAt}`),
    check(
      "invitations_not_accepted_and_revoked",
      sql`${t.acceptedAt} IS NULL OR ${t.revokedAt} IS NULL`,
    ),
    check(
      "invitations_accepted_consistent",
      sql`(${t.acceptedAt} IS NULL) = (${t.acceptedByUserId} IS NULL)`,
    ),
  ],
);

// -------------------------------------------------------------------------- audit_events

/** Append-only record of security-relevant changes (members, roles, organization status). */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Dotted action name, e.g. "membership.role_changed". */
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    details: jsonb("details")
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    index("audit_events_organization_created_idx").on(t.organizationId, t.createdAt),
    // Stage 10.7: per-entry history (app.hours_entry_history / app.my_hours_entry_history).
    index("audit_events_target_idx").on(t.organizationId, t.targetType, t.targetId),
    check(
      "audit_events_action_format",
      sql`char_length(${t.action}) <= 100 AND ${t.action} ~ '^[a-z]+(\\.[a-z_]+)+$'`,
    ),
    check("audit_events_details_object", sql`jsonb_typeof(${t.details}) = 'object'`),
    check("audit_events_details_size", sql`pg_column_size(${t.details}) <= 8192`),
  ],
);

// ======================================================================== Stage 6.5: training
// Programs and cohorts. Row-level security, app-role privileges and guard triggers are
// hand-written in the SAME migration (drizzle/0007_programs_cohorts.sql), so the tables never
// exist without protection. Platform Admins have NO access (no exception in the policies).

export const PROGRAM_STATUSES = ["active", "archived"] as const;
export type ProgramStatus = (typeof PROGRAM_STATUSES)[number];
export const programStatus = pgEnum("program_status", PROGRAM_STATUSES);

/** Staff set the status; allowed transitions are enforced by app.cohorts_guard() (0007). */
export const COHORT_STATUSES = ["planned", "active", "completed", "cancelled"] as const;
export type CohortStatus = (typeof COHORT_STATUSES)[number];
export const cohortStatus = pgEnum("cohort_status", COHORT_STATUSES);

/** Text without control characters (newlines, tabs, NUL, ...). */
const noControlChars = (column: unknown) => sql`${column}::text !~ '[[:cntrl:]]'`;

// ------------------------------------------------------------------------------ programs

/** Stage 11.4: certificate title of a program until staff change it. */
export const DEFAULT_CERTIFICATE_TITLE = "Certificate of Completion";

/** A course an organization offers, e.g. "Certificate III in Individual Support". */
export const programs = pgTable(
  "programs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Unique per organization, ignoring letter case (citext). */
    name: citext("name").notNull(),
    /** Optional short code, e.g. "CHC33021". Unique per organization when present. */
    code: citext("code"),
    description: text("description"),
    status: programStatus("status").notNull().default("active"),
    /**
     * Stage 11.4: title printed on this program's certificates (1-200 characters). Existing and
     * new programs start with the default; certificates themselves come in later stages.
     */
    certificateTitle: text("certificate_title").notNull().default(DEFAULT_CERTIFICATE_TITLE),
    /** Stage 11.4: whole months a certificate stays valid after issue (1-120); null = never expires. */
    certificateValidityMonths: smallint("certificate_validity_months"),
    /**
     * Stage 13.1: the assessor who receives this program's assessment requests and may assess
     * every learner of the program (must be an active assessor of the organization; checked by
     * the database). null = the cohort's trainers, else the managers, are notified.
     */
    assessorUserId: uuid("assessor_user_id").references(() => users.id, { onDelete: "set null" }),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Target of the cohorts' two-column foreign key (keeps cohorts inside the organization).
    unique("programs_organization_id_id_key").on(t.organizationId, t.id),
    index("programs_assessor_user_id_idx").on(t.assessorUserId),
    check(
      "programs_certificate_title_valid",
      sql`char_length(btrim(${t.certificateTitle})) BETWEEN 1 AND 200 AND ${t.certificateTitle} = btrim(${t.certificateTitle}) AND ${noControlChars(t.certificateTitle)}`,
    ),
    check(
      "programs_certificate_validity_range",
      sql`${t.certificateValidityMonths} IS NULL OR ${t.certificateValidityMonths} BETWEEN 1 AND 120`,
    ),
    uniqueIndex("programs_organization_name_key").on(t.organizationId, t.name),
    uniqueIndex("programs_organization_code_key")
      .on(t.organizationId, t.code)
      .where(sql`${t.code} IS NOT NULL`),
    check(
      "programs_name_valid",
      sql`char_length(btrim(${t.name}::text)) BETWEEN 1 AND 200 AND ${noControlChars(t.name)}`,
    ),
    check(
      "programs_code_valid",
      sql`${t.code} IS NULL OR (char_length(btrim(${t.code}::text)) BETWEEN 1 AND 50 AND ${noControlChars(t.code)})`,
    ),
    check(
      "programs_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 2000`,
    ),
  ],
);

// ------------------------------------------------------------------------------- cohorts

/** One run / intake of a program, e.g. "March 2027 intake". */
export const cohorts = pgTable(
  "cohorts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /**
     * Reaches organizations ONLY through the program (two-column foreign key below): the
     * program must belong to this same organization, and deleting an organization cascades
     * organization -> programs -> cohorts along a single path.
     */
    organizationId: uuid("organization_id").notNull(),
    programId: uuid("program_id").notNull(),
    /** Unique per program, ignoring letter case (citext). */
    name: citext("name").notNull(),
    startDate: date("start_date", { mode: "string" }).notNull(),
    endDate: date("end_date", { mode: "string" }).notNull(),
    status: cohortStatus("status").notNull().default("planned"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "cohorts_program_fk",
      columns: [t.organizationId, t.programId],
      foreignColumns: [programs.organizationId, programs.id],
    }).onDelete("cascade"),
    // Target of the enrollments' two-column foreign key (Stage 6.6).
    unique("cohorts_organization_id_id_key").on(t.organizationId, t.id),
    // Name rule; also covers the foreign key above and "list a program's cohorts".
    uniqueIndex("cohorts_program_name_key").on(t.organizationId, t.programId, t.name),
    check(
      "cohorts_name_valid",
      sql`char_length(btrim(${t.name}::text)) BETWEEN 1 AND 200 AND ${noControlChars(t.name)}`,
    ),
    check("cohorts_dates_ordered", sql`${t.endDate} >= ${t.startDate}`),
  ],
);

// ---------------------------------------------------------------------- courses / modules
// Stage 7.4. Program -> Course -> Module. Archived, never deleted. Privileges, RLS, guard and the
// DEFERRABLE position constraints are in the SAME migration (drizzle/0011_courses_modules.sql).

/** A course of a program, shown in `position` order. */
export const courses = pgTable(
  "courses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Reaches organizations only through the program (two-column foreign key below). */
    organizationId: uuid("organization_id").notNull(),
    programId: uuid("program_id").notNull(),
    name: citext("name").notNull(),
    code: citext("code"),
    description: text("description"),
    /** 0-based order within the program; unique per program (deferrable, in the migration). */
    position: integer("position").notNull(),
    status: programStatus("status").notNull().default("active"),
    /**
     * Stage 12.12 (drizzle/0043): a practical session. It is never completed automatically from
     * its materials; only staff who may record completions (assigned trainer, owner, admin,
     * coordinator) mark it complete. Normal courses can no longer be marked complete by hand.
     */
    isPractical: boolean("is_practical").notNull().default(false),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "courses_program_fk",
      columns: [t.organizationId, t.programId],
      foreignColumns: [programs.organizationId, programs.id],
    }).onDelete("cascade"),
    // Target of the modules' two-column foreign key.
    unique("courses_organization_id_id_key").on(t.organizationId, t.id),
    // Target of credential_requirements_course_fk (the course must be in that program; 7.5).
    unique("courses_organization_program_id_key").on(t.organizationId, t.programId, t.id),
    // Name rule; also covers courses_program_fk.
    uniqueIndex("courses_program_name_key").on(t.organizationId, t.programId, t.name),
    uniqueIndex("courses_program_code_key")
      .on(t.organizationId, t.programId, t.code)
      .where(sql`${t.code} IS NOT NULL`),
    check(
      "courses_name_valid",
      sql`char_length(btrim(${t.name}::text)) BETWEEN 1 AND 200 AND ${noControlChars(t.name)}`,
    ),
    check(
      "courses_code_valid",
      sql`${t.code} IS NULL OR (char_length(btrim(${t.code}::text)) BETWEEN 1 AND 50 AND ${noControlChars(t.code)})`,
    ),
    check(
      "courses_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 2000`,
    ),
    check("courses_position_valid", sql`${t.position} BETWEEN 0 AND 9999`),
  ],
);

/** A module of a course, shown in `position` order. */
export const modules = pgTable(
  "modules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    courseId: uuid("course_id").notNull(),
    name: citext("name").notNull(),
    description: text("description"),
    position: integer("position").notNull(),
    status: programStatus("status").notNull().default("active"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "modules_course_fk",
      columns: [t.organizationId, t.courseId],
      foreignColumns: [courses.organizationId, courses.id],
    }).onDelete("cascade"),
    unique("modules_organization_id_id_key").on(t.organizationId, t.id),
    // Target of credential_requirements_module_fk (the module must be in that course; 7.5).
    unique("modules_organization_course_id_key").on(t.organizationId, t.courseId, t.id),
    uniqueIndex("modules_course_name_key").on(t.organizationId, t.courseId, t.name),
    check(
      "modules_name_valid",
      sql`char_length(btrim(${t.name}::text)) BETWEEN 1 AND 200 AND ${noControlChars(t.name)}`,
    ),
    check(
      "modules_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 2000`,
    ),
    check("modules_position_valid", sql`${t.position} BETWEEN 0 AND 9999`),
  ],
);

// ------------------------------------------------------------ credential requirements
// Stage 7.5. What a learner must achieve to earn a program's credential: a minimum of approved
// training hours, required courses and required modules. Configuration only (evaluated in a
// later stage). Removed = status 'archived' (never deleted). Security in the SAME migration
// (drizzle/0012_credential_requirements.sql).

// Stage 10.2: what kind of training time it was. Fixed list. Changeable only while the entry is
// submitted, by the learner (drizzle/0019_hour_categories.sql). Stage 11.4: a program may require
// a minimum of APPROVED time in one category (category_hours requirements below).
export const HOUR_CATEGORIES = [
  "classroom",
  "practical",
  "online",
  "supervised_placement",
  "other",
] as const;
export type HourCategory = (typeof HOUR_CATEGORIES)[number];
export const hourCategory = pgEnum("hour_category", HOUR_CATEGORIES);

// Stage 11.4 (drizzle/0028): pass_assessment (at least one non-voided passing attempt of one
// assessment of the program), minimum_programme_duration (whole days since enrollment) and
// category_hours (approved minutes in ONE hour category, like min_hours but for that category).
// The new values were added in a migration transaction, so SQL compares them as TEXT.
export const REQUIREMENT_KINDS = [
  "min_hours",
  "course",
  "module",
  "pass_assessment",
  "minimum_programme_duration",
  "category_hours",
] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];
/** Minimum programme duration: 1 day to 10 years. */
export const MAX_REQUIREMENT_DAYS = 3650;
export const requirementKind = pgEnum("requirement_kind", REQUIREMENT_KINDS);

export const credentialRequirements = pgTable(
  "credential_requirements",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    programId: uuid("program_id").notNull(),
    kind: requirementKind("kind").notNull(),
    /** min_hours and category_hours: approved minutes required. */
    minMinutes: integer("min_minutes"),
    /** category_hours only: the hour category whose approved minutes count (Stage 11.4). */
    hourCategory: hourCategory("hour_category"),
    /** course and module requirements (for a module: the module's course). */
    courseId: uuid("course_id"),
    moduleId: uuid("module_id"),
    /** Old pass_assessment requirements only (history). NULL = the trainer's assessment. */
    assessmentId: uuid("assessment_id"),
    /** minimum_programme_duration only: whole days (1-3650) since the enrollment date. */
    minDays: integer("min_days"),
    status: programStatus("status").notNull().default("active"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Stage 11.4. Only checked when assessment_id is set: the assessment must be in THIS program
    // of THIS organization.
    foreignKey({
      name: "credential_requirements_assessment_fk",
      columns: [t.organizationId, t.programId, t.assessmentId],
      foreignColumns: [assessments.organizationId, assessments.programId, assessments.id],
    }).onDelete("cascade"),
    // Covers the assessment foreign key.
    index("credential_requirements_assessment_idx").on(
      t.organizationId,
      t.programId,
      t.assessmentId,
    ),
    // At most one ACTIVE requirement per assessment, one ACTIVE minimum duration and one ACTIVE
    // minimum per hour category, per program (predicates on the columns, not on the new enum
    // values - see REQUIREMENT_KINDS).
    uniqueIndex("credential_requirements_assessment_key")
      .on(t.organizationId, t.programId, t.assessmentId)
      .where(sql`${t.assessmentId} IS NOT NULL AND ${t.status} = 'active'`),
    uniqueIndex("credential_requirements_min_days_key")
      .on(t.organizationId, t.programId)
      .where(sql`${t.minDays} IS NOT NULL AND ${t.status} = 'active'`),
    uniqueIndex("credential_requirements_category_key")
      .on(t.organizationId, t.programId, t.hourCategory)
      .where(sql`${t.hourCategory} IS NOT NULL AND ${t.status} = 'active'`),
    foreignKey({
      name: "credential_requirements_program_fk",
      columns: [t.organizationId, t.programId],
      foreignColumns: [programs.organizationId, programs.id],
    }).onDelete("cascade"),
    // MATCH SIMPLE: only checked when course_id is set. The course must be in THIS program.
    foreignKey({
      name: "credential_requirements_course_fk",
      columns: [t.organizationId, t.programId, t.courseId],
      foreignColumns: [courses.organizationId, courses.programId, courses.id],
    }).onDelete("cascade"),
    // Only checked when module_id is set. The module must be in THAT course.
    foreignKey({
      name: "credential_requirements_module_fk",
      columns: [t.organizationId, t.courseId, t.moduleId],
      foreignColumns: [modules.organizationId, modules.courseId, modules.id],
    }).onDelete("cascade"),
    // Covers the program and course foreign keys; the program's list.
    index("credential_requirements_program_idx").on(t.organizationId, t.programId, t.courseId),
    index("credential_requirements_module_idx").on(t.organizationId, t.courseId, t.moduleId),
    // At most one ACTIVE requirement of each kind/target per program.
    uniqueIndex("credential_requirements_min_hours_key")
      .on(t.organizationId, t.programId)
      .where(sql`${t.kind} = 'min_hours' AND ${t.status} = 'active'`),
    uniqueIndex("credential_requirements_course_key")
      .on(t.organizationId, t.programId, t.courseId)
      .where(sql`${t.kind} = 'course' AND ${t.status} = 'active'`),
    uniqueIndex("credential_requirements_module_key")
      .on(t.organizationId, t.programId, t.moduleId)
      .where(sql`${t.kind} = 'module' AND ${t.status} = 'active'`),
    // Stage 12.12: training hours are retired. Hours requirements may still exist as history
    // (archived), but never as ACTIVE rules (drizzle/0042_retire_training_hours.sql).
    check(
      "credential_requirements_no_hours",
      sql`${t.status} = 'archived' OR ${t.kind}::text NOT IN ('min_hours', 'category_hours')`,
    ),
    // Stage 13 (drizzle/0046): a programme is "every required course + the trainer's assessment".
    // pass_assessment with NO assessment_id = "pass the trainer-written assessment" (at most one
    // active per program). Old assessment and minimum-duration requirements are history only.
    uniqueIndex("credential_requirements_trainer_assessment_key")
      .on(t.organizationId, t.programId)
      .where(
        sql`${t.kind} = 'pass_assessment' AND ${t.assessmentId} IS NULL AND ${t.status} = 'active'`,
      ),
    check(
      "credential_requirements_simple",
      sql`${t.status} = 'archived' OR ${t.kind}::text IN ('course', 'module')
        OR (${t.kind}::text = 'pass_assessment' AND ${t.assessmentId} IS NULL)`,
    ),
    check(
      "credential_requirements_shape",
      sql`(${t.kind}::text = 'min_hours' AND ${t.minMinutes} BETWEEN 1 AND 600000 AND ${t.courseId} IS NULL AND ${t.moduleId} IS NULL AND ${t.assessmentId} IS NULL AND ${t.minDays} IS NULL AND ${t.hourCategory} IS NULL)
        OR (${t.kind}::text = 'course' AND ${t.courseId} IS NOT NULL AND ${t.moduleId} IS NULL AND ${t.minMinutes} IS NULL AND ${t.assessmentId} IS NULL AND ${t.minDays} IS NULL AND ${t.hourCategory} IS NULL)
        OR (${t.kind}::text = 'module' AND ${t.courseId} IS NOT NULL AND ${t.moduleId} IS NOT NULL AND ${t.minMinutes} IS NULL AND ${t.assessmentId} IS NULL AND ${t.minDays} IS NULL AND ${t.hourCategory} IS NULL)
        OR (${t.kind}::text = 'pass_assessment' AND ${t.courseId} IS NULL AND ${t.moduleId} IS NULL AND ${t.minMinutes} IS NULL AND ${t.minDays} IS NULL AND ${t.hourCategory} IS NULL)
        OR (${t.kind}::text = 'minimum_programme_duration' AND ${t.minDays} IS NOT NULL AND ${t.minDays} BETWEEN 1 AND 3650 AND ${t.courseId} IS NULL AND ${t.moduleId} IS NULL AND ${t.minMinutes} IS NULL AND ${t.assessmentId} IS NULL AND ${t.hourCategory} IS NULL)
        OR (${t.kind}::text = 'category_hours' AND ${t.hourCategory} IS NOT NULL AND ${t.minMinutes} IS NOT NULL AND ${t.minMinutes} BETWEEN 1 AND 600000 AND ${t.courseId} IS NULL AND ${t.moduleId} IS NULL AND ${t.assessmentId} IS NULL AND ${t.minDays} IS NULL)`,
    ),
  ],
);

// --------------------------------------------------------------------- cohort trainers
// Stage 7.6. Staff assigned to run a cohort. Trainer duties reuse the `assessor` role for now
// (TRAINER_ROLES; the database guard has the same list) so a dedicated role can be added later.
// Removed = status 'archived' (history). Security in drizzle/0013_cohort_trainers.sql.

export const TRAINER_ROLES = ["assessor"] as const satisfies readonly MemberRole[];

export const cohortTrainers = pgTable(
  "cohort_trainers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    cohortId: uuid("cohort_id").notNull(),
    userId: uuid("user_id").notNull(),
    status: programStatus("status").notNull().default("active"),
    assignedByUserId: uuid("assigned_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "cohort_trainers_cohort_fk",
      columns: [t.organizationId, t.cohortId],
      foreignColumns: [cohorts.organizationId, cohorts.id],
    }).onDelete("cascade"),
    // The trainer must be a member of THIS organization; removing the member removes the rows.
    foreignKey({
      name: "cohort_trainers_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [memberships.organizationId, memberships.userId],
    }).onDelete("cascade"),
    index("cohort_trainers_cohort_idx").on(t.organizationId, t.cohortId, t.userId),
    index("cohort_trainers_member_idx").on(t.organizationId, t.userId),
    uniqueIndex("cohort_trainers_active_key")
      .on(t.organizationId, t.cohortId, t.userId)
      .where(sql`${t.status} = 'active'`),
  ],
);

// --------------------------------------------------------------------------- enrollments
// Stage 6.6. A learner's place in a cohort. Rows are never deleted: they are completed or
// withdrawn (history). Privileges, RLS, guard and automatic-withdrawal triggers are in the SAME
// migration (drizzle/0008_enrollments.sql).

export const ENROLLMENT_STATUSES = ["active", "completed", "withdrawn"] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];
export const enrollmentStatus = pgEnum("enrollment_status", ENROLLMENT_STATUSES);

/** Set by the database only: "staff" for normal withdrawals, the others by trusted triggers. */
export const WITHDRAWAL_REASONS = ["staff", "membership_removed", "cohort_cancelled"] as const;
export type WithdrawalReason = (typeof WITHDRAWAL_REASONS)[number];
export const withdrawalReason = pgEnum("enrollment_withdrawal_reason", WITHDRAWAL_REASONS);

export const enrollments = pgTable(
  "enrollments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Reaches organizations only through the cohort (two-column foreign key below). */
    organizationId: uuid("organization_id").notNull(),
    cohortId: uuid("cohort_id").notNull(),
    /** The learner. No cascade: users are never deleted, and enrollment history must stay. */
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    status: enrollmentStatus("status").notNull().default("active"),
    enrolledByUserId: uuid("enrolled_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** completed_* / withdrawn_* / withdrawal_reason: set by app.enrollments_guard() only. */
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedByUserId: uuid("completed_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    withdrawnByUserId: uuid("withdrawn_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    withdrawalReason: withdrawalReason("withdrawal_reason"),
    withdrawalNote: text("withdrawal_note"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "enrollments_cohort_fk",
      columns: [t.organizationId, t.cohortId],
      foreignColumns: [cohorts.organizationId, cohorts.id],
    }).onDelete("cascade"),
    // Covers the foreign key above; a cohort's enrollment list; cohort cancellation.
    index("enrollments_cohort_idx").on(t.organizationId, t.cohortId),
    // At most one active or completed enrollment per learner per cohort (re-enrol after withdrawal).
    uniqueIndex("enrollments_open_learner_key")
      .on(t.organizationId, t.cohortId, t.userId)
      .where(sql`${t.status} IN ('active', 'completed')`),
    // Covers user_id's foreign key; "my enrollments"; member removal; learner access checks.
    index("enrollments_user_org_idx").on(t.userId, t.organizationId),
    // Target of hour_entries' three-column foreign key (Stage 6.7): an hour entry's organization,
    // enrollment AND learner must all match one enrollment row.
    unique("enrollments_org_id_user_key").on(t.organizationId, t.id, t.userId),
    // Stage 12.6: target of report_exports' (organization, enrollment) foreign key (evidence packs).
    unique("enrollments_organization_id_id_key").on(t.organizationId, t.id),
    check(
      "enrollments_lifecycle",
      sql`(${t.status} = 'active'
            AND ${t.completedAt} IS NULL AND ${t.completedByUserId} IS NULL
            AND ${t.withdrawnAt} IS NULL AND ${t.withdrawnByUserId} IS NULL
            AND ${t.withdrawalReason} IS NULL AND ${t.withdrawalNote} IS NULL)
       OR (${t.status} = 'completed' AND ${t.completedAt} IS NOT NULL
            AND ${t.withdrawnAt} IS NULL AND ${t.withdrawnByUserId} IS NULL
            AND ${t.withdrawalReason} IS NULL AND ${t.withdrawalNote} IS NULL)
       OR (${t.status} = 'withdrawn' AND ${t.withdrawnAt} IS NOT NULL
            AND ${t.withdrawalReason} IS NOT NULL
            AND ${t.completedAt} IS NULL AND ${t.completedByUserId} IS NULL)`,
    ),
    check(
      "enrollments_note_length",
      sql`${t.withdrawalNote} IS NULL OR char_length(${t.withdrawalNote}) <= 500`,
    ),
  ],
);

// -------------------------------------------------------------------------- hour_entries
// Stage 6.7. Training time a learner logs against their own enrollment; staff approve or reject.
// Existing entries change ONLY through security-definer functions (app.hours_edit,
// app.hours_withdraw, app.hours_review in drizzle/0009_hour_entries.sql): the app role has no
// UPDATE privilege, so every change takes its locks in the documented order.

// "revoked" (Stage 10.5): an approval taken back by owner/admin/coordinator - kept as history,
// never counted. Checks compare status::text = 'revoked' (0022 adds the value and uses it in the
// same migration transaction, where PostgreSQL does not allow the new enum literal yet).
export const HOUR_ENTRY_STATUSES = [
  "submitted",
  "approved",
  "rejected",
  "withdrawn",
  "revoked",
] as const;
export type HourEntryStatus = (typeof HOUR_ENTRY_STATUSES)[number];
export const hourEntryStatus = pgEnum("hour_entry_status", HOUR_ENTRY_STATUSES);

export const hourEntries = pgTable(
  "hour_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** organization + enrollment + learner must match ONE enrollment row (foreign key below). */
    organizationId: uuid("organization_id").notNull(),
    enrollmentId: uuid("enrollment_id").notNull(),
    learnerUserId: uuid("learner_user_id").notNull(),
    activityDate: date("activity_date", { mode: "string" }).notNull(),
    minutes: integer("minutes").notNull(),
    description: text("description").notNull(),
    status: hourEntryStatus("status").notNull().default("submitted"),
    /** Stage 10.2. Existing entries became "other" when the column was added. */
    category: hourCategory("category").notNull().default("other"),
    /**
     * Stage 10.4: the trainer the learner asked to review it (optional; reassignable by
     * coordinators and above). Must be an ACTIVE trainer of the entry's cohort when set; shown
     * as unassigned once that assignment ends. It does NOT limit who may review.
     */
    assignedReviewerUserId: uuid("assigned_reviewer_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** reviewed_* and withdrawn_at: set by app.hour_entries_guard() only. */
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedByUserId: uuid("reviewed_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    reviewNote: text("review_note"),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
    /**
     * Stage 10.5: revoking an approval. Set by the guard (who, when); the reason is required.
     * The approval (reviewed_*, review_note) stays as history.
     */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: uuid("revoked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revocationReason: text("revocation_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "hour_entries_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId, t.learnerUserId],
      foreignColumns: [enrollments.organizationId, enrollments.id, enrollments.userId],
    }).onDelete("cascade"),
    // Covers the foreign key above; per-enrollment lists and totals; the review queue (via
    // enrollments_cohort_idx).
    index("hour_entries_enrollment_idx").on(t.organizationId, t.enrollmentId, t.learnerUserId),
    check("hour_entries_minutes_range", sql`${t.minutes} BETWEEN 1 AND 720`),
    check(
      "hour_entries_description_length",
      sql`char_length(btrim(${t.description})) BETWEEN 1 AND 1000`,
    ),
    check(
      "hour_entries_review_note_length",
      sql`${t.reviewNote} IS NULL OR char_length(${t.reviewNote}) <= 1000`,
    ),
    check(
      "hour_entries_lifecycle",
      sql`(${t.status} = 'submitted' AND ${t.reviewedAt} IS NULL AND ${t.reviewedByUserId} IS NULL
            AND ${t.reviewNote} IS NULL AND ${t.withdrawnAt} IS NULL)
       OR (${t.status} = 'approved' AND ${t.reviewedAt} IS NOT NULL AND ${t.withdrawnAt} IS NULL)
       OR (${t.status} = 'rejected' AND ${t.reviewedAt} IS NOT NULL AND ${t.withdrawnAt} IS NULL
            AND ${t.reviewNote} IS NOT NULL AND btrim(${t.reviewNote}) <> '')
       OR (${t.status} = 'withdrawn' AND ${t.withdrawnAt} IS NOT NULL AND ${t.reviewedAt} IS NULL
            AND ${t.reviewedByUserId} IS NULL AND ${t.reviewNote} IS NULL)
       OR (${t.status}::text = 'revoked' AND ${t.reviewedAt} IS NOT NULL AND ${t.withdrawnAt} IS NULL)`,
    ),
    // Stage 10.5: revoked exactly when revoked_at is set, always with a non-empty reason.
    check(
      "hour_entries_revocation",
      sql`(${t.status}::text <> 'revoked' AND ${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL
            AND ${t.revocationReason} IS NULL)
       OR (${t.status}::text = 'revoked' AND ${t.revokedAt} IS NOT NULL
            AND ${t.revocationReason} IS NOT NULL AND ${t.revocationReason} ~ '[^[:space:]]'
            AND char_length(${t.revocationReason}) <= 1000)`,
    ),
    // Nobody reviews their own hours (also refused by the guard).
    check(
      "hour_entries_no_self_review",
      sql`${t.reviewedByUserId} IS NULL OR ${t.reviewedByUserId} <> ${t.learnerUserId}`,
    ),
  ],
);

// ---------------------------------------------------------------------------- completions
// Stage 8.2. A learner's EXPLICITLY recorded completion of a course or a module, for one
// enrollment (decision B). Never deleted: revoking keeps the row (status 'revoked', who, when).
// Matches the input of the progress calculator (src/server/training/progress-calc.ts).
// Privileges, RLS, guard and helper are in the SAME migration (drizzle/0015_completions.sql).

export const COMPLETION_KINDS = ["course", "module"] as const;
export type CompletionKind = (typeof COMPLETION_KINDS)[number];
export const COMPLETION_STATUSES = ["active", "revoked"] as const;
export type CompletionStatus = (typeof COMPLETION_STATUSES)[number];
export const completionStatus = pgEnum("completion_status", COMPLETION_STATUSES);

export const completions = pgTable(
  "completions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    enrollmentId: uuid("enrollment_id").notNull(),
    /** Set by the database from the enrollment (never trusted from the caller). */
    learnerUserId: uuid("learner_user_id").notNull(),
    /** "course" or "module" (the requirement_kind type; "min_hours" is refused by a CHECK). */
    // TypeScript-only narrowing ($type): the completions_shape CHECK refuses "min_hours".
    kind: requirementKind("kind").$type<CompletionKind>().notNull(),
    /** Always set; for a module, the module's course. */
    courseId: uuid("course_id").notNull(),
    moduleId: uuid("module_id"),
    status: completionStatus("status").notNull().default("active"),
    note: text("note"),
    /** Set by the database guard (the recording user, now()). */
    recordedByUserId: uuid("recorded_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set by the database guard when revoked. */
    revokedByUserId: uuid("revoked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Same organization AND same learner as the enrollment.
    foreignKey({
      name: "completions_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId, t.learnerUserId],
      foreignColumns: [enrollments.organizationId, enrollments.id, enrollments.userId],
    }).onDelete("cascade"),
    // Course of the same organization (the guard checks it is in the cohort's program).
    foreignKey({
      name: "completions_course_fk",
      columns: [t.organizationId, t.courseId],
      foreignColumns: [courses.organizationId, courses.id],
    }).onDelete("cascade"),
    // Only checked when module_id is set: the module must belong to THAT course.
    foreignKey({
      name: "completions_module_fk",
      columns: [t.organizationId, t.courseId, t.moduleId],
      foreignColumns: [modules.organizationId, modules.courseId, modules.id],
    }).onDelete("cascade"),
    // Covers the enrollment foreign key; one enrollment's completions (progress).
    index("completions_enrollment_idx").on(t.organizationId, t.enrollmentId, t.learnerUserId),
    // Covers the course and module foreign keys.
    index("completions_course_module_idx").on(t.organizationId, t.courseId, t.moduleId),
    // At most one ACTIVE completion per enrollment and course / module (revoked ones are history).
    uniqueIndex("completions_active_course_key")
      .on(t.organizationId, t.enrollmentId, t.courseId)
      .where(sql`${t.kind} = 'course' AND ${t.status} = 'active'`),
    uniqueIndex("completions_active_module_key")
      .on(t.organizationId, t.enrollmentId, t.moduleId)
      .where(sql`${t.kind} = 'module' AND ${t.status} = 'active'`),
    check(
      "completions_shape",
      sql`(${t.kind} = 'course' AND ${t.moduleId} IS NULL)
        OR (${t.kind} = 'module' AND ${t.moduleId} IS NOT NULL)`,
    ),
    check(
      "completions_revocation",
      sql`(${t.status} = 'active' AND ${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL)
        OR (${t.status} = 'revoked' AND ${t.revokedAt} IS NOT NULL)`,
    ),
    // Same convention as hour_entries: length here, characters validated by the app (Zod).
    check(
      "completions_note_length",
      sql`${t.note} IS NULL OR char_length(${t.note}) BETWEEN 1 AND 1000`,
    ),
  ],
);

// -------------------------------------------------------------- progress revisions
// Stage 8.7. One row per cohort: a counter raised by database triggers in the SAME transaction
// as every progress-related change (hours, enrollments, completions, cohort, requirements), so
// it only ever increases and becomes visible exactly when the change commits. The publisher
// sends a snapshot together with its revision; the receiver keeps only newer revisions.
// published_revision = last revision successfully published (catch-up for anything later).
// The app role cannot write here: only trusted triggers/functions (drizzle/0017).

export const cohortProgressRevisions = pgTable(
  "cohort_progress_revisions",
  {
    organizationId: uuid("organization_id").notNull(),
    cohortId: uuid("cohort_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull().default(0),
    publishedRevision: bigint("published_revision", { mode: "number" }).notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: "cohort_progress_revisions_pkey", columns: [t.organizationId, t.cohortId] }),
    // Same organization as the cohort; deleting the cohort/organization removes the row.
    foreignKey({
      name: "cohort_progress_revisions_cohort_fk",
      columns: [t.organizationId, t.cohortId],
      foreignColumns: [cohorts.organizationId, cohorts.id],
    }).onDelete("cascade"),
    check(
      "cohort_progress_revisions_order",
      sql`${t.revision} >= 0 AND ${t.publishedRevision} BETWEEN 0 AND ${t.revision}`,
    ),
  ],
);

// ------------------------------------------------------------------------------ materials
// Stage 9.2. Learning materials (files) attached to a course, optionally to one of its modules.
// The FILE lives in private storage (src/server/storage); this row is its authoritative record.
// Security in the SAME migration (drizzle/0018_materials.sql):
//   - storage_key is generated by the database (never by the app or the browser) and the app role
//     cannot even READ it (column privilege): only app.material_storage_key() returns it, after
//     re-checking access
//   - status changes only along pending_upload -> processing -> available <-> archived
//     (or -> rejected); the file's details never change after insert
//   - 20 GiB storage quota (0040; was 2 GiB in 0018) per organization, enforced in the database under a lock
// Allowed MIME types and size limits come from the shared file rules (src/lib/file-rules.ts).

export const MATERIAL_STATUSES = [
  "pending_upload",
  "processing",
  "available",
  "rejected",
  "archived",
] as const;
export type MaterialStatus = (typeof MATERIAL_STATUSES)[number];
export const materialStatus = pgEnum("material_status", MATERIAL_STATUSES);

const sqlList = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", "));
const SMALL_FILE_MIME_TYPES = FILE_KINDS.filter((k) => FILE_TYPES[k].maxBytes === 10 * MB).map(
  (k) => FILE_TYPES[k].mimeType,
);
/** Documents (PDF, Office): 25 MB. Kept explicit so a larger video limit never widens it. */
const DOCUMENT_MAX_BYTES = 25 * MB;
const VIDEO_MAX_BYTES = 200 * MB;

export const materials = pgTable(
  "materials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    programId: uuid("program_id").notNull(),
    courseId: uuid("course_id").notNull(),
    moduleId: uuid("module_id"),
    title: text("title").notNull(),
    description: text("description"),
    status: materialStatus("status").notNull().default("pending_upload"),
    /** Cleaned display name (src/lib/file-rules.ts cleanFileName) - never a path. */
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** Hex SHA-256 of the stored file; set when processing finishes. */
    sha256: text("sha256"),
    /** Short code why a file was rejected (e.g. "signature-mismatch", "abandoned"). */
    rejectionReason: text("rejection_reason"),
    /** "<organization id>/<random uuid>", generated by app.materials_guard(). NOT readable by
     *  the app role; use app.material_storage_key(). Never sent to a browser. */
    storageKey: text("storage_key").notNull(),
    uploadedByUserId: uuid("uploaded_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // The course belongs to THIS organization and program (one foreign key, no mix-ups).
    foreignKey({
      name: "materials_course_fk",
      columns: [t.organizationId, t.programId, t.courseId],
      foreignColumns: [courses.organizationId, courses.programId, courses.id],
    }).onDelete("cascade"),
    // The module (optional) belongs to THIS course.
    foreignKey({
      name: "materials_module_fk",
      columns: [t.organizationId, t.courseId, t.moduleId],
      foreignColumns: [modules.organizationId, modules.courseId, modules.id],
    }).onDelete("cascade"),
    // Covers the course foreign key; a program's / course's materials; the quota sum (prefix).
    index("materials_program_course_idx").on(t.organizationId, t.programId, t.courseId),
    // Covers the module foreign key; a course's / module's materials.
    index("materials_course_module_idx").on(t.organizationId, t.courseId, t.moduleId),
    uniqueIndex("materials_storage_key_key").on(t.storageKey),
    // Lets other tables point to a material of the SAME organization (Stage 14).
    unique("materials_organization_id_id_key").on(t.organizationId, t.id),
    check("materials_title_length", sql`char_length(btrim(${t.title})) BETWEEN 1 AND 200`),
    check(
      "materials_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) BETWEEN 1 AND 2000`,
    ),
    check(
      "materials_file_name",
      sql`char_length(${t.fileName}) BETWEEN 1 AND 255
        AND strpos(${t.fileName}, '/') = 0 AND strpos(${t.fileName}, chr(92)) = 0
        AND ${t.fileName} !~ '[[:cntrl:]]'`,
    ),
    check("materials_mime_type", sql`${t.mimeType} IN (${sqlList(ALLOWED_MIME_TYPES)})`),
    // Same limits as the file rules: 10 MB images, 200 MB MP4 video (0040), 25 MB documents.
    check(
      "materials_size",
      sql`${t.sizeBytes} >= 1 AND ${t.sizeBytes} <= CASE WHEN ${t.mimeType} IN (${sqlList(SMALL_FILE_MIME_TYPES)}) THEN ${sql.raw(String(10 * MB))} WHEN ${t.mimeType} IN (${sqlList(VIDEO_MIME_TYPES)}) THEN ${sql.raw(String(VIDEO_MAX_BYTES))} ELSE ${sql.raw(String(DOCUMENT_MAX_BYTES))} END`,
    ),
    check("materials_sha256", sql`${t.sha256} IS NULL OR ${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check(
      "materials_storage_key",
      sql`${t.storageKey} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        AND split_part(${t.storageKey}, '/', 1) = ${t.organizationId}::text`,
    ),
    check(
      "materials_lifecycle",
      sql`(${t.status} = 'rejected') = (${t.rejectionReason} IS NOT NULL)
        AND (${t.status} NOT IN ('available', 'archived') OR ${t.sha256} IS NOT NULL)
        AND (${t.status} <> 'pending_upload' OR ${t.sha256} IS NULL)`,
    ),
    check(
      "materials_rejection_reason",
      sql`${t.rejectionReason} IS NULL OR (char_length(${t.rejectionReason}) <= 40
        AND ${t.rejectionReason} ~ '^[a-z]+(-[a-z]+)*$')`,
    ),
  ],
);

// ======================================================= Stage 12.11: material progress
// A learner's own progress through the course materials (My training): when they first opened
// a material and when they completed it. A file (PDF, Office, image) is completed when the
// learner presses "Mark as done" after opening it (drizzle/0043); a video only when the player
// reports it was watched to the end. Completing all materials of a normal (not practical)
// course completes the course automatically (drizzle/0042).
// The app role cannot read or change rows directly: app.my_materials and
// app.record_material_progress (drizzle/0041_material_progress.sql) do, for the calling learner
// only and only for materials app.learner_can_view_material lets them open.

export const materialProgress = pgTable(
  "material_progress",
  {
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    materialId: uuid("material_id")
      .notNull()
      .references(() => materials.id, { onDelete: "cascade" }),
    firstOpenedAt: timestamp("first_opened_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({
      name: "material_progress_pkey",
      columns: [t.organizationId, t.userId, t.materialId],
    }),
    // Covers the material foreign key (and cascades when a material is removed).
    index("material_progress_material_idx").on(t.materialId),
    index("material_progress_user_idx").on(t.userId),
  ],
);

// ================================================================ Stage 11.2: assessments
// Scored assessments of a program (optionally linked to one of its courses), with criteria.
// The app role may only READ these tables: every change goes through trusted functions
// (app.assessment_create / _update / _replace_criteria / _set_status) that also write the audit
// event. Security, guards and functions are hand-written in drizzle/0026_assessments.sql.

export const assessments = pgTable(
  "assessments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    programId: uuid("program_id").notNull(),
    /** Optional course of the same program. */
    courseId: uuid("course_id"),
    /** Unique among the program's ACTIVE assessments, ignoring case. */
    title: citext("title").notNull(),
    description: text("description"),
    /** Whole percent needed to pass (1-100). */
    passMark: smallint("pass_mark").notNull(),
    /** Attempts allowed per learner (1-10); enforced from Stage 11.3. */
    maxAttempts: smallint("max_attempts").notNull(),
    status: programStatus("status").notNull().default("active"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "assessments_program_fk",
      columns: [t.organizationId, t.programId],
      foreignColumns: [programs.organizationId, programs.id],
    }).onDelete("cascade"),
    // The course must belong to the same program (and organization).
    foreignKey({
      name: "assessments_course_fk",
      columns: [t.organizationId, t.programId, t.courseId],
      foreignColumns: [courses.organizationId, courses.programId, courses.id],
    }).onDelete("cascade"),
    // Target of the criteria (and, from 0027, attempts) two-column foreign keys.
    unique("assessments_organization_id_id_key").on(t.organizationId, t.id),
    // Stage 11.4: target of credential_requirements_assessment_fk (same program).
    unique("assessments_program_id_key").on(t.organizationId, t.programId, t.id),
    // Covers both foreign keys above.
    index("assessments_program_course_idx").on(t.organizationId, t.programId, t.courseId),
    uniqueIndex("assessments_program_title_key")
      .on(t.organizationId, t.programId, t.title)
      .where(sql`${t.status} = 'active'`),
    check(
      "assessments_title_valid",
      sql`char_length(btrim(${t.title}::text)) BETWEEN 1 AND 200 AND ${noControlChars(t.title)}`,
    ),
    check(
      "assessments_description_length",
      sql`${t.description} IS NULL OR char_length(${t.description}) <= 2000`,
    ),
    check("assessments_pass_mark_range", sql`${t.passMark} BETWEEN 1 AND 100`),
    check("assessments_max_attempts_range", sql`${t.maxAttempts} BETWEEN 1 AND 10`),
  ],
);

export const assessmentCriteria = pgTable(
  "assessment_criteria",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    assessmentId: uuid("assessment_id").notNull(),
    /** 1-based display order (1-50). */
    position: smallint("position").notNull(),
    /** Unique within the assessment, ignoring case. */
    name: citext("name").notNull(),
    /** Whole points (1-1000); the assessment's total possible points is their sum. */
    maxPoints: integer("max_points").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "assessment_criteria_assessment_fk",
      columns: [t.organizationId, t.assessmentId],
      foreignColumns: [assessments.organizationId, assessments.id],
    }).onDelete("cascade"),
    unique("assessment_criteria_organization_id_id_key").on(t.organizationId, t.id),
    // Target of the attempt scores' foreign key (0027): the criterion must be of that assessment.
    unique("assessment_criteria_assessment_id_key").on(t.organizationId, t.assessmentId, t.id),
    // Covers assessment_criteria_assessment_fk.
    uniqueIndex("assessment_criteria_position_key").on(
      t.organizationId,
      t.assessmentId,
      t.position,
    ),
    uniqueIndex("assessment_criteria_name_key").on(t.organizationId, t.assessmentId, t.name),
    check(
      "assessment_criteria_name_valid",
      sql`char_length(btrim(${t.name}::text)) BETWEEN 1 AND 200 AND ${noControlChars(t.name)}`,
    ),
    check("assessment_criteria_position_range", sql`${t.position} BETWEEN 1 AND 50`),
    check("assessment_criteria_max_points_range", sql`${t.maxPoints} BETWEEN 1 AND 1000`),
  ],
);

// ======================================================= Stage 11.3: assessment attempts
// An assessor records a learner's points per criterion; PostgreSQL calculates the score and
// pass/fail (generated columns). The app role may only READ (staff, RLS); every write goes
// through app.record_assessment_attempt / app.void_assessment_attempt (drizzle/0027).
// Learners read their own results only through app.my_assessment_attempts (no notes).

export const ASSESSMENT_ATTEMPT_STATUSES = ["recorded", "voided"] as const;
export type AssessmentAttemptStatus = (typeof ASSESSMENT_ATTEMPT_STATUSES)[number];
export const assessmentAttemptStatus = pgEnum(
  "assessment_attempt_status",
  ASSESSMENT_ATTEMPT_STATUSES,
);

export const assessmentAttempts = pgTable(
  "assessment_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    assessmentId: uuid("assessment_id").notNull(),
    enrollmentId: uuid("enrollment_id").notNull(),
    learnerUserId: uuid("learner_user_id").notNull(),
    /** 1, 2, 3 ... per learner and assessment, voided attempts included (never reused). */
    attemptNumber: smallint("attempt_number").notNull(),
    totalPoints: integer("total_points").notNull(),
    /** Snapshot: sum of the criteria's max points when recorded. */
    possiblePoints: integer("possible_points").notNull(),
    /** Snapshot of the assessment's pass mark when recorded. */
    passMark: smallint("pass_mark").notNull(),
    /** Whole percent, rounded DOWN - calculated by PostgreSQL. */
    scorePercent: smallint("score_percent").generatedAlwaysAs(
      sql`((total_points * 100) / possible_points)::smallint`,
    ),
    /** Exact: total * 100 >= pass mark * possible - calculated by PostgreSQL. */
    passed: boolean("passed").generatedAlwaysAs(
      sql`(total_points * 100 >= pass_mark * possible_points)`,
    ),
    /** Assessor's note - staff only (never shown to learners). */
    note: text("note"),
    status: assessmentAttemptStatus("status").notNull().default("recorded"),
    recordedByUserId: uuid("recorded_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
    voidedByUserId: uuid("voided_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidReason: text("void_reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "assessment_attempts_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId, t.learnerUserId],
      foreignColumns: [enrollments.organizationId, enrollments.id, enrollments.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "assessment_attempts_assessment_fk",
      columns: [t.organizationId, t.assessmentId],
      foreignColumns: [assessments.organizationId, assessments.id],
    }).onDelete("cascade"),
    // Target of the scores' foreign key (a score belongs to an attempt of THAT assessment).
    unique("assessment_attempts_assessment_id_key").on(t.organizationId, t.assessmentId, t.id),
    // One number per learner and assessment: two simultaneous recordings cannot both succeed.
    unique("assessment_attempts_number_key").on(
      t.organizationId,
      t.enrollmentId,
      t.assessmentId,
      t.attemptNumber,
    ),
    // Covers assessment_attempts_enrollment_fk.
    index("assessment_attempts_enrollment_idx").on(
      t.organizationId,
      t.enrollmentId,
      t.learnerUserId,
    ),
    // assessment_attempts_assessment_id_key covers assessment_attempts_assessment_fk.
    check("assessment_attempts_number_valid", sql`${t.attemptNumber} >= 1`),
    check(
      "assessment_attempts_points_valid",
      sql`${t.possiblePoints} BETWEEN 1 AND 50000 AND ${t.totalPoints} BETWEEN 0 AND ${t.possiblePoints}`,
    ),
    check("assessment_attempts_pass_mark_range", sql`${t.passMark} BETWEEN 1 AND 100`),
    check(
      "assessment_attempts_note_length",
      sql`${t.note} IS NULL OR char_length(${t.note}) BETWEEN 1 AND 1000`,
    ),
    // Nobody assesses themselves (also refused by the function and the guard).
    check(
      "assessment_attempts_no_self",
      sql`${t.recordedByUserId} IS DISTINCT FROM ${t.learnerUserId}`,
    ),
    check(
      "assessment_attempts_void",
      sql`(${t.status} = 'recorded' AND ${t.voidedAt} IS NULL AND ${t.voidedByUserId} IS NULL
            AND ${t.voidReason} IS NULL)
       OR (${t.status} = 'voided' AND ${t.voidedAt} IS NOT NULL
            AND ${t.voidReason} ~ '[^[:space:]]' AND char_length(${t.voidReason}) <= 1000)`,
    ),
  ],
);

export const assessmentAttemptScores = pgTable(
  "assessment_attempt_scores",
  {
    organizationId: uuid("organization_id").notNull(),
    assessmentId: uuid("assessment_id").notNull(),
    attemptId: uuid("attempt_id").notNull(),
    criterionId: uuid("criterion_id").notNull(),
    points: integer("points").notNull(),
    /** Snapshot of the criterion's max points when recorded. */
    maxPoints: integer("max_points").notNull(),
  },
  (t) => [
    // Each criterion once per attempt; also covers assessment_attempt_scores_attempt_fk.
    primaryKey({
      name: "assessment_attempt_scores_pkey",
      columns: [t.organizationId, t.assessmentId, t.attemptId, t.criterionId],
    }),
    foreignKey({
      name: "assessment_attempt_scores_attempt_fk",
      columns: [t.organizationId, t.assessmentId, t.attemptId],
      foreignColumns: [
        assessmentAttempts.organizationId,
        assessmentAttempts.assessmentId,
        assessmentAttempts.id,
      ],
    }).onDelete("cascade"),
    // The criterion must belong to the same assessment. Cascade only matters when the whole
    // assessment / organization is deleted: the criteria guard refuses deleting criteria once
    // any attempt exists.
    foreignKey({
      name: "assessment_attempt_scores_criterion_fk",
      columns: [t.organizationId, t.assessmentId, t.criterionId],
      foreignColumns: [
        assessmentCriteria.organizationId,
        assessmentCriteria.assessmentId,
        assessmentCriteria.id,
      ],
    }).onDelete("cascade"),
    // Covers assessment_attempt_scores_criterion_fk.
    index("assessment_attempt_scores_criterion_idx").on(
      t.organizationId,
      t.assessmentId,
      t.criterionId,
    ),
    check("assessment_attempt_scores_max_valid", sql`${t.maxPoints} BETWEEN 1 AND 1000`),
    check("assessment_attempt_scores_points_valid", sql`${t.points} BETWEEN 0 AND ${t.maxPoints}`),
  ],
);

// ======================================================= Stage 11.6: certificate issuance
// A certificate is issued ONLY by app.issue_certificate (drizzle/0030), which re-checks
// eligibility with app.evaluate_eligibility in the same transaction. The app role may only READ
// (RLS: staff of the organization, or the learner for their own enrollment) and never the
// verification code or revocation reason columns (column privileges). Rows are immutable
// except valid -> revoked (guard trigger). "Expired" is NOT a stored status: a valid certificate
// whose expires_at has passed is expired (see app.certificate_state).

export const CERTIFICATE_STATUSES = ["valid", "revoked"] as const;
export type CertificateStatus = (typeof CERTIFICATE_STATUSES)[number];
export const certificateStatus = pgEnum("certificate_status", CERTIFICATE_STATUSES);

export const certificates = pgTable(
  "certificates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    enrollmentId: uuid("enrollment_id").notNull(),
    learnerUserId: uuid("learner_user_id").notNull(),
    programId: uuid("program_id").notNull(),
    /** Human-readable, e.g. CT-2026-7KQ4-M2XD (random; generated by PostgreSQL). */
    certificateNumber: text("certificate_number").notNull(),
    /** Non-guessable (96 random bits, hex). Never readable by the app role directly. */
    verificationCode: text("verification_code").notNull(),
    /** Snapshot of the program's certificate title when issued. */
    title: text("title").notNull(),
    /** Database clock (the issuing transaction's now()). */
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    /** NULL = never expires (the program's certificate_validity_months was NULL). */
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    status: certificateStatus("status").notNull().default("valid"),
    /** The database's eligibility evaluation at issuance (immutable). */
    requirementsSnapshot: jsonb("requirements_snapshot").notNull(),
    issuedByUserId: uuid("issued_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: uuid("revoked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    revocationReason: text("revocation_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    // The enrollment must be in THIS organization and belong to THIS learner.
    foreignKey({
      name: "certificates_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId, t.learnerUserId],
      foreignColumns: [enrollments.organizationId, enrollments.id, enrollments.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "certificates_program_fk",
      columns: [t.organizationId, t.programId],
      foreignColumns: [programs.organizationId, programs.id],
    }).onDelete("cascade"),
    unique("certificates_number_key").on(t.certificateNumber),
    unique("certificates_verification_code_key").on(t.verificationCode),
    // Stage 11.7: target of certificate_documents_certificate_fk (same organization).
    unique("certificates_organization_id_id_key").on(t.organizationId, t.id),
    // At most ONE valid certificate per enrollment (revoked ones are history). The final
    // protection against two simultaneous issuances.
    uniqueIndex("certificates_one_valid_key")
      .on(t.organizationId, t.enrollmentId)
      .where(sql`${t.status} = 'valid'`),
    // Covers certificates_enrollment_fk; an enrollment's certificates (all statuses).
    index("certificates_enrollment_idx").on(t.organizationId, t.enrollmentId, t.learnerUserId),
    // Covers certificates_program_fk.
    index("certificates_program_idx").on(t.organizationId, t.programId),
    // Lists by status and expiry (e.g. "expiring soon" reports later).
    index("certificates_status_expiry_idx").on(t.organizationId, t.status, t.expiresAt),
    // Stage 11.10: the certificate register's default order (newest first, id tie-breaker).
    index("certificates_org_issued_idx").on(t.organizationId, t.issuedAt.desc(), t.id),
    check(
      "certificates_number_format",
      sql`${t.certificateNumber} ~ '^CT-[0-9]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$'`,
    ),
    check(
      "certificates_code_format",
      sql`${t.verificationCode} ~ '^[0-9A-F]{4}(-[0-9A-F]{4}){5}$'`,
    ),
    check("certificates_title_length", sql`char_length(${t.title}) BETWEEN 1 AND 200`),
    check(
      "certificates_expiry_after_issue",
      sql`${t.expiresAt} IS NULL OR ${t.expiresAt} > ${t.issuedAt}`,
    ),
    check("certificates_snapshot_object", sql`jsonb_typeof(${t.requirementsSnapshot}) = 'object'`),
    check(
      "certificates_revocation",
      sql`(${t.status} = 'valid' AND ${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL
            AND ${t.revocationReason} IS NULL)
       OR (${t.status} = 'revoked' AND ${t.revokedAt} IS NOT NULL
            AND ${t.revocationReason} ~ '[^[:space:]]' AND char_length(${t.revocationReason}) <= 1000)`,
    ),
    // Stage 11.9: a revocation reason is 5-500 characters, already trimmed, one line, no
    // control characters (the same rule as app.revoke_certificate and the form).
    check(
      "certificates_revocation_reason_format",
      sql`${t.revocationReason} IS NULL
       OR (char_length(${t.revocationReason}) BETWEEN 5 AND 500
           AND ${t.revocationReason} !~ '^[[:space:]]|[[:space:]]$'
           AND ${t.revocationReason} !~ '[[:cntrl:]]')`,
    ),
  ],
);

// ---------------------------------------------------------------------------------------------
// Stage 11.7: the certificate's PDF document. Generated on the FIRST download (by the learner or
// a manager) and stored through the Stage 9 storage layer ("files" area); later downloads reuse
// it. ONE document per certificate, never changed. The storage key is generated by PostgreSQL
// ("<organization id>/<random uuid v4>") and is internal: never sent to a browser. The app role
// has NO privileges on this table - only the trusted functions in drizzle/0031 read or write it.

export const certificateDocuments = pgTable(
  "certificate_documents",
  {
    certificateId: uuid("certificate_id").primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    storageKey: text("storage_key").notNull(),
    /** Hex SHA-256 of the stored PDF. */
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: "certificate_documents_certificate_fk",
      columns: [t.organizationId, t.certificateId],
      foreignColumns: [certificates.organizationId, certificates.id],
    }).onDelete("cascade"),
    unique("certificate_documents_storage_key_key").on(t.storageKey),
    // Covers certificate_documents_certificate_fk.
    index("certificate_documents_organization_idx").on(t.organizationId, t.certificateId),
    check(
      "certificate_documents_storage_key_format",
      sql`${t.storageKey} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'`,
    ),
    check("certificate_documents_sha256_format", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
    check("certificate_documents_size", sql`${t.sizeBytes} > 0 AND ${t.sizeBytes} <= 1048576`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Stage 11.8: certificate expiry FLAGS - a record of which expiry thresholds the scheduled job
// has already processed for each certificate (at most once per certificate and threshold).
// The certificate's STATE is never read from here: valid / expiring soon / expired / revoked is
// always calculated from status + expires_at against the database clock
// (app.certificate_state, app.certificate_expiry_window). A flag is a fact ("this certificate
// crossed its 30-day threshold at T") and cannot become wrong: expires_at never changes
// (certificates_guard). Written only by app.flag_certificate_expiry (drizzle/0032), together with
// its audit event; the app role cannot read or write the table directly.

export const CERTIFICATE_EXPIRY_FLAGS = [
  "expiring_90",
  "expiring_60",
  "expiring_30",
  "expired",
] as const;
export type CertificateExpiryFlag = (typeof CERTIFICATE_EXPIRY_FLAGS)[number];
export const certificateExpiryFlag = pgEnum("certificate_expiry_flag", CERTIFICATE_EXPIRY_FLAGS);

export const certificateExpiryFlags = pgTable(
  "certificate_expiry_flags",
  {
    certificateId: uuid("certificate_id").notNull(),
    organizationId: uuid("organization_id").notNull(),
    flag: certificateExpiryFlag("flag").notNull(),
    /** The certificate's expiry when flagged (copied for the record; it never changes). */
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** Whole days left when flagged (<= 0 for "expired"). */
    daysRemaining: integer("days_remaining").notNull(),
    flaggedAt: timestamp("flagged_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "certificate_expiry_flags_pkey", columns: [t.certificateId, t.flag] }),
    foreignKey({
      name: "certificate_expiry_flags_certificate_fk",
      columns: [t.organizationId, t.certificateId],
      foreignColumns: [certificates.organizationId, certificates.id],
    }).onDelete("cascade"),
    // Covers certificate_expiry_flags_certificate_fk; an organization's flags.
    index("certificate_expiry_flags_organization_idx").on(t.organizationId, t.certificateId),
    check(
      "certificate_expiry_flags_days",
      sql`(${t.flag} = 'expired' AND ${t.daysRemaining} <= 0)
       OR (${t.flag} = 'expiring_30' AND ${t.daysRemaining} BETWEEN 1 AND 30)
       OR (${t.flag} = 'expiring_60' AND ${t.daysRemaining} BETWEEN 31 AND 60)
       OR (${t.flag} = 'expiring_90' AND ${t.daysRemaining} BETWEEN 61 AND 90)`,
    ),
  ],
);

// ---------------------------------------------------------------------------------------------
// Stage 12.6: report EXPORTS - one row per export (CSV/PDF report or evidence pack), whatever
// builds it (during the request or in the background). The row is the job AND its history:
//   queued -> running -> ready -> expired          (the file is kept 7 days after completion)
//   queued/running -> failed                       (final, with a safe code)
//   running -> queued                              (retry after a temporary failure, max 3 attempts)
// The file itself lives in storage under storage_key ("<organization id>/<random uuid v4>",
// generated by PostgreSQL). Report rows and file contents are NEVER stored here. The app role
// has NO privileges on this table: everything goes through the trusted functions in
// drizzle/0036, and a guard trigger enforces the lifecycle for every role.

export {
  REPORT_EXPORT_FAILURE_CODES,
  REPORT_EXPORT_FORMATS,
  REPORT_EXPORT_SCOPES,
  REPORT_EXPORT_STATUSES,
  REPORT_EXPORT_TYPES,
  type ReportExportFailureCode,
  type ReportExportFormat,
  type ReportExportScope,
  type ReportExportStatus,
  type ReportExportType,
};
export const reportExportScope = pgEnum("report_export_scope", REPORT_EXPORT_SCOPES);
export const reportExportType = pgEnum("report_export_type", REPORT_EXPORT_TYPES);
export const reportExportFormat = pgEnum("report_export_format", REPORT_EXPORT_FORMATS);
export const reportExportStatus = pgEnum("report_export_status", REPORT_EXPORT_STATUSES);

export const reportExports = pgTable(
  "report_exports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    requestedByUserId: uuid("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    scope: reportExportScope("scope").notNull(),
    reportType: reportExportType("report_type").notNull(),
    format: reportExportFormat("format").notNull(),
    /** Evidence packs only: the enrollment. */
    enrollmentId: uuid("enrollment_id"),
    /** The validated filters (ids, enum values, dates, short search text). Never returned to others. */
    parameters: jsonb("parameters").notNull().default({}),
    /** sha256 of organization + requester + scope + type + format + enrollment + parameters. */
    requestHash: text("request_hash").notNull(),
    status: reportExportStatus("status").notNull().default("queued"),
    attempts: smallint("attempts").notNull().default(0),
    maxAttempts: smallint("max_attempts").notNull().default(3),
    /** The current worker claim (running only). */
    claimToken: uuid("claim_token"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /** A retried job is not claimed before this time (1 minute, then 5 minutes). */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    failureCode: text("failure_code"),
    rowCount: integer("row_count"),
    sizeBytes: integer("size_bytes"),
    sha256: text("sha256"),
    storageKey: text("storage_key"),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    fileDeletedAt: timestamp("file_deleted_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "report_exports_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId],
      foreignColumns: [enrollments.organizationId, enrollments.id],
    }).onDelete("cascade"),
    unique("report_exports_storage_key_key").on(t.storageKey),
    // Target of composite foreign keys (notifications, report_schedule_runs; Stage 15).
    unique("report_exports_organization_id_id_key").on(t.organizationId, t.id),
    // Duplicate protection: one queued/running export per identical request.
    uniqueIndex("report_exports_active_request_key")
      .on(t.requestHash)
      .where(sql`${t.status} IN ('queued', 'running')`),
    // Covers organization_id's foreign key; "my exports"; active jobs per user and organization.
    index("report_exports_organization_requester_idx").on(
      t.organizationId,
      t.requestedByUserId,
      t.createdAt.desc(),
    ),
    // Claiming (oldest queued / stale running first).
    index("report_exports_status_created_idx").on(t.status, t.createdAt),
    // Expiry and clean-up.
    index("report_exports_status_expires_idx").on(t.status, t.expiresAt),
    check(
      "report_exports_type_scope",
      sql`(${t.reportType} IN ('completion', 'cohorts', 'learners', 'hours_summary', 'hours_entries', 'certificates') AND ${t.scope} = 'organization')
       OR (${t.reportType} = 'my_report' AND ${t.scope} = 'own')
       OR ${t.reportType} = 'evidence_pack'`,
    ),
    check(
      "report_exports_format",
      sql`(${t.format} = 'zip') = (${t.reportType} = 'evidence_pack')`,
    ),
    check(
      "report_exports_enrollment",
      sql`(${t.enrollmentId} IS NOT NULL) = (${t.reportType} = 'evidence_pack')`,
    ),
    check(
      "report_exports_parameters",
      sql`jsonb_typeof(${t.parameters}) = 'object' AND pg_column_size(${t.parameters}) <= 2048`,
    ),
    check("report_exports_request_hash", sql`${t.requestHash} ~ '^[0-9a-f]{64}$'`),
    check(
      "report_exports_attempts",
      sql`${t.maxAttempts} BETWEEN 1 AND 3 AND ${t.attempts} BETWEEN 0 AND ${t.maxAttempts}`,
    ),
    check(
      "report_exports_failure_code",
      sql`${t.failureCode} IS NULL OR ${t.failureCode} IN ('too_many_rows', 'too_large', 'permission_lost', 'storage_unavailable', 'database_unavailable', 'storage_limit', 'timeout', 'unsupported', 'stale', 'internal')`,
    ),
    // Size per format (migration 0037): PDF 10 MiB, CSV and ZIP 25 MiB (design §10).
    check(
      "report_exports_file",
      sql`(${t.rowCount} IS NULL OR ${t.rowCount} BETWEEN 0 AND 100000)
       AND (${t.sizeBytes} IS NULL OR ${t.sizeBytes} BETWEEN 1 AND CASE WHEN ${t.format} = 'pdf' THEN 10485760 ELSE 26214400 END)
       AND (${t.sha256} IS NULL OR ${t.sha256} ~ '^[0-9a-f]{64}$')
       AND (${t.storageKey} IS NULL
            OR (${t.storageKey} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
                AND split_part(${t.storageKey}, '/', 1) = ${t.organizationId}::text))`,
    ),
    check(
      "report_exports_lifecycle",
      sql`(${t.status} = 'queued'
            AND ${t.claimToken} IS NULL AND ${t.claimedAt} IS NULL AND ${t.completedAt} IS NULL
            AND ${t.expiresAt} IS NULL AND ${t.failureCode} IS NULL AND ${t.storageKey} IS NULL
            AND ${t.rowCount} IS NULL AND ${t.sizeBytes} IS NULL AND ${t.sha256} IS NULL
            AND ${t.fileDeletedAt} IS NULL
            AND (${t.attempts} = 0) = (${t.startedAt} IS NULL)
            AND (${t.nextAttemptAt} IS NULL OR ${t.attempts} > 0))
       OR (${t.status} = 'running'
            AND ${t.claimToken} IS NOT NULL AND ${t.claimedAt} IS NOT NULL
            AND ${t.startedAt} IS NOT NULL AND ${t.attempts} >= 1 AND ${t.nextAttemptAt} IS NULL
            AND ${t.completedAt} IS NULL AND ${t.expiresAt} IS NULL AND ${t.failureCode} IS NULL
            AND ${t.storageKey} IS NULL AND ${t.rowCount} IS NULL AND ${t.sizeBytes} IS NULL
            AND ${t.sha256} IS NULL AND ${t.fileDeletedAt} IS NULL)
       OR (${t.status} IN ('ready', 'expired')
            AND ${t.claimToken} IS NULL AND ${t.nextAttemptAt} IS NULL AND ${t.failureCode} IS NULL
            AND ${t.startedAt} IS NOT NULL AND ${t.completedAt} IS NOT NULL
            AND ${t.expiresAt} = ${t.completedAt} + interval '7 days'
            AND ${t.storageKey} IS NOT NULL AND ${t.rowCount} IS NOT NULL
            AND ${t.sizeBytes} IS NOT NULL AND ${t.sha256} IS NOT NULL
            AND (${t.status} = 'expired' OR ${t.fileDeletedAt} IS NULL))
       OR (${t.status} = 'failed'
            AND ${t.failureCode} IS NOT NULL AND ${t.completedAt} IS NOT NULL
            AND ${t.claimToken} IS NULL AND ${t.nextAttemptAt} IS NULL AND ${t.expiresAt} IS NULL
            AND ${t.storageKey} IS NULL AND ${t.rowCount} IS NULL AND ${t.sizeBytes} IS NULL
            AND ${t.sha256} IS NULL AND ${t.fileDeletedAt} IS NULL)`,
    ),
  ],
);

// ---------------------------------------------------------------------------------------------
// Stage 12.9: export DOWNLOAD attempts - the shared rate limit (all app instances): at most 30
// download attempts per user and 300 per organization in any 10 minutes. Rows only live for the
// window (purged by the limiter itself and by the export clean-up). The app role has NO
// privileges on this table: app.authorize_export_download (drizzle/0039) is the only writer.
export const reportDownloadAttempts = pgTable(
  "report_download_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The organization limit (and organization_id's foreign key).
    index("report_download_attempts_organization_idx").on(t.organizationId, t.attemptedAt),
    // The user limit.
    index("report_download_attempts_user_idx").on(t.organizationId, t.userId, t.attemptedAt),
    // The purge of old rows across organizations; covers user_id's foreign key.
    index("report_download_attempts_user_fk_idx").on(t.userId),
    index("report_download_attempts_time_idx").on(t.attemptedAt),
  ],
);

// =============================================== Stage 13: trainer-written assessments
// Decided by the user on 2026-12-13. This replaces the old criteria-based assessments in the
// app. The old tables are KEPT as history.
//
// The flow:
//   1. When every required course is complete, the learner asks for an assessment ("requested").
//   2. A trainer of the cohort (or a manager) writes the questions, gives each question its
//      marks, sets the passing marks and sends them ("questions_sent").
//   3. The learner answers every question and sends the answers ("submitted").
//   4. The trainer gives each answer 0 up to its marks ("passed" or "failed"). On a pass the
//      certificate is issued automatically when the learner is eligible.
// After a fail the learner can ask again (a new request).
//
// The app role may only READ (RLS). Every change goes through the trusted functions in
// drizzle/0046, which also write the audit event and the in-app notifications.

export const ASSESSMENT_REQUEST_STATUSES = [
  "requested",
  "questions_sent",
  "submitted",
  "passed",
  "failed",
] as const;
export type AssessmentRequestStatus = (typeof ASSESSMENT_REQUEST_STATUSES)[number];
export const assessmentRequestStatus = pgEnum(
  "assessment_request_status",
  ASSESSMENT_REQUEST_STATUSES,
);
/** Up to 50 questions; each worth 1-1000 marks. */
export const MAX_REQUEST_QUESTIONS = 50;
export const MAX_QUESTION_MARKS = 1000;
export const MAX_QUESTION_LENGTH = 2000;
export const MAX_ANSWER_LENGTH = 5000;
export const MAX_FEEDBACK_LENGTH = 2000;

export const assessmentRequests = pgTable(
  "assessment_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    enrollmentId: uuid("enrollment_id").notNull(),
    learnerUserId: uuid("learner_user_id").notNull(),
    /** The enrollment's program (a copy, for lists; the cohort's program never changes). */
    programId: uuid("program_id").notNull(),
    status: assessmentRequestStatus("status").notNull().default("requested"),
    /** Sum of the questions' marks (set when the questions are sent). */
    totalMarks: integer("total_marks"),
    /** Marks needed to pass (1 - total marks). */
    passMarks: integer("pass_marks"),
    /** Sum of the marks the trainer gave (set when marked). */
    awardedMarks: integer("awarded_marks"),
    /** Optional comment from the trainer, shown to the learner with the result. */
    feedback: text("feedback"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull().defaultNow(),
    questionsSentAt: timestamp("questions_sent_at", { withTimezone: true }),
    questionsSentByUserId: uuid("questions_sent_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    markedAt: timestamp("marked_at", { withTimezone: true }),
    markedByUserId: uuid("marked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // The enrollment must be in THIS organization and belong to THIS learner.
    foreignKey({
      name: "assessment_requests_enrollment_fk",
      columns: [t.organizationId, t.enrollmentId, t.learnerUserId],
      foreignColumns: [enrollments.organizationId, enrollments.id, enrollments.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "assessment_requests_program_fk",
      columns: [t.organizationId, t.programId],
      foreignColumns: [programs.organizationId, programs.id],
    }).onDelete("cascade"),
    // Target of the questions' and notifications' foreign keys.
    unique("assessment_requests_organization_id_id_key").on(t.organizationId, t.id),
    // Covers assessment_requests_enrollment_fk.
    index("assessment_requests_enrollment_idx").on(
      t.organizationId,
      t.enrollmentId,
      t.learnerUserId,
    ),
    // Covers assessment_requests_program_fk; staff lists newest first.
    index("assessment_requests_program_idx").on(t.organizationId, t.programId, t.requestedAt),
    index("assessment_requests_status_idx").on(t.organizationId, t.status, t.requestedAt),
    index("assessment_requests_sent_by_idx").on(t.questionsSentByUserId),
    index("assessment_requests_marked_by_idx").on(t.markedByUserId),
    // At most ONE open request per enrollment, and at most one pass.
    uniqueIndex("assessment_requests_open_key")
      .on(t.organizationId, t.enrollmentId)
      .where(sql`${t.status} IN ('requested', 'questions_sent', 'submitted')`),
    uniqueIndex("assessment_requests_passed_key")
      .on(t.organizationId, t.enrollmentId)
      .where(sql`${t.status} = 'passed'`),
    check(
      "assessment_requests_marks_valid",
      sql`(${t.totalMarks} IS NULL OR ${t.totalMarks} BETWEEN 1 AND 50000)
       AND (${t.passMarks} IS NULL OR ${t.passMarks} BETWEEN 1 AND ${t.totalMarks})
       AND (${t.awardedMarks} IS NULL OR ${t.awardedMarks} BETWEEN 0 AND ${t.totalMarks})`,
    ),
    check(
      "assessment_requests_lifecycle",
      sql`(${t.status} = 'requested' AND ${t.totalMarks} IS NULL AND ${t.passMarks} IS NULL
            AND ${t.questionsSentAt} IS NULL AND ${t.submittedAt} IS NULL
            AND ${t.markedAt} IS NULL AND ${t.awardedMarks} IS NULL)
       OR (${t.status} = 'questions_sent' AND ${t.totalMarks} IS NOT NULL
            AND ${t.passMarks} IS NOT NULL AND ${t.questionsSentAt} IS NOT NULL
            AND ${t.submittedAt} IS NULL AND ${t.markedAt} IS NULL AND ${t.awardedMarks} IS NULL)
       OR (${t.status} = 'submitted' AND ${t.totalMarks} IS NOT NULL
            AND ${t.passMarks} IS NOT NULL AND ${t.questionsSentAt} IS NOT NULL
            AND ${t.submittedAt} IS NOT NULL AND ${t.markedAt} IS NULL
            AND ${t.awardedMarks} IS NULL)
       OR (${t.status} IN ('passed', 'failed') AND ${t.totalMarks} IS NOT NULL
            AND ${t.passMarks} IS NOT NULL AND ${t.questionsSentAt} IS NOT NULL
            AND ${t.submittedAt} IS NOT NULL AND ${t.markedAt} IS NOT NULL
            AND ${t.awardedMarks} IS NOT NULL
            AND (${t.status} = 'passed') = (${t.awardedMarks} >= ${t.passMarks}))`,
    ),
    check(
      "assessment_requests_feedback_length",
      sql`${t.feedback} IS NULL OR char_length(${t.feedback}) BETWEEN 1 AND 2000`,
    ),
    // Nobody assesses themselves (also refused by the functions).
    check(
      "assessment_requests_no_self",
      sql`${t.questionsSentByUserId} IS DISTINCT FROM ${t.learnerUserId}
       AND ${t.markedByUserId} IS DISTINCT FROM ${t.learnerUserId}`,
    ),
  ],
);

export const assessmentRequestQuestions = pgTable(
  "assessment_request_questions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    requestId: uuid("request_id").notNull(),
    /** 1-based order (1-50). */
    position: smallint("position").notNull(),
    question: text("question").notNull(),
    /** What the question is worth (1-1000). */
    marks: integer("marks").notNull(),
    /** The learner's answer (set when the answers are sent). */
    answer: text("answer"),
    /** The trainer's marks for the answer, 0 - marks (set when marked). */
    awardedMarks: integer("awarded_marks"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: "assessment_request_questions_request_fk",
      columns: [t.organizationId, t.requestId],
      foreignColumns: [assessmentRequests.organizationId, assessmentRequests.id],
    }).onDelete("cascade"),
    // Covers the foreign key above.
    uniqueIndex("assessment_request_questions_position_key").on(
      t.organizationId,
      t.requestId,
      t.position,
    ),
    check("assessment_request_questions_position_range", sql`${t.position} BETWEEN 1 AND 50`),
    check(
      "assessment_request_questions_question_valid",
      sql`char_length(btrim(${t.question})) BETWEEN 1 AND 2000`,
    ),
    check("assessment_request_questions_marks_range", sql`${t.marks} BETWEEN 1 AND 1000`),
    check(
      "assessment_request_questions_answer_length",
      sql`${t.answer} IS NULL OR char_length(${t.answer}) <= 5000`,
    ),
    check(
      "assessment_request_questions_awarded_range",
      sql`${t.awardedMarks} IS NULL OR ${t.awardedMarks} BETWEEN 0 AND ${t.marks}`,
    ),
  ],
);

// ------------------------------------------------------------------------ notifications
// In-app notifications (bell in the top bar). Only the trusted assessment functions and the
// reminder job (app.create_due_reminders, drizzle/0058) create them. A user reads and marks as read only their OWN notifications of the current organization.

export const NOTIFICATION_KINDS = [
  "assessment_requested",
  "assessment_questions_sent",
  "assessment_submitted",
  "assessment_marked",
  // Stage 15: reminders. Not to be USED inside migration 0058 itself (new enum values).
  "certificate_expiry",
  "cohort_ending",
  // Stage 15 automation (drizzle/0060). Not to be USED inside migration 0060 itself.
  "training_overdue",
  "overdue_summary",
  "scheduled_report",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
export const notificationKind = pgEnum("notification_kind", NOTIFICATION_KINDS);

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    kind: notificationKind("kind").notNull(),
    /** One line, written by the database, e.g. "Asha Patel asked for an assessment". */
    title: text("title").notNull(),
    assessmentRequestId: uuid("assessment_request_id"),
    /** What a reminder is about (Stage 15): a certificate or a cohort, never both. */
    certificateId: uuid("certificate_id"),
    cohortId: uuid("cohort_id"),
    /**
     * Only for reminders: what makes one unique for its user, e.g. "certificate:<id>:30" or
     * "cohort:<id>:2026-12-31". Ids and dates only.
     */
    reminderKey: text("reminder_key"),
    /** A scheduled-report notice (Stage 15): the export it is about. */
    reportExportId: uuid("report_export_id"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // Target of composite foreign keys (email_deliveries, Stage 15).
    unique("notifications_organization_id_id_key").on(t.organizationId, t.id),
    // The user must be a member of THIS organization; removing the member removes the rows.
    foreignKey({
      name: "notifications_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [memberships.organizationId, memberships.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "notifications_request_fk",
      columns: [t.organizationId, t.assessmentRequestId],
      foreignColumns: [assessmentRequests.organizationId, assessmentRequests.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "notifications_certificate_fk",
      columns: [t.organizationId, t.certificateId],
      foreignColumns: [certificates.organizationId, certificates.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "notifications_cohort_fk",
      columns: [t.organizationId, t.cohortId],
      foreignColumns: [cohorts.organizationId, cohorts.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "notifications_report_export_fk",
      columns: [t.organizationId, t.reportExportId],
      foreignColumns: [reportExports.organizationId, reportExports.id],
    }).onDelete("cascade"),
    // The final protection against a second copy of the same reminder.
    uniqueIndex("notifications_reminder_key")
      .on(t.organizationId, t.userId, t.reminderKey)
      .where(sql`${t.reminderKey} IS NOT NULL`),
    // Cover the two foreign keys above.
    index("notifications_certificate_idx").on(t.organizationId, t.certificateId),
    index("notifications_cohort_idx").on(t.organizationId, t.cohortId),
    index("notifications_report_export_idx").on(t.organizationId, t.reportExportId),
    // Covers notifications_member_fk; the user's list, newest first.
    index("notifications_user_idx").on(t.organizationId, t.userId, t.createdAt),
    // Covers notifications_request_fk.
    index("notifications_request_idx").on(t.organizationId, t.assessmentRequestId),
    check("notifications_title_length", sql`char_length(${t.title}) BETWEEN 1 AND 300`),
    // A reminder has a key and exactly one subject (certificate, cohort or report export) -
    // except the weekly overdue summary (key overdue-summary:*), which has none. Every other
    // notification has neither key nor subject.
    check(
      "notifications_reminder",
      sql`(${t.reminderKey} IS NULL AND ${t.certificateId} IS NULL
            AND ${t.cohortId} IS NULL AND ${t.reportExportId} IS NULL)
       OR (${t.reminderKey} IS NOT NULL AND char_length(${t.reminderKey}) BETWEEN 1 AND 100
           AND ${t.assessmentRequestId} IS NULL
           AND (num_nonnulls(${t.certificateId}, ${t.cohortId}, ${t.reportExportId}) = 1
                OR (${t.reminderKey} LIKE 'overdue-summary:%'
                    AND num_nonnulls(${t.certificateId}, ${t.cohortId}, ${t.reportExportId}) = 0)))`,
    ),
  ],
);

// ------------------------------------------------------------------- integrations (Stage 13)
// External integrations: inbound webhooks and the machine-to-machine API
// (docs/stage-13-integrations-design.md). Row-level security, privileges and every function are
// hand-written in drizzle/0048-0050. The app role may only READ integrations, API clients and
// events of its organization (owners and admins); it never reads signing-secret ciphertext or
// idempotency keys. The three integration login roles have NO table privileges at all: they
// only execute their own SECURITY DEFINER functions.

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

export const INTEGRATION_STATUSES = ["active", "disabled", "archived"] as const;
export type IntegrationStatus = (typeof INTEGRATION_STATUSES)[number];
export const integrationStatus = pgEnum("integration_status", INTEGRATION_STATUSES);

/** Scopes an integration may hold (Cognito resource server `credentialtrack-api`). */
export const INTEGRATION_SCOPES = [
  "events.read",
  "events.replay",
  "members.read",
  "enrollments.read",
  "enrollments.write",
  "certificates.read",
] as const;
export type IntegrationScope = (typeof INTEGRATION_SCOPES)[number];

/** Inbound webhook event types (strict catalogue, design Section 8). */
export const INTEGRATION_EVENT_TYPES = ["ping", "enrollment.requested"] as const;
export type IntegrationEventType = (typeof INTEGRATION_EVENT_TYPES)[number];

export const integrations = pgTable(
  "integrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    /** Random public identifier used in webhook URLs (`int_` + 22 characters). */
    publicId: text("public_id").notNull(),
    name: text("name").notNull(),
    provider: text("provider").notNull().default("generic_hmac_v1"),
    status: integrationStatus("status").notNull().default("active"),
    /** The Owner/Admin the integration acts as (design D3); guarded by a memberships trigger. */
    actingUserId: uuid("acting_user_id").notNull(),
    scopes: text("scopes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    allowedEventTypes: text("allowed_event_types")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Optional per-integration rate-limit overrides (requests per minute). */
    rateLimits: jsonb("rate_limits").notNull().default({}),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    unique("integrations_public_id_key").on(t.publicId),
    unique("integrations_organization_id_id_key").on(t.organizationId, t.id),
    // The acting member must be a member of THIS organization (no cascade: the guard trigger
    // asks for a reassignment first).
    foreignKey({
      name: "integrations_acting_member_fk",
      columns: [t.organizationId, t.actingUserId],
      foreignColumns: [memberships.organizationId, memberships.userId],
    }),
    // Covers integrations_acting_member_fk; the membership guard trigger.
    index("integrations_acting_member_idx").on(t.organizationId, t.actingUserId),
    index("integrations_created_by_idx").on(t.createdByUserId),
    check("integrations_public_id_format", sql`${t.publicId} ~ '^int_[A-Za-z0-9]{22}$'`),
    check(
      "integrations_name_valid",
      sql`char_length(btrim(${t.name})) BETWEEN 1 AND 100 AND ${t.name} !~ '[[:cntrl:]]'`,
    ),
    check("integrations_provider", sql`${t.provider} IN ('generic_hmac_v1')`),
    check(
      "integrations_scopes_valid",
      sql`${t.scopes} <@ ARRAY['events.read', 'events.replay', 'members.read', 'enrollments.read', 'enrollments.write', 'certificates.read']::text[]
       AND array_position(${t.scopes}, NULL) IS NULL`,
    ),
    check(
      "integrations_event_types_valid",
      sql`${t.allowedEventTypes} <@ ARRAY['ping', 'enrollment.requested']::text[]
       AND array_position(${t.allowedEventTypes}, NULL) IS NULL`,
    ),
    check(
      "integrations_rate_limits_valid",
      sql`jsonb_typeof(${t.rateLimits}) = 'object' AND pg_column_size(${t.rateLimits}) <= 512`,
    ),
    check(
      "integrations_lifecycle",
      sql`(${t.status} = 'active' AND ${t.disabledAt} IS NULL AND ${t.archivedAt} IS NULL)
       OR (${t.status} = 'disabled' AND ${t.disabledAt} IS NOT NULL AND ${t.archivedAt} IS NULL)
       OR (${t.status} = 'archived' AND ${t.archivedAt} IS NOT NULL)`,
    ),
  ],
);

/** Cognito app clients of an integration (no secret is ever stored). */
export const integrationApiClients = pgTable(
  "integration_api_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    cognitoClientId: text("cognito_client_id").notNull(),
    status: text("status").notNull().default("active"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("integration_api_clients_cognito_client_id_key").on(t.cognitoClientId),
    foreignKey({
      name: "integration_api_clients_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    // Covers the foreign key above; the clients of one integration.
    index("integration_api_clients_integration_idx").on(t.organizationId, t.integrationId),
    index("integration_api_clients_created_by_idx").on(t.createdByUserId),
    check(
      "integration_api_clients_client_id_format",
      sql`${t.cognitoClientId} ~ '^[A-Za-z0-9_+]{1,128}$'`,
    ),
    check(
      "integration_api_clients_lifecycle",
      sql`(${t.status} = 'active' AND ${t.revokedAt} IS NULL)
       OR (${t.status} = 'revoked' AND ${t.revokedAt} IS NOT NULL)`,
    ),
  ],
);

/** Webhook signing secrets, KMS envelope-encrypted (design Section 6). */
export const integrationSigningSecrets = pgTable(
  "integration_signing_secrets",
  {
    /** Chosen by the web app before encryption: it is part of the KMS encryption context. */
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    version: smallint("version").notNull(),
    status: text("status").notNull().default("active"),
    kmsKeyArn: text("kms_key_arn"),
    encryptedDataKey: bytea("encrypted_data_key"),
    iv: bytea("iv"),
    ciphertext: bytea("ciphertext"),
    authTag: bytea("auth_tag"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    retireAt: timestamp("retire_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("integration_signing_secrets_version_key").on(t.integrationId, t.version),
    foreignKey({
      name: "integration_signing_secrets_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    // Covers the foreign key above; the active secrets of one integration.
    index("integration_signing_secrets_integration_idx").on(
      t.organizationId,
      t.integrationId,
      t.status,
    ),
    index("integration_signing_secrets_created_by_idx").on(t.createdByUserId),
    check("integration_signing_secrets_version_range", sql`${t.version} BETWEEN 1 AND 32000`),
    check(
      "integration_signing_secrets_lifecycle",
      sql`(${t.status} = 'active' AND ${t.retireAt} IS NULL AND ${t.revokedAt} IS NULL)
       OR (${t.status} = 'retiring' AND ${t.retireAt} IS NOT NULL AND ${t.revokedAt} IS NULL)
       OR (${t.status} = 'revoked' AND ${t.revokedAt} IS NOT NULL)`,
    ),
    // A revoked secret keeps no key material; a usable one has all of it, with fixed sizes.
    check(
      "integration_signing_secrets_material",
      sql`(${t.status} = 'revoked' AND ${t.kmsKeyArn} IS NULL AND ${t.encryptedDataKey} IS NULL
            AND ${t.iv} IS NULL AND ${t.ciphertext} IS NULL AND ${t.authTag} IS NULL)
       OR (${t.status} <> 'revoked'
            AND ${t.kmsKeyArn} ~ '^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]{1,128}$'
            AND octet_length(${t.encryptedDataKey}) BETWEEN 1 AND 1024
            AND octet_length(${t.iv}) = 12 AND octet_length(${t.authTag}) = 16
            AND octet_length(${t.ciphertext}) BETWEEN 1 AND 256)`,
    ),
  ],
);

export const INBOUND_EVENT_STATUSES = [
  "pending",
  "processing",
  "retrying",
  "succeeded",
  "failed",
  "dead_lettered",
] as const;
export type InboundEventStatus = (typeof INBOUND_EVENT_STATUSES)[number];
export const inboundEventStatus = pgEnum("inbound_event_status", INBOUND_EVENT_STATUSES);

/** Verified inbound webhook events: PostgreSQL is the authoritative queue (design Section 10). */
export const inboundEvents = pgTable(
  "inbound_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    deliveryId: text("delivery_id").notNull(),
    eventType: text("event_type").notNull(),
    /** The validated event data (ids only); NULL after the 30-day purge. */
    payload: jsonb("payload"),
    payloadSha256: text("payload_sha256").notNull(),
    /** The signing secret that verified the request (history only). */
    signingSecretId: uuid("signing_secret_id"),
    status: inboundEventStatus("status").notNull().default("pending"),
    attempts: smallint("attempts").notNull().default(0),
    maxAttempts: smallint("max_attempts").notNull().default(6),
    replayCount: smallint("replay_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    claimToken: uuid("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    /** Ids and result codes only (e.g. the enrollment id). */
    resultRef: jsonb("result_ref"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: updatedAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    payloadPurgedAt: timestamp("payload_purged_at", { withTimezone: true }),
  },
  (t) => [
    unique("inbound_events_delivery_key").on(t.integrationId, t.deliveryId),
    unique("inbound_events_organization_id_id_key").on(t.organizationId, t.id),
    foreignKey({
      name: "inbound_events_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    // Covers the foreign key above; one integration's events, newest first.
    index("inbound_events_integration_idx").on(t.organizationId, t.integrationId, t.receivedAt),
    // 0055: all events of an organization, newest first (the integration is optional there).
    index("inbound_events_received_idx").on(t.organizationId, t.receivedAt, t.id),
    // Claiming due events; reclaiming expired leases.
    index("inbound_events_due_idx").on(t.status, t.nextAttemptAt),
    index("inbound_events_lease_idx").on(t.status, t.leaseExpiresAt),
    // Retention clean-up.
    index("inbound_events_completed_idx").on(t.status, t.completedAt),
    check("inbound_events_delivery_id_format", sql`${t.deliveryId} ~ '^[A-Za-z0-9._:-]{1,100}$'`),
    check("inbound_events_event_type", sql`${t.eventType} IN ('ping', 'enrollment.requested')`),
    check(
      "inbound_events_payload",
      sql`${t.payload} IS NULL OR (jsonb_typeof(${t.payload}) = 'object' AND pg_column_size(${t.payload}) <= 65536)`,
    ),
    check("inbound_events_payload_sha256", sql`${t.payloadSha256} ~ '^[0-9a-f]{64}$'`),
    check(
      "inbound_events_attempts",
      sql`${t.maxAttempts} BETWEEN 1 AND 10 AND ${t.attempts} BETWEEN 0 AND ${t.maxAttempts}
       AND ${t.replayCount} BETWEEN 0 AND 100`,
    ),
    check(
      "inbound_events_error_code",
      sql`${t.lastErrorCode} IS NULL OR ${t.lastErrorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      "inbound_events_result_ref",
      sql`${t.resultRef} IS NULL OR (jsonb_typeof(${t.resultRef}) = 'object' AND pg_column_size(${t.resultRef}) <= 1024)`,
    ),
    check(
      "inbound_events_lifecycle",
      sql`(${t.status} = 'processing'
            AND ${t.claimToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL
            AND ${t.completedAt} IS NULL AND ${t.attempts} >= 1)
       OR (${t.status} IN ('pending', 'retrying')
            AND ${t.claimToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NULL)
       OR (${t.status} IN ('succeeded', 'failed', 'dead_lettered')
            AND ${t.claimToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NOT NULL)`,
    ),
    check("inbound_events_purge", sql`(${t.payloadPurgedAt} IS NULL) = (${t.payload} IS NOT NULL)`),
  ],
);

/** One row per processing attempt (codes only, never payloads or messages). */
export const inboundEventAttempts = pgTable(
  "inbound_event_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    eventId: uuid("event_id").notNull(),
    attemptNo: smallint("attempt_no").notNull(),
    replayNo: smallint("replay_no").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    outcome: text("outcome"),
    errorCode: text("error_code"),
  },
  (t) => [
    // Covers the foreign key below.
    unique("inbound_event_attempts_key").on(t.organizationId, t.eventId, t.replayNo, t.attemptNo),
    foreignKey({
      name: "inbound_event_attempts_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [inboundEvents.organizationId, inboundEvents.id],
    }).onDelete("cascade"),
    check("inbound_event_attempts_attempt_no", sql`${t.attemptNo} BETWEEN 1 AND 10`),
    check(
      "inbound_event_attempts_outcome",
      sql`(${t.outcome} IS NULL AND ${t.finishedAt} IS NULL)
       OR (${t.outcome} IN ('succeeded', 'transient_error', 'permanent_error', 'lease_expired')
            AND ${t.finishedAt} IS NOT NULL)`,
    ),
    check(
      "inbound_event_attempts_error_code",
      sql`${t.errorCode} IS NULL OR ${t.errorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
  ],
);

/** Idempotency keys of the external API's write endpoints (24 hours). */
export const apiIdempotencyKeys = pgTable(
  "api_idempotency_keys",
  {
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    key: text("key").notNull(),
    methodPath: text("method_path").notNull(),
    requestSha256: text("request_sha256").notNull(),
    status: text("status").notNull().default("in_progress"),
    responseStatus: smallint("response_status"),
    responseBody: jsonb("response_body"),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    // Also covers the foreign key below.
    primaryKey({
      name: "api_idempotency_keys_pkey",
      columns: [t.organizationId, t.integrationId, t.key],
    }),
    foreignKey({
      name: "api_idempotency_keys_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    index("api_idempotency_keys_expires_idx").on(t.expiresAt),
    check("api_idempotency_keys_key_format", sql`${t.key} ~ '^[A-Za-z0-9._:-]{1,100}$'`),
    check("api_idempotency_keys_method_path", sql`char_length(${t.methodPath}) BETWEEN 1 AND 200`),
    check("api_idempotency_keys_request_sha256", sql`${t.requestSha256} ~ '^[0-9a-f]{64}$'`),
    check(
      "api_idempotency_keys_lifecycle",
      sql`(${t.status} = 'in_progress' AND ${t.responseStatus} IS NULL AND ${t.responseBody} IS NULL)
       OR (${t.status} = 'completed' AND ${t.responseStatus} BETWEEN 100 AND 599)`,
    ),
    check(
      "api_idempotency_keys_response_body",
      sql`${t.responseBody} IS NULL OR pg_column_size(${t.responseBody}) <= 8192`,
    ),
  ],
);

/**
 * Stage 13.2: durable Cognito clean-up records (drizzle/0051). The web app reserves a task
 * BEFORE it creates a Cognito app client (named ct-<task id>) and a trigger adds one when an API
 * client is revoked, so a Cognito client is never forgotten - not after a failed save, a failed
 * delete or a restart. PostgreSQL alone decides which clients the API accepts; these tasks only
 * tidy Cognito. No secret material is ever stored here.
 */
export const integrationCognitoTasks = pgTable(
  "integration_cognito_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    /** create: a reserved app client (ct-<id>); delete: a revoked client to remove. */
    kind: text("kind").notNull(),
    cognitoClientId: text("cognito_client_id"),
    state: text("state").notNull().default("open"),
    outcome: text("outcome"),
    attempts: smallint("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    /** create only: the reservation can be confirmed until then. */
    reserveExpiresAt: timestamp("reserve_expires_at", { withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "integration_cognito_tasks_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    // Covers the foreign key above; the tasks of one integration.
    index("integration_cognito_tasks_integration_idx").on(t.organizationId, t.integrationId),
    index("integration_cognito_tasks_created_by_idx").on(t.createdByUserId),
    // Due tasks of one organization (the web runner) and overall (the 13.8 worker).
    index("integration_cognito_tasks_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.state} = 'open'`),
    // At most one unfinished delete task per Cognito client.
    uniqueIndex("integration_cognito_tasks_open_delete_key")
      .on(t.cognitoClientId)
      .where(sql`${t.kind} = 'delete' AND ${t.state} <> 'done'`),
    check("integration_cognito_tasks_kind", sql`${t.kind} IN ('create', 'delete')`),
    check(
      "integration_cognito_tasks_state",
      sql`${t.state} IN ('open', 'done', 'needs_attention')`,
    ),
    check(
      "integration_cognito_tasks_client_id_format",
      sql`${t.cognitoClientId} IS NULL OR ${t.cognitoClientId} ~ '^[A-Za-z0-9_+]{1,128}$'`,
    ),
    check(
      "integration_cognito_tasks_kind_fields",
      sql`(${t.kind} = 'delete' AND ${t.cognitoClientId} IS NOT NULL AND ${t.reserveExpiresAt} IS NULL)
       OR (${t.kind} = 'create' AND ${t.reserveExpiresAt} IS NOT NULL)`,
    ),
    check("integration_cognito_tasks_attempts", sql`${t.attempts} BETWEEN 0 AND 10`),
    check(
      "integration_cognito_tasks_lease",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)`,
    ),
    check(
      "integration_cognito_tasks_lifecycle",
      sql`(${t.state} = 'done' AND ${t.completedAt} IS NOT NULL AND ${t.leaseToken} IS NULL
            AND ${t.outcome} IN ('confirmed', 'not_created', 'deleted', 'already_gone'))
       OR (${t.state} <> 'done' AND ${t.completedAt} IS NULL AND ${t.outcome} IS NULL)`,
    ),
    check(
      "integration_cognito_tasks_error_code",
      sql`${t.lastErrorCode} IS NULL OR ${t.lastErrorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
  ],
);

/**
 * Stage 13.2 follow-up (0053): every Cognito client-SECRET change (rotation add / delete) is
 * recorded here BEFORE Cognito is called and finished afterwards; a recovery runner completes
 * or reverts what a request could not. Only Cognito secret IDs are stored, never values.
 * No grant for the web app: SECURITY DEFINER functions only (design: rotation-recovery 5.3).
 */
export const integrationApiSecretOps = pgTable(
  "integration_api_secret_ops",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    apiClientId: uuid("api_client_id").notNull(),
    cognitoClientId: text("cognito_client_id").notNull(),
    /** add: a second secret (rotation); delete: remove one secret (finish rotation). */
    kind: text("kind").notNull(),
    state: text("state").notNull().default("pending"),
    outcome: text("outcome"),
    /** The secret IDs that existed when the operation began (1-2). */
    knownSecretIds: text("known_secret_ids").array().notNull(),
    /** delete: the secret to delete; add: the new secret once recorded (outcome added). */
    secretId: text("secret_id"),
    attempts: smallint("attempts").notNull().default(1),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastErrorCode: text("last_error_code"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    requestedByUserId: uuid("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "integration_api_secret_ops_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "integration_api_secret_ops_api_client_fk",
      columns: [t.apiClientId],
      foreignColumns: [integrationApiClients.id],
    }).onDelete("cascade"),
    // Covers the foreign key above; the operations of one integration.
    index("integration_api_secret_ops_integration_idx").on(t.organizationId, t.integrationId),
    // Covers the api_client_id foreign key; the recorded secrets of one client.
    index("integration_api_secret_ops_api_client_idx").on(t.apiClientId),
    index("integration_api_secret_ops_requested_by_idx").on(t.requestedByUserId),
    index("integration_api_secret_ops_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.state} = 'pending'`),
    // At most one unfinished secret change per API client (no concurrent rotations).
    uniqueIndex("integration_api_secret_ops_open_key")
      .on(t.apiClientId)
      .where(sql`${t.state} <> 'done'`),
    check("integration_api_secret_ops_kind", sql`${t.kind} IN ('add', 'delete')`),
    check(
      "integration_api_secret_ops_state",
      sql`${t.state} IN ('pending', 'needs_attention', 'done')`,
    ),
    check(
      "integration_api_secret_ops_client_id_format",
      sql`${t.cognitoClientId} ~ '^[A-Za-z0-9_+]{1,128}$'`,
    ),
    check(
      "integration_api_secret_ops_known_ids",
      sql`cardinality(${t.knownSecretIds}) BETWEEN 1 AND 2
       AND array_to_string(${t.knownSecretIds}, ',', '') ~ CASE cardinality(${t.knownSecretIds}) WHEN 1 THEN '^[A-Za-z0-9_+=:.-]{1,128}$' ELSE '^[A-Za-z0-9_+=:.-]{1,128},[A-Za-z0-9_+=:.-]{1,128}$' END`,
    ),
    check(
      "integration_api_secret_ops_secret_id_format",
      sql`${t.secretId} IS NULL OR ${t.secretId} ~ '^[A-Za-z0-9_+=:.-]{1,128}$'`,
    ),
    check(
      "integration_api_secret_ops_kind_fields",
      sql`(${t.kind} = 'delete' AND ${t.secretId} IS NOT NULL)
       OR (${t.kind} = 'add' AND (${t.secretId} IS NULL) = (${t.outcome} IS DISTINCT FROM 'added'))`,
    ),
    check("integration_api_secret_ops_attempts", sql`${t.attempts} BETWEEN 0 AND 10`),
    check(
      "integration_api_secret_ops_lease",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)
       AND (${t.leaseToken} IS NULL OR ${t.state} = 'pending')`,
    ),
    check(
      "integration_api_secret_ops_lifecycle",
      sql`(${t.state} = 'done' AND ${t.completedAt} IS NOT NULL
            AND ((${t.kind} = 'add' AND ${t.outcome} IN ('added', 'reverted', 'client_revoked'))
              OR (${t.kind} = 'delete'
                  AND ${t.outcome} IN ('deleted', 'already_gone', 'not_deleted', 'client_revoked'))))
       OR (${t.state} <> 'done' AND ${t.completedAt} IS NULL AND ${t.outcome} IS NULL)`,
    ),
    check(
      "integration_api_secret_ops_error_code",
      sql`${t.lastErrorCode} IS NULL OR ${t.lastErrorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
  ],
);

// ================================================================ Stage 14: AI training assistant
// Answers questions from approved training material only. Security, functions and the reasons are
// in drizzle/0059_assistant.sql. The app role reads assistant_materials (staff only, by policy)
// and nothing else here; every change goes through the functions in that file.
//
// Nothing here ever holds a question or an answer. assistant_chunks holds text of the approved
// materials, and is deleted together with the approval.

/** PostgreSQL full-text search vector. */
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

export const ASSISTANT_MATERIAL_STATUSES = ["queued", "reading", "ready", "failed"] as const;
export type AssistantMaterialStatus = (typeof ASSISTANT_MATERIAL_STATUSES)[number];

/** Why a material could not be read. The last three are tried again (3 attempts). */
export const ASSISTANT_READ_FAILURES = [
  "no_text",
  "encrypted",
  "broken_file",
  "too_large",
  "stale",
  "storage_unavailable",
  "database_unavailable",
  "internal",
] as const;
export type AssistantReadFailure = (typeof ASSISTANT_READ_FAILURES)[number];

export const ASSISTANT_RESULTS = ["answered", "not_found", "refused", "failed"] as const;
export type AssistantResult = (typeof ASSISTANT_RESULTS)[number];

/** Fixed codes: the log cannot hold free text, not even by mistake. */
export const ASSISTANT_REFUSALS = [
  "medical_advice",
  "patient_data",
  "credential_claim",
  "personal_data",
  "confidential",
  "secret",
  "not_checkable",
  "model_refused",
  "unsupported_answer",
] as const;
export const ASSISTANT_FAILURES = [
  "search_failed",
  "model_unavailable",
  "model_timeout",
  "invalid_reply",
] as const;
export type AssistantReason =
  (typeof ASSISTANT_REFUSALS)[number] | (typeof ASSISTANT_FAILURES)[number];

/** On or off for an organization. No row: off. */
export const assistantSettings = pgTable("assistant_settings", {
  organizationId: uuid("organization_id")
    .primaryKey()
    .references(() => organizations.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  updatedAt: updatedAt(),
});

/** One row = this material is approved for the assistant. It is also the reading job. */
export const assistantMaterials = pgTable(
  "assistant_materials",
  {
    organizationId: uuid("organization_id").notNull(),
    materialId: uuid("material_id").notNull(),
    approvedByUserId: uuid("approved_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").$type<AssistantMaterialStatus>().notNull().default("queued"),
    attempts: smallint("attempts").notNull().default(0),
    /** The worker's claim; a late result with an old token is refused. */
    claimToken: uuid("claim_token"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    failureCode: text("failure_code").$type<AssistantReadFailure>(),
    chunkCount: integer("chunk_count"),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ name: "assistant_materials_pkey", columns: [t.organizationId, t.materialId] }),
    foreignKey({
      name: "assistant_materials_material_fk",
      columns: [t.organizationId, t.materialId],
      foreignColumns: [materials.organizationId, materials.id],
    }).onDelete("cascade"),
    index("assistant_materials_approved_by_idx").on(t.approvedByUserId),
    // The worker's search for the next job.
    index("assistant_materials_open_idx")
      .on(t.approvedAt)
      .where(sql`${t.status} IN ('queued', 'reading')`),
    check("assistant_materials_attempts", sql`${t.attempts} BETWEEN 0 AND 3`),
    check(
      "assistant_materials_failure_code",
      sql`${t.failureCode} IS NULL OR ${t.failureCode} IN (${sqlList(ASSISTANT_READ_FAILURES)})`,
    ),
    check(
      "assistant_materials_lifecycle",
      sql`(${t.claimToken} IS NULL) = (${t.claimedAt} IS NULL) AND CASE ${t.status}
         WHEN 'queued' THEN ${t.claimToken} IS NULL AND ${t.failureCode} IS NULL AND ${t.chunkCount} IS NULL AND ${t.finishedAt} IS NULL
         WHEN 'reading' THEN ${t.claimToken} IS NOT NULL AND ${t.nextAttemptAt} IS NULL AND ${t.failureCode} IS NULL AND ${t.chunkCount} IS NULL AND ${t.finishedAt} IS NULL
         WHEN 'ready' THEN ${t.claimToken} IS NULL AND ${t.nextAttemptAt} IS NULL AND ${t.failureCode} IS NULL AND ${t.chunkCount} IS NOT NULL AND ${t.chunkCount} BETWEEN 1 AND 2000 AND ${t.finishedAt} IS NOT NULL
         WHEN 'failed' THEN ${t.claimToken} IS NULL AND ${t.nextAttemptAt} IS NULL AND ${t.failureCode} IS NOT NULL AND ${t.chunkCount} IS NULL AND ${t.finishedAt} IS NOT NULL
         ELSE false END`,
    ),
  ],
);

/** The text of an approved material in short pieces, with the search index. */
export const assistantChunks = pgTable(
  "assistant_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    materialId: uuid("material_id").notNull(),
    position: integer("position").notNull(),
    /** Page of a PDF or slide of a presentation. Word files have no fixed pages: NULL. */
    page: integer("page"),
    content: text("content").notNull(),
    search: tsvector("search")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('pg_catalog.english'::regconfig, content)`),
  },
  (t) => [
    foreignKey({
      name: "assistant_chunks_material_fk",
      columns: [t.organizationId, t.materialId],
      foreignColumns: [assistantMaterials.organizationId, assistantMaterials.materialId],
    }).onDelete("cascade"),
    // Covers the foreign key; no two pieces at the same place.
    uniqueIndex("assistant_chunks_position_key").on(t.organizationId, t.materialId, t.position),
    index("assistant_chunks_search_idx").using("gin", t.search),
    check("assistant_chunks_position", sql`${t.position} BETWEEN 1 AND 2000`),
    check("assistant_chunks_page", sql`${t.page} IS NULL OR ${t.page} BETWEEN 1 AND 5000`),
    check("assistant_chunks_content", sql`char_length(${t.content}) BETWEEN 1 AND 2000`),
  ],
);

/** The request log, and at the same time the daily count. Never question, answer or sources. */
export const assistantRequests = pgTable(
  "assistant_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull().defaultNow(),
    /** NULL: not finished (still running, or the server stopped). */
    result: text("result").$type<AssistantResult>(),
    /** Only for "refused" and "failed". */
    reason: text("reason").$type<AssistantReason>(),
    sourceCount: smallint("source_count"),
    durationMs: integer("duration_ms"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    model: text("model"),
  },
  (t) => [
    index("assistant_requests_day_idx").on(t.organizationId, t.askedAt),
    index("assistant_requests_user_idx").on(t.userId, t.askedAt),
    index("assistant_requests_asked_at_idx").on(t.askedAt),
    check(
      "assistant_requests_result",
      sql`CASE WHEN ${t.result} IS NULL THEN ${t.reason} IS NULL AND ${t.sourceCount} IS NULL AND ${t.durationMs} IS NULL
                 AND ${t.inputTokens} IS NULL AND ${t.outputTokens} IS NULL AND ${t.model} IS NULL
            ELSE ${t.result} IN (${sqlList(ASSISTANT_RESULTS)}) AND ${t.sourceCount} IS NOT NULL AND ${t.durationMs} IS NOT NULL
                 AND (${t.result} = 'answered') = (${t.sourceCount} > 0)
                 AND CASE ${t.result}
                      WHEN 'refused' THEN ${t.reason} IS NOT NULL AND ${t.reason} IN (${sqlList(ASSISTANT_REFUSALS)})
                      WHEN 'failed' THEN ${t.reason} IS NOT NULL AND ${t.reason} IN (${sqlList(ASSISTANT_FAILURES)})
                      ELSE ${t.reason} IS NULL END END`,
    ),
    check(
      "assistant_requests_numbers",
      sql`${t.sourceCount} BETWEEN 0 AND 20 AND ${t.durationMs} >= 0 AND ${t.inputTokens} >= 0 AND ${t.outputTokens} >= 0`,
    ),
    // The name of a model, e.g. "au.anthropic.claude-haiku-5-5": no spaces, at most 80 characters.
    check("assistant_requests_model", sql`${t.model} ~ '^[a-z0-9.:-]{1,80}$'`),
  ],
);

// ------------------------------------------------------------------- automation (Stage 15)
// Self-hosted n8n automation (docs/stage-15.1-design.md). Row-level security, privileges and
// every function are hand-written in drizzle/0060. n8n has NO database access: the automation
// API Lambda connects as credentialtrack_automation, which has NO table privileges and only
// executes its own SECURITY DEFINER functions. The app role may only READ endpoints, deliveries,
// schedules and its own e-mail preference (policies in 0060); never secrets or job runs.

export const WEBHOOK_DELIVERY_STATUSES = [
  "pending",
  "sending",
  "retrying",
  "succeeded",
  "failed",
  "dead_lettered",
] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];
export const webhookDeliveryStatus = pgEnum("webhook_delivery_status", WEBHOOK_DELIVERY_STATUSES);

export const REPORT_SCHEDULE_FREQUENCIES = ["weekly", "monthly"] as const;
export type ReportScheduleFrequency = (typeof REPORT_SCHEDULE_FREQUENCIES)[number];
export const reportScheduleFrequency = pgEnum(
  "report_schedule_frequency",
  REPORT_SCHEDULE_FREQUENCIES,
);

/** 'unknown' is FINAL: the provider may have accepted the e-mail; it is never resent. */
export const EMAIL_DELIVERY_STATUSES = [
  "pending",
  "sending",
  "retrying",
  "sent",
  "failed",
  "dead_lettered",
  "unknown",
] as const;
export type EmailDeliveryStatus = (typeof EMAIL_DELIVERY_STATUSES)[number];
export const emailDeliveryStatus = pgEnum("email_delivery_status", EMAIL_DELIVERY_STATUSES);

/** Outgoing webhook event catalogue (design Section 5). */
export const OUTGOING_EVENT_TYPES = [
  "certificate.issued",
  "certificate.revoked",
  "certificate.expiring",
  "certificate.expired",
  "enrollment.created",
  "enrollment.completed",
  "enrollment.withdrawn",
  "training.overdue",
  "webhook.ping",
] as const;
export type OutgoingEventType = (typeof OUTGOING_EVENT_TYPES)[number];

export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    integrationId: uuid("integration_id").notNull(),
    url: text("url").notNull(),
    eventTypes: text("event_types").array().notNull(),
    status: text("status").notNull().default("active"),
    disabledReason: text("disabled_reason"),
    consecutiveFailures: smallint("consecutive_failures").notNull().default(0),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
  },
  (t) => [
    unique("webhook_endpoints_organization_id_id_key").on(t.organizationId, t.id),
    unique("webhook_endpoints_url_key").on(t.integrationId, t.url),
    foreignKey({
      name: "webhook_endpoints_integration_fk",
      columns: [t.organizationId, t.integrationId],
      foreignColumns: [integrations.organizationId, integrations.id],
    }).onDelete("cascade"),
    index("webhook_endpoints_org_status_idx").on(t.organizationId, t.status),
    // Covers webhook_endpoints_integration_fk.
    index("webhook_endpoints_integration_idx").on(t.organizationId, t.integrationId),
    index("webhook_endpoints_created_by_idx").on(t.createdByUserId),
    // In this TS template "\\." is the regex "\.", and "\\x3b" is ";" (drizzle-kit cuts a
    // CHECK at a literal semicolon).
    // HTTPS on port 443 only, a real host name (no IP literal, no local/internal names). The
    // app also checks that DNS does not resolve to a private address.
    check(
      "webhook_endpoints_url_format",
      sql`char_length(${t.url}) BETWEEN 12 AND 500
       AND ${t.url} ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(:443)?(/[A-Za-z0-9._~%!$&''()*+,\\x3b=:@/-]*)?(\\?[A-Za-z0-9._~%!$&''()*+,\\x3b=:@/?-]*)?$'
       AND ${t.url} !~ '^https://([0-9]+\\.)+[0-9]+(:443)?([/?]|$)'
       AND ${t.url} !~ '^https://([^/?]*\\.)?(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid|example)(:443)?([/?]|$)'`,
    ),
    check(
      "webhook_endpoints_event_types_valid",
      sql`cardinality(${t.eventTypes}) BETWEEN 1 AND 9
       AND ${t.eventTypes} <@ ARRAY['certificate.issued', 'certificate.revoked', 'certificate.expiring', 'certificate.expired', 'enrollment.created', 'enrollment.completed', 'enrollment.withdrawn', 'training.overdue', 'webhook.ping']::text[]
       AND array_position(${t.eventTypes}, NULL) IS NULL`,
    ),
    check(
      "webhook_endpoints_lifecycle",
      sql`(${t.status} = 'active' AND ${t.disabledAt} IS NULL AND ${t.disabledReason} IS NULL)
       OR (${t.status} = 'disabled' AND ${t.disabledAt} IS NOT NULL
            AND ${t.disabledReason} IN ('by_admin', 'gone', 'too_many_failures'))`,
    ),
    check("webhook_endpoints_failures", sql`${t.consecutiveFailures} BETWEEN 0 AND 1000`),
  ],
);

/** Endpoint signing secrets, KMS envelope-encrypted like integration_signing_secrets. */
export const webhookEndpointSecrets = pgTable(
  "webhook_endpoint_secrets",
  {
    /** Chosen by the web app before encryption: it is part of the KMS encryption context. */
    id: uuid("id").primaryKey(),
    organizationId: uuid("organization_id").notNull(),
    endpointId: uuid("endpoint_id").notNull(),
    version: smallint("version").notNull(),
    status: text("status").notNull().default("active"),
    kmsKeyArn: text("kms_key_arn"),
    encryptedDataKey: bytea("encrypted_data_key"),
    iv: bytea("iv"),
    ciphertext: bytea("ciphertext"),
    authTag: bytea("auth_tag"),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    retireAt: timestamp("retire_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    unique("webhook_endpoint_secrets_version_key").on(t.endpointId, t.version),
    foreignKey({
      name: "webhook_endpoint_secrets_endpoint_fk",
      columns: [t.organizationId, t.endpointId],
      foreignColumns: [webhookEndpoints.organizationId, webhookEndpoints.id],
    }).onDelete("cascade"),
    uniqueIndex("webhook_endpoint_secrets_one_active")
      .on(t.endpointId)
      .where(sql`${t.status} = 'active'`),
    // Covers webhook_endpoint_secrets_endpoint_fk.
    index("webhook_endpoint_secrets_endpoint_idx").on(t.organizationId, t.endpointId, t.status),
    index("webhook_endpoint_secrets_created_by_idx").on(t.createdByUserId),
    check("webhook_endpoint_secrets_version_range", sql`${t.version} BETWEEN 1 AND 32000`),
    check(
      "webhook_endpoint_secrets_lifecycle",
      sql`(${t.status} = 'active' AND ${t.retireAt} IS NULL AND ${t.revokedAt} IS NULL)
       OR (${t.status} = 'retiring' AND ${t.retireAt} IS NOT NULL AND ${t.revokedAt} IS NULL)
       OR (${t.status} = 'revoked' AND ${t.revokedAt} IS NOT NULL)`,
    ),
    check(
      "webhook_endpoint_secrets_material",
      sql`(${t.status} = 'revoked' AND ${t.kmsKeyArn} IS NULL AND ${t.encryptedDataKey} IS NULL
            AND ${t.iv} IS NULL AND ${t.ciphertext} IS NULL AND ${t.authTag} IS NULL)
       OR (${t.status} <> 'revoked'
            AND ${t.kmsKeyArn} ~ '^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]{1,128}$'
            AND octet_length(${t.encryptedDataKey}) BETWEEN 1 AND 1024
            AND octet_length(${t.iv}) = 12 AND octet_length(${t.authTag}) = 16
            AND octet_length(${t.ciphertext}) BETWEEN 1 AND 256)`,
    ),
  ],
);

/** Something happened that endpoints may listen to. Ids only, at most 1 KB of data. */
export const outgoingEvents = pgTable(
  "outgoing_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id, { onDelete: "cascade" }),
    eventType: text("event_type").notNull(),
    /** Makes every event happen once per organization, e.g. "certificate.issued:<id>". */
    dedupeKey: text("dedupe_key").notNull(),
    data: jsonb("data").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("outgoing_events_organization_id_id_key").on(t.organizationId, t.id),
    unique("outgoing_events_dedupe_key").on(t.organizationId, t.dedupeKey),
    index("outgoing_events_occurred_idx").on(t.occurredAt),
    check(
      "outgoing_events_event_type",
      sql`${t.eventType} IN ('certificate.issued', 'certificate.revoked', 'certificate.expiring', 'certificate.expired', 'enrollment.created', 'enrollment.completed', 'enrollment.withdrawn', 'training.overdue', 'webhook.ping')`,
    ),
    check("outgoing_events_dedupe_key_format", sql`${t.dedupeKey} ~ '^[a-z][a-z0-9_.:-]{1,150}$'`),
    check(
      "outgoing_events_data",
      sql`jsonb_typeof(${t.data}) = 'object' AND pg_column_size(${t.data}) <= 1024`,
    ),
  ],
);

/** One delivery of one event to one endpoint (queue for the n8n sender). */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    endpointId: uuid("endpoint_id").notNull(),
    eventId: uuid("event_id").notNull(),
    status: webhookDeliveryStatus("status").notNull().default("pending"),
    attempts: smallint("attempts").notNull().default(0),
    maxAttempts: smallint("max_attempts").notNull().default(8),
    replayCount: smallint("replay_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    claimToken: uuid("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    lastHttpStatus: smallint("last_http_status"),
    lastErrorCode: text("last_error_code"),
    createdAt: createdAt(),
    /** Start of the 72-hour waiting limit (restarts on a replay; created_at does not). */
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: updatedAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    unique("webhook_deliveries_organization_id_id_key").on(t.organizationId, t.id),
    unique("webhook_deliveries_endpoint_event_key").on(t.endpointId, t.eventId),
    foreignKey({
      name: "webhook_deliveries_endpoint_fk",
      columns: [t.organizationId, t.endpointId],
      foreignColumns: [webhookEndpoints.organizationId, webhookEndpoints.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "webhook_deliveries_event_fk",
      columns: [t.organizationId, t.eventId],
      foreignColumns: [outgoingEvents.organizationId, outgoingEvents.id],
    }).onDelete("cascade"),
    index("webhook_deliveries_due_idx").on(t.status, t.nextAttemptAt),
    index("webhook_deliveries_queued_idx").on(t.status, t.queuedAt),
    index("webhook_deliveries_lease_idx").on(t.status, t.leaseExpiresAt),
    // Covers webhook_deliveries_endpoint_fk; an endpoint's deliveries, newest first.
    index("webhook_deliveries_endpoint_idx").on(t.organizationId, t.endpointId, t.createdAt),
    // Covers webhook_deliveries_event_fk.
    index("webhook_deliveries_event_idx").on(t.organizationId, t.eventId),
    check(
      "webhook_deliveries_attempts",
      sql`${t.maxAttempts} BETWEEN 1 AND 10
       AND ${t.attempts} BETWEEN 0 AND ${t.maxAttempts}
       AND ${t.replayCount} BETWEEN 0 AND 5`,
    ),
    check(
      "webhook_deliveries_http_status",
      sql`${t.lastHttpStatus} IS NULL OR ${t.lastHttpStatus} BETWEEN 100 AND 599`,
    ),
    check(
      "webhook_deliveries_error_code",
      sql`${t.lastErrorCode} IS NULL OR ${t.lastErrorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      "webhook_deliveries_lifecycle",
      sql`(${t.status} = 'sending'
            AND ${t.claimToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL
            AND ${t.completedAt} IS NULL AND ${t.attempts} >= 1)
       OR (${t.status} IN ('pending', 'retrying')
            AND ${t.claimToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NULL)
       OR (${t.status} IN ('succeeded', 'failed', 'dead_lettered')
            AND ${t.claimToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NOT NULL)`,
    ),
  ],
);

/** One send attempt of a delivery (status and timing only; never the body or response). */
export const webhookDeliveryAttempts = pgTable(
  "webhook_delivery_attempts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    deliveryId: uuid("delivery_id").notNull(),
    replayNo: smallint("replay_no").notNull().default(0),
    attemptNo: smallint("attempt_no").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    outcome: text("outcome"),
    httpStatus: smallint("http_status"),
    errorCode: text("error_code"),
    durationMs: integer("duration_ms"),
  },
  (t) => [
    // Also covers webhook_delivery_attempts_delivery_fk.
    unique("webhook_delivery_attempts_key").on(
      t.organizationId,
      t.deliveryId,
      t.replayNo,
      t.attemptNo,
    ),
    foreignKey({
      name: "webhook_delivery_attempts_delivery_fk",
      columns: [t.organizationId, t.deliveryId],
      foreignColumns: [webhookDeliveries.organizationId, webhookDeliveries.id],
    }).onDelete("cascade"),
    check(
      "webhook_delivery_attempts_attempt_no",
      sql`${t.attemptNo} BETWEEN 1 AND 10 AND ${t.replayNo} BETWEEN 0 AND 5`,
    ),
    check(
      "webhook_delivery_attempts_outcome",
      sql`(${t.outcome} IS NULL AND ${t.finishedAt} IS NULL)
       OR (${t.outcome} IN ('succeeded', 'retryable_error', 'permanent_error', 'lease_expired')
            AND ${t.finishedAt} IS NOT NULL)`,
    ),
    check(
      "webhook_delivery_attempts_http_status",
      sql`${t.httpStatus} IS NULL OR ${t.httpStatus} BETWEEN 100 AND 599`,
    ),
    check(
      "webhook_delivery_attempts_error_code",
      sql`${t.errorCode} IS NULL OR ${t.errorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      "webhook_delivery_attempts_duration",
      sql`${t.durationMs} IS NULL OR ${t.durationMs} BETWEEN 0 AND 600000`,
    ),
  ],
);

/** A weekly or monthly organization report, run AS its owner through the export queue (E6). */
export const reportSchedules = pgTable(
  "report_schedules",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    ownerUserId: uuid("owner_user_id").notNull(),
    reportType: reportExportType("report_type").notNull(),
    format: reportExportFormat("format").notNull(),
    parameters: jsonb("parameters").notNull().default({}),
    frequency: reportScheduleFrequency("frequency").notNull(),
    /** Weekly: ISO weekday 1-7. Monthly: day 1-28. */
    runDay: smallint("run_day").notNull(),
    status: text("status").notNull().default("active"),
    pausedReason: text("paused_reason"),
    nextRunOn: date("next_run_on").notNull(),
    lastQueuedAt: timestamp("last_queued_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    unique("report_schedules_organization_id_id_key").on(t.organizationId, t.id),
    foreignKey({
      name: "report_schedules_owner_member_fk",
      columns: [t.organizationId, t.ownerUserId],
      foreignColumns: [memberships.organizationId, memberships.userId],
    }).onDelete("cascade"),
    index("report_schedules_due_idx").on(t.status, t.nextRunOn),
    // Covers report_schedules_owner_member_fk; "my schedules".
    index("report_schedules_owner_idx").on(t.organizationId, t.ownerUserId),
    check(
      "report_schedules_type",
      sql`${t.reportType} IN ('completion', 'cohorts', 'learners', 'certificates')
       AND ${t.format} IN ('csv', 'pdf')`,
    ),
    check(
      "report_schedules_run_day",
      sql`(${t.frequency} = 'weekly' AND ${t.runDay} BETWEEN 1 AND 7)
       OR (${t.frequency} = 'monthly' AND ${t.runDay} BETWEEN 1 AND 28)`,
    ),
    check(
      "report_schedules_parameters",
      sql`jsonb_typeof(${t.parameters}) = 'object' AND pg_column_size(${t.parameters}) <= 2048`,
    ),
    check(
      "report_schedules_lifecycle",
      sql`(${t.status} = 'active' AND ${t.pausedReason} IS NULL)
       OR (${t.status} = 'paused' AND ${t.pausedReason} IN ('by_user', 'permission_lost'))`,
    ),
  ],
);

/** One run of a schedule per day at most; links the export and records the notice. */
export const reportScheduleRuns = pgTable(
  "report_schedule_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    scheduleId: uuid("schedule_id").notNull(),
    runOn: date("run_on").notNull(),
    exportId: uuid("export_id"),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("report_schedule_runs_key").on(t.scheduleId, t.runOn),
    foreignKey({
      name: "report_schedule_runs_schedule_fk",
      columns: [t.organizationId, t.scheduleId],
      foreignColumns: [reportSchedules.organizationId, reportSchedules.id],
    }).onDelete("cascade"),
    // ON DELETE SET NULL (export_id) only - organization_id stays (set in drizzle/0060).
    foreignKey({
      name: "report_schedule_runs_export_fk",
      columns: [t.organizationId, t.exportId],
      foreignColumns: [reportExports.organizationId, reportExports.id],
    }),
    index("report_schedule_runs_notify_idx").on(t.notifiedAt, t.createdAt),
    // Covers report_schedule_runs_schedule_fk (drizzle/0061).
    index("report_schedule_runs_schedule_idx").on(t.organizationId, t.scheduleId),
    // Covers report_schedule_runs_export_fk.
    index("report_schedule_runs_export_idx").on(t.organizationId, t.exportId),
  ],
);

/** Idempotency of n8n job calls (platform level: no organization, not in audit_events). */
export const automationJobRuns = pgTable(
  "automation_job_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    job: text("job").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("running"),
    /** Fencing token: +1 on every restart; only the current execution may finish the run. */
    execution: integer("execution").notNull().default(1),
    result: jsonb("result"),
    errorCode: text("error_code"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    unique("automation_job_runs_idempotency_key").on(t.idempotencyKey),
    index("automation_job_runs_started_idx").on(t.job, t.startedAt),
    check("automation_job_runs_execution", sql`${t.execution} >= 1`),
    check(
      "automation_job_runs_job",
      sql`${t.job} IN ('certificate_reminders', 'certificate_expiry_flags', 'overdue_training', 'scheduled_reports', 'report_notices', 'webhook_time_events', 'notification_emails', 'retention_cleanup', 'workflow_error')`,
    ),
    check("automation_job_runs_key_format", sql`${t.idempotencyKey} ~ '^[A-Za-z0-9:._-]{8,100}$'`),
    check(
      "automation_job_runs_error_code",
      sql`${t.errorCode} IS NULL OR ${t.errorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      "automation_job_runs_result",
      sql`${t.result} IS NULL OR (jsonb_typeof(${t.result}) = 'object' AND pg_column_size(${t.result}) <= 1024)`,
    ),
    check(
      "automation_job_runs_lifecycle",
      sql`(${t.status} = 'running' AND ${t.finishedAt} IS NULL)
       OR (${t.status} IN ('succeeded', 'failed') AND ${t.finishedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * One e-mail per in-app notification at most (decision E2). Never stores the address, subject
 * or text. 'unknown' is final: the provider MAY have accepted it; it is never resent.
 */
export const emailDeliveries = pgTable(
  "email_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    notificationId: uuid("notification_id").notNull(),
    notificationKind: text("notification_kind").notNull(),
    template: text("template").notNull().default("notification_v1"),
    status: emailDeliveryStatus("status").notNull().default("pending"),
    attempts: smallint("attempts").notNull().default(0),
    maxAttempts: smallint("max_attempts").notNull().default(5),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    claimToken: uuid("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    providerMessageId: text("provider_message_id"),
    lastErrorCode: text("last_error_code"),
    lastAttemptStartedAt: timestamp("last_attempt_started_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [
    unique("email_deliveries_organization_id_id_key").on(t.organizationId, t.id),
    unique("email_deliveries_notification_key").on(t.notificationId),
    foreignKey({
      name: "email_deliveries_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [memberships.organizationId, memberships.userId],
    }).onDelete("cascade"),
    foreignKey({
      name: "email_deliveries_notification_fk",
      columns: [t.organizationId, t.notificationId],
      foreignColumns: [notifications.organizationId, notifications.id],
    }).onDelete("cascade"),
    index("email_deliveries_due_idx").on(t.status, t.nextAttemptAt),
    index("email_deliveries_lease_idx").on(t.status, t.leaseExpiresAt),
    // Covers email_deliveries_member_fk.
    index("email_deliveries_member_idx").on(t.organizationId, t.userId),
    index("email_deliveries_created_idx").on(t.createdAt),
    // Covers email_deliveries_notification_fk (drizzle/0061).
    index("email_deliveries_notification_idx").on(t.organizationId, t.notificationId),
    // Stage 16: unknown deliveries visible to administrators.
    index("email_deliveries_unknown_idx")
      .on(t.organizationId, t.completedAt)
      .where(sql`${t.status} = 'unknown'`),
    check(
      "email_deliveries_kind",
      sql`${t.notificationKind} IN ('certificate_expiry', 'cohort_ending', 'training_overdue', 'overdue_summary')`,
    ),
    check("email_deliveries_template", sql`${t.template} IN ('notification_v1')`),
    check(
      "email_deliveries_attempts",
      sql`${t.maxAttempts} BETWEEN 1 AND 10
       AND ${t.attempts} BETWEEN 0 AND ${t.maxAttempts}`,
    ),
    check(
      "email_deliveries_provider_message_id",
      sql`${t.providerMessageId} IS NULL OR ${t.providerMessageId} ~ '^[A-Za-z0-9._@<>+=-]{1,200}$'`,
    ),
    check(
      "email_deliveries_error_code",
      sql`${t.lastErrorCode} IS NULL OR ${t.lastErrorCode} ~ '^[a-z][a-z0-9_]{0,63}$'`,
    ),
    check(
      "email_deliveries_lifecycle",
      sql`(${t.status} = 'sending'
            AND ${t.claimToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL
            AND ${t.completedAt} IS NULL AND ${t.attempts} >= 1)
       OR (${t.status} IN ('pending', 'retrying')
            AND ${t.claimToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NULL)
       OR (${t.status} IN ('sent', 'failed', 'dead_lettered', 'unknown')
            AND ${t.claimToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NOT NULL)`,
    ),
    check(
      "email_deliveries_sent",
      sql`(${t.status} = 'sent') = (${t.providerMessageId} IS NOT NULL)`,
    ),
    check(
      "email_deliveries_unknown",
      sql`${t.status} <> 'unknown'
       OR (${t.lastAttemptStartedAt} IS NOT NULL AND ${t.attempts} >= 1
           AND ${t.lastErrorCode} IN ('lease_expired', 'result_unknown'))`,
    ),
    check(
      "email_deliveries_attempt_started",
      sql`${t.attempts} = 0 OR ${t.lastAttemptStartedAt} IS NOT NULL`,
    ),
  ],
);

/** Reminder e-mails per person and organization. NO ROW = OFF (opt-in, decision E2). */
export const emailPreferences = pgTable(
  "email_preferences",
  {
    organizationId: uuid("organization_id").notNull(),
    userId: uuid("user_id").notNull(),
    reminderEmails: boolean("reminder_emails").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // Also covers email_preferences_member_fk.
    primaryKey({ name: "email_preferences_pk", columns: [t.organizationId, t.userId] }),
    foreignKey({
      name: "email_preferences_member_fk",
      columns: [t.organizationId, t.userId],
      foreignColumns: [memberships.organizationId, memberships.userId],
    }).onDelete("cascade"),
  ],
);
