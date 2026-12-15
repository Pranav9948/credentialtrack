import { randomUUID } from "node:crypto";
import pg from "pg";
import { TEST_DB } from "./test-db";

/**
 * Stage 13 integration fixtures (tests 22a-22i). Everything runs inside ONE transaction on the
 * test database's admin connection and is rolled back afterwards, so files never see each
 * other's rows. Roles are switched with SET LOCAL ROLE (the integration roles are NOLOGIN
 * locally and in CI: nobody can connect as them without a deployment password).
 */
export const INTEGRATION_ROLES = {
  ingest: "credentialtrack_integration_ingest",
  processor: "credentialtrack_integration_processor",
  api: "credentialtrack_integration_api",
} as const;
export type IntegrationRole = (typeof INTEGRATION_ROLES)[keyof typeof INTEGRATION_ROLES];
export const APP_ROLE = "credentialtrack_app";

/** Exact allow-lists (design 14.2.3). Test 22a compares the catalog with these. */
export const ALLOW_LISTS: Record<IntegrationRole, string[]> = {
  credentialtrack_integration_ingest: [
    "app.ingest_active_signing_secrets(uuid)",
    "app.ingest_record_event(uuid,uuid,text,text,jsonb,text)",
    "app.ingest_resolve_integration(text)",
  ],
  credentialtrack_integration_processor: [
    "app.processor_claim_events(integer)",
    "app.processor_fail_event(uuid,uuid,text,boolean)",
    // 0054: handler + completion in one call (replaces handle_ping/_enrollment, complete).
    "app.processor_process_event(uuid,uuid)",
    "app.processor_retention_cleanup()",
  ],
  credentialtrack_integration_api: [
    "app.api_authorization_snapshot(text)",
    "app.api_enroll_learner(uuid,uuid)",
    "app.api_get_certificate(uuid)",
    "app.api_get_event(uuid)",
    "app.api_idempotency_begin(text,text,text)",
    "app.api_idempotency_finish(text,smallint,jsonb)",
    "app.api_list_certificates(text,timestamp with time zone,uuid,integer)",
    "app.api_list_enrollments(uuid,uuid,integer)",
    "app.api_list_events(text,text,uuid,integer)",
    "app.api_list_members(text,uuid,integer)",
    "app.api_me()",
    "app.api_replay_event(uuid)",
  ],
};

/** Internal helpers: executable by nobody (test 22c). */
export const INTERNAL_FUNCTIONS = [
  "app.api_context(text)",
  "app.integration_admin_check(uuid)",
  // 0051: no longer executable by the web app (reserve -> confirm instead).
  "app.integration_api_client_add(uuid,uuid,text)",
  "app.integration_api_clients_cognito_cleanup()",
  // 0053: secret IDs recorded by completed adds (used by begin and claim only).
  "app.integration_api_secret_recorded_ids(uuid)",
  "app.integration_check_config(member_role,text[],text[])",
  // 0054: + p_event_id (recorded in the webhook enrollment audit entry).
  "app.integration_enroll_core(uuid,uuid,uuid,uuid,uuid,text,uuid)",
  "app.integration_guard(uuid,text,text)",
  "app.integration_lock_for_admin(uuid,uuid)",
  "app.integration_new_public_id()",
  "app.integration_replay_core(uuid,uuid,uuid,uuid,text)",
  "app.integration_scope_roles(text)",
  "app.memberships_integration_guard()",
  "app.processor_claimed_event(uuid,uuid)",
  // 0054: the handlers, called only by processor_process_event with the locked row.
  "app.processor_run_enrollment(inbound_events)",
  "app.processor_run_ping(inbound_events)",
];

/** Web-only integration admin functions (credentialtrack_app only). */
export const WEB_ADMIN_FUNCTIONS = [
  "app.integration_admin_replay(uuid,uuid)",
  "app.integration_api_client_abandon(uuid,uuid,uuid,text)",
  "app.integration_api_client_confirm(uuid,uuid,uuid,text)",
  "app.integration_api_client_list(uuid,uuid)",
  "app.integration_api_client_reserve(uuid,uuid)",
  "app.integration_api_client_revoke(uuid,uuid,text)",
  "app.integration_api_secret_op_begin(uuid,uuid,text,text,text[],text)",
  "app.integration_api_secret_op_fail(uuid,uuid,uuid,text)",
  "app.integration_api_secret_op_finish(uuid,uuid,uuid,text,text,boolean)",
  "app.integration_api_secret_op_list(uuid,uuid)",
  "app.integration_api_secret_op_retry(uuid,uuid)",
  "app.integration_api_secret_ops_claim(uuid,integer)",
  "app.integration_archive(uuid,uuid)",
  "app.integration_cognito_task_complete(uuid,uuid,uuid,text)",
  "app.integration_cognito_task_fail(uuid,uuid,uuid,text)",
  "app.integration_cognito_task_list(uuid,uuid)",
  "app.integration_cognito_task_retry(uuid,uuid)",
  "app.integration_cognito_tasks_claim(uuid,integer)",
  "app.integration_create(uuid,text,text[],text[])",
  "app.integration_disable(uuid,uuid)",
  "app.integration_enable(uuid,uuid)",
  "app.integration_reassign(uuid,uuid,uuid)",
  "app.integration_secret_add(uuid,uuid,uuid,text,bytea,bytea,bytea,bytea)",
  "app.integration_secret_revoke(uuid,uuid,uuid)",
  "app.integration_signing_secret_list(uuid,uuid)",
  "app.integration_update(uuid,uuid,text,text[],text[])",
];

