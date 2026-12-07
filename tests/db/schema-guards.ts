/**
 * Schema-integrity guards (Step 6.3).
 *
 * Reads PostgreSQL's own catalog (read-only) and reports problems as plain strings:
 *  1. every foreign key is covered by an index (or is in FK_INDEX_ALLOWLIST with a reason)
 *  2. every tenant table (has organization_id) has RLS enabled AND forced, at least one
 *     policy, and organization_id NOT NULL
 *  3. the indexes our hot-path queries rely on exist with the expected definition
 *
 * The checks are pure functions over catalog rows, so they are tested both against the real
 * test database and with hand-written (mocked) catalog rows.
 */

/** Anything with pg's `query(text, params)`: a pg.Client or a pg.PoolClient. */
export interface Queryable {
  query<R>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface ForeignKeyRow {
  table: string;
  name: string;
  columns: string[];
}

export interface IndexRow {
  table: string;
  name: string;
  columns: string[];
  unique: boolean;
  /** WHERE clause of a partial index (pg_get_expr), or null. */
  predicate: string | null;
  valid: boolean;
}

export interface TableRow {
  table: string;
  rlsEnabled: boolean;
  rlsForced: boolean;
  policies: number;
  /** null: no organization_id column; true/false: whether it is NOT NULL. */
  organizationIdNotNull: boolean | null;
}

export interface Catalog {
  foreignKeys: ForeignKeyRow[];
  indexes: IndexRow[];
  tables: TableRow[];
}

// ------------------------------------------------------------------------- catalog reads

/** Reads foreign keys, indexes and tables of one schema. Read-only; any role can run it. */
export async function readCatalog(db: Queryable, schema: string): Promise<Catalog> {
  const { rows: foreignKeys } = await db.query<ForeignKeyRow>(
    `SELECT t.relname AS "table", c.conname AS name,
            array(SELECT a.attname::text
                    FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
                   ORDER BY k.ord) AS columns
       FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE c.contype = 'f' AND n.nspname = $1
      ORDER BY 1, 2`,
    [schema],
  );
  const { rows: indexes } = await db.query<IndexRow>(
    `SELECT t.relname AS "table", i.relname AS name, ix.indisunique AS unique,
            pg_get_expr(ix.indpred, ix.indrelid) AS predicate, ix.indisvalid AS valid,
            -- key columns only (not INCLUDE columns); expression columns (attnum 0) are skipped
            array(SELECT a.attname::text
                    FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
                   WHERE k.ord <= ix.indnkeyatts
                   ORDER BY k.ord) AS columns
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1
      ORDER BY 1, 2`,
    [schema],
  );
  const { rows: tables } = await db.query<TableRow>(
    `SELECT c.relname AS "table", c.relrowsecurity AS "rlsEnabled",
            c.relforcerowsecurity AS "rlsForced",
            (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies,
            (SELECT a.attnotnull FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped)
              AS "organizationIdNotNull"
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
      ORDER BY 1`,
    [schema],
  );
  return { foreignKeys, indexes, tables };
}

// ---------------------------------------------------------------- 1. foreign-key indexes

/**
 * Foreign keys that deliberately have no covering index. PostgreSQL only needs such an index
 * when the REFERENCED row is deleted or its key changes (it must find the referencing rows).
 * The application never deletes users or organizations and never changes their ids, so no
 * current query needs these. Revisit each entry if user/organization deletion is added.
 */
export const FK_INDEX_ALLOWLIST: Readonly<Record<string, string>> = {
  organizations_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  invitations_invited_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  invitations_accepted_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  audit_events_actor_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  invitations_organization_id_organizations_id_fk:
    "Open invitations are covered by the partial index invitations_open_organization_email_key; " +
    "all rows are only needed when an organization is deleted (CASCADE), which never happens.",
  // Stage 6.5
  programs_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  cohorts_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 6.6
  enrollments_enrolled_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  enrollments_completed_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  enrollments_withdrawn_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 6.7
  hour_entries_reviewed_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 7.4
  courses_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  modules_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 7.5
  credential_requirements_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 7.6
  cohort_trainers_assigned_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 8.2
  completions_recorded_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  completions_revoked_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 9.2
  materials_uploaded_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 10.4
  hour_entries_assigned_reviewer_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 10.5
  hour_entries_revoked_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 11.2
  assessments_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 11.3
  assessment_attempts_recorded_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  assessment_attempts_voided_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 11.6
  certificates_issued_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  certificates_revoked_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 11.7
  certificate_documents_created_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  // Stage 12.6
  report_exports_requested_by_user_id_users_id_fk:
    "Only used when a user is deleted (ON DELETE SET NULL); users are never deleted.",
  report_exports_enrollment_fk:
    "Evidence packs only (Stage 12.8). Only used when an enrollment is deleted; enrollments are never deleted (only with their organization, which also deletes its exports).",
};

/** True if a valid, non-partial index starts with exactly the FK's columns (any order). */
export function isCoveredByIndex(fk: ForeignKeyRow, indexes: IndexRow[]): boolean {
  const wanted = [...fk.columns].sort().join(",");
  return indexes.some(
    (ix) =>
      ix.table === fk.table &&
      ix.valid &&
      ix.predicate === null &&
      ix.columns.length >= fk.columns.length &&
      [...ix.columns.slice(0, fk.columns.length)].sort().join(",") === wanted,
  );
}

export function foreignKeyIndexProblems(
  catalog: Pick<Catalog, "foreignKeys" | "indexes">,
  allowlist: Readonly<Record<string, string>> = FK_INDEX_ALLOWLIST,
): string[] {
  const problems: string[] = [];
  const names = new Set(catalog.foreignKeys.map((fk) => fk.name));
  for (const fk of catalog.foreignKeys) {
    const covered = isCoveredByIndex(fk, catalog.indexes);
    const allowed = Object.hasOwn(allowlist, fk.name);
    if (!covered && !allowed) {
      problems.push(
        `${fk.table}.${fk.name}: foreign key (${fk.columns.join(", ")}) has no covering index. ` +
          `Add an index starting with these columns, or an allowlist entry with a reason.`,
      );
    }
    if (covered && allowed) {
      problems.push(`${fk.name} is now indexed: remove it from FK_INDEX_ALLOWLIST.`);
    }
  }
  for (const name of Object.keys(allowlist)) {
    if (!names.has(name)) problems.push(`FK_INDEX_ALLOWLIST entry ${name} matches no foreign key.`);
  }
  return problems;
}

// ---------------------------------------------------------------------- 2. tenant tables

export function tenantTableProblems(tables: TableRow[]): string[] {
  const problems: string[] = [];
  for (const t of tables) {
    if (t.organizationIdNotNull === null) continue; // not a tenant-owned table
    if (!t.rlsEnabled) problems.push(`${t.table}: row-level security is not enabled.`);
    if (!t.rlsForced) problems.push(`${t.table}: row-level security is not FORCED.`);
    if (t.policies === 0) problems.push(`${t.table}: has no RLS policies (all access denied).`);
    if (!t.organizationIdNotNull) problems.push(`${t.table}: organization_id must be NOT NULL.`);
  }
  return problems;
}

// -------------------------------------------------------------------- 3. hot-path indexes

export interface ExpectedIndex {
  table: string;
  name: string;
  columns: string[];
  unique: boolean;
  predicate?: string;
  /** The query that needs it (documentation for whoever changes it). */
  usedBy: string;
}

/** Indexes the current queries and RLS helpers rely on (Step 6.3 review). */
export const EXPECTED_INDEXES: readonly ExpectedIndex[] = [
  {
    table: "users",
    name: "users_cognito_sub_key",
    columns: ["cognito_sub"],
    unique: true,
    usedBy: "sign-in user sync and profile update (match by Cognito sub)",
  },
  {
    table: "users",
    name: "users_email_idx",
    columns: ["email"],
    unique: false,
    usedBy: "invite: is this email already a member of the organization?",
  },
  {
    table: "organizations",
    name: "organizations_slug_key",
    columns: ["slug"],
    unique: true,
    usedBy: "findMembership: every /org/<slug> page and /api/v1 ?org= request",
  },
  {
    table: "memberships",
    name: "memberships_organization_user_key",
    columns: ["organization_id", "user_id"],
    unique: true,
    usedBy: "findMembership and RLS app.has_org_role() on almost every protected query",
  },
  {
    table: "memberships",
    name: "memberships_user_idx",
    columns: ["user_id"],
    unique: false,
    usedBy: "listMyOrganizations (dashboard, organization picker, GET /api/v1/me)",
  },
  {
    table: "memberships",
    name: "memberships_organization_role_idx",
    columns: ["organization_id", "role"],
    unique: false,
    usedBy: "member list ordered by role; last-owner guard trigger",
  },
  {
    table: "invitations",
    name: "invitations_open_organization_email_key",
    columns: ["organization_id", "email"],
    unique: true,
    predicate: "((accepted_at IS NULL) AND (revoked_at IS NULL))",
    usedBy: "open invitations list; RLS has_open_invitation()/is_invited_to(); accept trigger",
  },
  {
    table: "invitations",
    name: "invitations_email_idx",
    columns: ["email"],
    unique: false,
    usedBy: "pending invitations for the signed-in user (dashboard)",
  },
  // Stage 6.5: programs and cohorts
  {
    table: "programs",
    name: "programs_organization_id_id_key",
    columns: ["organization_id", "id"],
    unique: true,
    usedBy: "target of cohorts_program_fk (keeps a cohort inside its program's organization)",
  },
  {
    table: "programs",
    name: "programs_organization_name_key",
    columns: ["organization_id", "name"],
    unique: true,
    usedBy: "program names unique per organization; listPrograms sorted by name",
  },
  {
    table: "programs",
    name: "programs_organization_code_key",
    columns: ["organization_id", "code"],
    unique: true,
    predicate: "(code IS NOT NULL)",
    usedBy: "program codes unique per organization (when present)",
  },
  {
    table: "cohorts",
    name: "cohorts_program_name_key",
    columns: ["organization_id", "program_id", "name"],
    unique: true,
    usedBy: "cohort names unique per program; covers cohorts_program_fk; listCohorts",
  },
  // Stage 6.6: enrollments
  {
    table: "cohorts",
    name: "cohorts_organization_id_id_key",
    columns: ["organization_id", "id"],
    unique: true,
    usedBy:
      "target of enrollments_cohort_fk (keeps an enrollment inside its cohort's organization)",
  },
  {
    table: "enrollments",
    name: "enrollments_cohort_idx",
    columns: ["organization_id", "cohort_id"],
    unique: false,
    usedBy: "covers enrollments_cohort_fk; listCohortEnrollments; cohort cancellation trigger",
  },
  {
    table: "enrollments",
    name: "enrollments_open_learner_key",
    columns: ["organization_id", "cohort_id", "user_id"],
    unique: true,
    predicate:
      "(status = ANY (ARRAY['active'::enrollment_status, 'completed'::enrollment_status]))",
    usedBy: "at most one active or completed enrollment per learner per cohort",
  },
  {
    table: "enrollments",
    name: "enrollments_user_org_idx",
    columns: ["user_id", "organization_id"],
    unique: false,
    usedBy: "covers user_id FK; listMyEnrollments; member-removal trigger; learner access helper",
  },
  // Stage 6.7: hour entries
  {
    table: "enrollments",
    name: "enrollments_org_id_user_key",
    columns: ["organization_id", "id", "user_id"],
    unique: true,
    usedBy: "target of hour_entries_enrollment_fk (organization + enrollment + learner must match)",
  },
  {
    table: "hour_entries",
    name: "hour_entries_enrollment_idx",
    columns: ["organization_id", "enrollment_id", "learner_user_id"],
    unique: false,
    usedBy: "covers hour_entries_enrollment_fk; per-enrollment lists and totals; review queue",
  },
  // Stage 7.4: courses and modules
  {
    table: "courses",
    name: "courses_organization_id_id_key",
    columns: ["organization_id", "id"],
    unique: true,
    usedBy: "target of modules_course_fk (keeps a module inside its course's organization)",
  },
  {
    table: "courses",
    name: "courses_program_name_key",
    columns: ["organization_id", "program_id", "name"],
    unique: true,
    usedBy: "course names unique per program; covers courses_program_fk",
  },
  {
    table: "courses",
    name: "courses_program_code_key",
    columns: ["organization_id", "program_id", "code"],
    unique: true,
    predicate: "(code IS NOT NULL)",
    usedBy: "course codes unique per program (when present)",
  },
  {
    table: "courses",
    name: "courses_program_position_key",
    columns: ["organization_id", "program_id", "position"],
    unique: true,
    usedBy: "course order unique per program (deferrable); listCourses in order",
  },
  {
    table: "modules",
    name: "modules_organization_id_id_key",
    columns: ["organization_id", "id"],
    unique: true,
    usedBy: "target for later stages (module requirements)",
  },
  {
    table: "modules",
    name: "modules_course_name_key",
    columns: ["organization_id", "course_id", "name"],
    unique: true,
    usedBy: "module names unique per course; covers modules_course_fk",
  },
  {
    table: "modules",
    name: "modules_course_position_key",
    columns: ["organization_id", "course_id", "position"],
    unique: true,
    usedBy: "module order unique per course (deferrable); listModules in order",
  },
  // Stage 7.5: credential requirements
  {
    table: "courses",
    name: "courses_organization_program_id_key",
    columns: ["organization_id", "program_id", "id"],
    unique: true,
    usedBy: "target of credential_requirements_course_fk (required course must be in the program)",
  },
  {
    table: "modules",
    name: "modules_organization_course_id_key",
    columns: ["organization_id", "course_id", "id"],
    unique: true,
    usedBy: "target of credential_requirements_module_fk (required module must be in the course)",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_program_idx",
    columns: ["organization_id", "program_id", "course_id"],
    unique: false,
    usedBy: "covers the program and course foreign keys; listRequirements; course archive guard",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_module_idx",
    columns: ["organization_id", "course_id", "module_id"],
    unique: false,
    usedBy: "covers credential_requirements_module_fk; module archive guard",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_min_hours_key",
    columns: ["organization_id", "program_id"],
    unique: true,
    predicate: "((kind = 'min_hours'::requirement_kind) AND (status = 'active'::program_status))",
    usedBy: "one active minimum-hours requirement per program",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_course_key",
    columns: ["organization_id", "program_id", "course_id"],
    unique: true,
    predicate: "((kind = 'course'::requirement_kind) AND (status = 'active'::program_status))",
    usedBy: "a course is required at most once per program",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_module_key",
    columns: ["organization_id", "program_id", "module_id"],
    unique: true,
    predicate: "((kind = 'module'::requirement_kind) AND (status = 'active'::program_status))",
    usedBy: "a module is required at most once per program",
  },
  // Stage 7.6: cohort trainers
  {
    table: "cohort_trainers",
    name: "cohort_trainers_cohort_idx",
    columns: ["organization_id", "cohort_id", "user_id"],
    unique: false,
    usedBy: "covers cohort_trainers_cohort_fk; listCohortTrainers",
  },
  {
    table: "cohort_trainers",
    name: "cohort_trainers_member_idx",
    columns: ["organization_id", "user_id"],
    unique: false,
    usedBy: "covers cohort_trainers_member_fk; my cohorts; role-change trigger",
  },
  {
    table: "cohort_trainers",
    name: "cohort_trainers_active_key",
    columns: ["organization_id", "cohort_id", "user_id"],
    unique: true,
    predicate: "(status = 'active'::program_status)",
    usedBy: "a person is an active trainer of a cohort at most once",
  },
  // Stage 8.2: completions
  {
    table: "completions",
    name: "completions_enrollment_idx",
    columns: ["organization_id", "enrollment_id", "learner_user_id"],
    unique: false,
    usedBy: "covers completions_enrollment_fk; one enrollment's completions (progress)",
  },
  {
    table: "completions",
    name: "completions_course_module_idx",
    columns: ["organization_id", "course_id", "module_id"],
    unique: false,
    usedBy: "covers completions_course_fk and completions_module_fk",
  },
  {
    table: "completions",
    name: "completions_active_course_key",
    columns: ["organization_id", "enrollment_id", "course_id"],
    unique: true,
    predicate: "((kind = 'course'::requirement_kind) AND (status = 'active'::completion_status))",
    usedBy: "at most one active completion per enrollment and course",
  },
  {
    table: "completions",
    name: "completions_active_module_key",
    columns: ["organization_id", "enrollment_id", "module_id"],
    unique: true,
    predicate: "((kind = 'module'::requirement_kind) AND (status = 'active'::completion_status))",
    usedBy: "at most one active completion per enrollment and module",
  },
  // Stage 9.2: materials
  {
    table: "materials",
    name: "materials_program_course_idx",
    columns: ["organization_id", "program_id", "course_id"],
    unique: false,
    usedBy: "covers materials_course_fk; a course's materials; the storage quota sum",
  },
  {
    table: "materials",
    name: "materials_course_module_idx",
    columns: ["organization_id", "course_id", "module_id"],
    unique: false,
    usedBy: "covers materials_module_fk; a module's materials",
  },
  {
    table: "materials",
    name: "materials_storage_key_key",
    columns: ["storage_key"],
    unique: true,
    usedBy: "every stored file belongs to exactly one material",
  },
  // Stage 11.2: assessments
  {
    table: "assessments",
    name: "assessments_program_course_idx",
    columns: ["organization_id", "program_id", "course_id"],
    unique: false,
    usedBy: "covers assessments_program_fk and assessments_course_fk; a program's assessments",
  },
  {
    table: "assessments",
    name: "assessments_program_title_key",
    columns: ["organization_id", "program_id", "title"],
    unique: true,
    predicate: "(status = 'active'::program_status)",
    usedBy: "titles unique among a program's active assessments (citext: ignoring case)",
  },
  {
    table: "assessment_criteria",
    name: "assessment_criteria_position_key",
    columns: ["organization_id", "assessment_id", "position"],
    unique: true,
    usedBy: "covers assessment_criteria_assessment_fk; an assessment's criteria in order",
  },
  {
    table: "assessment_criteria",
    name: "assessment_criteria_name_key",
    columns: ["organization_id", "assessment_id", "name"],
    unique: true,
    usedBy: "criterion names unique per assessment (citext: ignoring case)",
  },
  // Stage 11.3: attempts
  {
    table: "assessment_attempts",
    name: "assessment_attempts_number_key",
    columns: ["organization_id", "enrollment_id", "assessment_id", "attempt_number"],
    unique: true,
    usedBy: "one attempt number per learner and assessment (simultaneous recordings: one wins)",
  },
  {
    table: "assessment_attempts",
    name: "assessment_attempts_enrollment_idx",
    columns: ["organization_id", "enrollment_id", "learner_user_id"],
    unique: false,
    usedBy: "covers assessment_attempts_enrollment_fk; a learner's attempts",
  },
  {
    table: "assessment_attempt_scores",
    name: "assessment_attempt_scores_criterion_idx",
    columns: ["organization_id", "assessment_id", "criterion_id"],
    unique: false,
    usedBy: "covers assessment_attempt_scores_criterion_fk",
  },
  // Stage 11.4: new requirement kinds
  {
    table: "assessments",
    name: "assessments_program_id_key",
    columns: ["organization_id", "program_id", "id"],
    unique: true,
    usedBy: "target of credential_requirements_assessment_fk (required assessment in the program)",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_assessment_idx",
    columns: ["organization_id", "program_id", "assessment_id"],
    unique: false,
    usedBy: "covers credential_requirements_assessment_fk; assessment archive guard",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_assessment_key",
    columns: ["organization_id", "program_id", "assessment_id"],
    unique: true,
    predicate: "((assessment_id IS NOT NULL) AND (status = 'active'::program_status))",
    usedBy: "an assessment is required at most once per program",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_min_days_key",
    columns: ["organization_id", "program_id"],
    unique: true,
    predicate: "((min_days IS NOT NULL) AND (status = 'active'::program_status))",
    usedBy: "one active minimum programme duration per program",
  },
  {
    table: "credential_requirements",
    name: "credential_requirements_category_key",
    columns: ["organization_id", "program_id", "hour_category"],
    unique: true,
    predicate: "((hour_category IS NOT NULL) AND (status = 'active'::program_status))",
    usedBy: "one active approved-hours requirement per hour category and program",
  },
];

export function expectedIndexProblems(
  indexes: IndexRow[],
  expected: readonly ExpectedIndex[] = EXPECTED_INDEXES,
): string[] {
  const problems: string[] = [];
  for (const e of expected) {
    const ix = indexes.find((i) => i.table === e.table && i.name === e.name);
    if (!ix) {
      problems.push(`${e.table}.${e.name} is missing (needed by: ${e.usedBy}).`);
      continue;
    }
    if (ix.columns.join(",") !== e.columns.join(",")) {
      problems.push(
        `${e.name}: columns are (${ix.columns.join(", ")}), expected (${e.columns.join(", ")}).`,
      );
    }
    if (ix.unique !== e.unique) problems.push(`${e.name}: unique should be ${e.unique}.`);
    if ((ix.predicate ?? undefined) !== e.predicate) {
      problems.push(
        `${e.name}: WHERE clause is ${ix.predicate ?? "none"}, expected ${e.predicate ?? "none"}.`,
      );
    }
    if (!ix.valid) problems.push(`${e.name}: index is not valid (failed concurrent build?).`);
  }
  return problems;
}

/** All guards together. */
export function schemaProblems(catalog: Catalog): string[] {
  return [
    ...foreignKeyIndexProblems(catalog),
    ...tenantTableProblems(catalog.tables),
    ...expectedIndexProblems(catalog.indexes),
  ];
}