export const ALL_SCOPES = [
  "events.read",
  "events.replay",
  "members.read",
  "enrollments.read",
  "enrollments.write",
  "certificates.read",
];

const KMS_ARN = "arn:aws:kms:ap-southeast-2:123456789012:key/00000000-0000-0000-0000-000000000000";

export interface Org {
  id: string;
  owner: string;
  admin: string;
  coordinator: string;
  learner1: string;
  learner2: string;
  program: string;
  archivedProgram: string;
  cohort: string;
  closedCohort: string;
  archivedCohort: string;
  enrollment: string;
  certificate: string;
  integration: string;
  publicId: string;
  clientId: string;
  secret: string;
  eventPing: string;
  eventEnroll: string;
}

/** A transaction-bound session on the admin connection. */
export class Session {
  constructor(readonly client: pg.Client) {}

  q(sql: string, params: unknown[] = []) {
    return this.client.query(sql, params);
  }

  /**
   * Runs one statement as `role` with the given transaction-local context. Changes are kept;
   * on error the statement is undone (savepoint) and the error rethrown.
   */
  async as(
    role: string,
    sql: string,
    params: unknown[] = [],
    ctx: { userId?: string; orgId?: string; integrationId?: string; clientId?: string } = {},
  ) {
    await this.q("SAVEPOINT as_role");
    try {
      await this.q(
        `SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true),
                set_config('app.integration_id', $3, true),
                set_config('app.integration_client_id', $4, true)`,
        [ctx.userId ?? "", ctx.orgId ?? "", ctx.integrationId ?? "", ctx.clientId ?? ""],
      );
      await this.q(`SET LOCAL ROLE ${role}`);
      const result = await this.q(sql, params);
      await this.q("RESET ROLE");
      await this.q("RELEASE SAVEPOINT as_role");
      return result;
    } catch (error) {
      await this.q("ROLLBACK TO SAVEPOINT as_role");
      throw error;
    }
  }

  /** Expects `role` to be refused; returns the SQLSTATE and message. */
  async refused(
    role: string,
    sql: string,
    params: unknown[] = [],
    ctx: Parameters<Session["as"]>[3] = {},
  ): Promise<{ code: string; message: string }> {
    try {
      await this.as(role, sql, params, ctx);
    } catch (error) {
      const e = error as { code?: string; message: string };
      return { code: e.code ?? "", message: e.message };
    }
    throw new Error(`Expected ${role} to be refused: ${sql}`);
  }

  /** The API context of an organization's integration (what the API Lambda would set). */
  apiCtx(org: Org) {
    return {
      userId: org.owner,
      orgId: org.id,
      integrationId: org.integration,
      clientId: org.clientId,
    };
  }

  async createOrg(label: string): Promise<Org> {
    const u = () => randomUUID();
    const o: Org = {
      id: u(),
      owner: u(),
      admin: u(),
      coordinator: u(),
      learner1: u(),
      learner2: u(),
      program: u(),
      archivedProgram: u(),
      cohort: u(),
      closedCohort: u(),
      archivedCohort: u(),
      enrollment: u(),
      certificate: u(),
      integration: u(),
      publicId: `int_${randomUUID().replace(/-/g, "").slice(0, 22)}`,
      clientId: `client${randomUUID().replace(/-/g, "").slice(0, 20)}`,
      secret: u(),
      eventPing: u(),
      eventEnroll: u(),
    };
    const tag = o.id.slice(0, 8);
    const people: [string, string][] = [
      [o.owner, "owner"],
      [o.admin, "admin"],
      [o.coordinator, "coordinator"],
      [o.learner1, "learner"],
      [o.learner2, "learner"],
    ];
    for (const [id, role] of people) {
      await this.q("INSERT INTO users (id, cognito_sub, email, name) VALUES ($1,$2,$3,$4)", [
        id,
        `sub-${id}`,
        `${role}-${id.slice(0, 8)}@${label}.example`,
        `${label} ${role}`,
      ]);
    }
    await this.q(
      "INSERT INTO organizations (id, slug, name, created_by_user_id) VALUES ($1,$2,$3,$4)",
      [o.id, `it-${label}-${tag}`, `Integration test ${label}`, o.owner],
    );
    for (const [id, role] of people) {
      await this.q("INSERT INTO memberships (organization_id, user_id, role) VALUES ($1,$2,$3)", [
        o.id,
        id,
        role,
      ]);
    }
    // Training fixtures without their guard triggers (setup only; restored below).
    await this.q("SET LOCAL session_replication_role = replica");
    await this.q(
      `INSERT INTO programs (id, organization_id, name, status) VALUES
         ($1,$3,'Program','active'), ($2,$3,'Archived program','archived')`,
      [o.program, o.archivedProgram, o.id],
    );
    await this.q(
      `INSERT INTO cohorts (id, organization_id, program_id, name, start_date, end_date, status)
       VALUES ($1,$4,$5,'Open', current_date - 10, current_date + 30, 'active'),
              ($2,$4,$5,'Closed', current_date - 100, current_date - 10, 'completed'),
              ($3,$4,$6,'Of archived', current_date - 10, current_date + 30, 'active')`,
      [o.cohort, o.closedCohort, o.archivedCohort, o.id, o.program, o.archivedProgram],
    );
    await this.q(
      "INSERT INTO enrollments (id, organization_id, cohort_id, user_id) VALUES ($1,$2,$3,$4)",
      [o.enrollment, o.id, o.cohort, o.learner1],
    );
    await this.q(
      `INSERT INTO certificates (id, organization_id, enrollment_id, learner_user_id, program_id,
                                 certificate_number, verification_code, title, issued_at,
                                 expires_at, status, requirements_snapshot)
       VALUES ($1,$2,$3,$4,$5, app.new_certificate_number(now()), app.new_certificate_code(),
               'Certificate', now() - interval '10 days', now() + interval '1 year', 'valid',
               '{"version":1,"requirements":[]}'::jsonb)`,
      [o.certificate, o.id, o.enrollment, o.learner1, o.program],
    );
    await this.q("SET LOCAL session_replication_role = origin");
    await this.q(
      `INSERT INTO integrations (id, organization_id, public_id, name, acting_user_id, scopes,
                                 allowed_event_types, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$5)`,
      [
        o.integration,
        o.id,
        o.publicId,
        `${label} HR`,
        o.owner,
        ALL_SCOPES,
        ["ping", "enrollment.requested"],
      ],
    );
    await this.q(
      `INSERT INTO integration_api_clients (organization_id, integration_id, cognito_client_id)
       VALUES ($1,$2,$3)`,
      [o.id, o.integration, o.clientId],
    );
    await this.q(
      `INSERT INTO integration_signing_secrets (id, organization_id, integration_id, version,
         kms_key_arn, encrypted_data_key, iv, ciphertext, auth_tag)
       VALUES ($1,$2,$3,1,$4,'\\x01'::bytea, decode(repeat('00',12),'hex'), '\\x02'::bytea,
               decode(repeat('00',16),'hex'))`,
      [o.secret, o.id, o.integration, KMS_ARN],
    );
    const sha = "0".repeat(64);
    await this.q(
      `INSERT INTO inbound_events (id, organization_id, integration_id, delivery_id, event_type,
                                   payload, payload_sha256)
       VALUES ($1,$3,$4,$5,'ping','{}'::jsonb,$7),
              ($2,$3,$4,$6,'enrollment.requested',$8::jsonb,$7)`,
      [
        o.eventPing,
        o.eventEnroll,
        o.id,
        o.integration,
        `dlv-ping-${tag}`,
        `dlv-enroll-${tag}`,
        sha,
        JSON.stringify({ cohortId: o.cohort, learnerId: o.learner2 }),
      ],
    );
    return o;
  }
}

/** Opens a transaction, runs `fn`, and always rolls back. */
export async function inTransaction(fn: (s: Session) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: TEST_DB.admin });
  await client.connect();
  try {
    await client.query("BEGIN");
    await fn(new Session(client));
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

/** `SELECT schema.fn(NULL::t1, ...)` for a catalog signature like app.fn(uuid,text). */
export function nullCall(signature: string): string {
  const open = signature.indexOf("(");
  const name = signature.slice(0, open);
  const args = signature
    .slice(open + 1, -1)
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);
  return `SELECT ${name}(${args.map((t) => `NULL::${qualify(t)}`).join(", ")})`;
}

const BUILTIN_TYPES = new Set([
  "uuid",
  "text",
  "integer",
  "bigint",
  "smallint",
  "boolean",
  "jsonb",
  "json",
  "date",
  "bytea",
  "numeric",
  "inet",
  "interval",
  "timestamp with time zone",
  "timestamp without time zone",
  "character varying",
]);

/** Our own enums live in schema public, which is not on every role's search path. */
function qualify(type: string): string {
  const base = type.replace(/\[\]$/, "");
  return BUILTIN_TYPES.has(base) || base.includes(".") ? type : `public.${type}`;
}
