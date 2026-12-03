ALTER TYPE "public"."hour_entry_status" ADD VALUE 'revoked';--> statement-breakpoint
ALTER TABLE "hour_entries" DROP CONSTRAINT "hour_entries_lifecycle";--> statement-breakpoint
ALTER TABLE "hour_entries" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hour_entries" ADD COLUMN "revoked_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "hour_entries" ADD COLUMN "revocation_reason" text;--> statement-breakpoint
ALTER TABLE "hour_entries" ADD CONSTRAINT "hour_entries_revoked_by_user_id_users_id_fk" FOREIGN KEY ("revoked_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hour_entries" ADD CONSTRAINT "hour_entries_revocation" CHECK (("hour_entries"."status"::text <> 'revoked' AND "hour_entries"."revoked_at" IS NULL AND "hour_entries"."revoked_by_user_id" IS NULL
            AND "hour_entries"."revocation_reason" IS NULL)
       OR ("hour_entries"."status"::text = 'revoked' AND "hour_entries"."revoked_at" IS NOT NULL
            AND "hour_entries"."revocation_reason" IS NOT NULL AND "hour_entries"."revocation_reason" ~ '[^[:space:]]'
            AND char_length("hour_entries"."revocation_reason") <= 1000));--> statement-breakpoint
ALTER TABLE "hour_entries" ADD CONSTRAINT "hour_entries_lifecycle" CHECK (("hour_entries"."status" = 'submitted' AND "hour_entries"."reviewed_at" IS NULL AND "hour_entries"."reviewed_by_user_id" IS NULL
            AND "hour_entries"."review_note" IS NULL AND "hour_entries"."withdrawn_at" IS NULL)
       OR ("hour_entries"."status" = 'approved' AND "hour_entries"."reviewed_at" IS NOT NULL AND "hour_entries"."withdrawn_at" IS NULL)
       OR ("hour_entries"."status" = 'rejected' AND "hour_entries"."reviewed_at" IS NOT NULL AND "hour_entries"."withdrawn_at" IS NULL
            AND "hour_entries"."review_note" IS NOT NULL AND btrim("hour_entries"."review_note") <> '')
       OR ("hour_entries"."status" = 'withdrawn' AND "hour_entries"."withdrawn_at" IS NOT NULL AND "hour_entries"."reviewed_at" IS NULL
            AND "hour_entries"."reviewed_by_user_id" IS NULL AND "hour_entries"."review_note" IS NULL)
       OR ("hour_entries"."status"::text = 'revoked' AND "hour_entries"."reviewed_at" IS NOT NULL AND "hour_entries"."withdrawn_at" IS NULL));
--> statement-breakpoint
-- =====================================================================================
-- Revoking an approval (Stage 10.5).
--
--   approved -> revoked   owner, admin, coordinator only; a non-empty reason is required; through
--                         app.hours_revoke_approval (audited as hours.approval_revoked - WITHOUT the
--                         reason). Who and when are set by the guard. Final: nothing changes after.
--   history kept          the entry is never deleted; the approval (reviewed_at/by, review_note)
--                         stays; the reason is stored on the entry (like a rejection reason)
--   counting              every total and progress figure counts status = 'approved' only, so a
--                         revoked entry stops counting; the existing statement trigger
--                         progress_bump_update (0017) raises the cohort's progress revision on
--                         this UPDATE like on any other, so live progress follows
--   everything else       approval and rejection are unchanged
-- NOTE: drizzle applies all pending migrations in ONE transaction, and PostgreSQL forbids using
-- an enum value added in the same transaction. So nothing here evaluates 'revoked' as an enum
-- literal while migrating: the checks above compare status::text, and the PL/pgSQL bodies below
-- are only evaluated when they run (after the migration committed).
-- =====================================================================================

GRANT UPDATE (revocation_reason) ON public.hour_entries TO credentialtrack_rls;

SET ROLE credentialtrack_rls;

-- Owner/admin/coordinator revoke an APPROVED entry with a reason. Returns the entry id, or NULL if
-- the caller may not do this / the entry is not in the organization. Locks: the entry only.
CREATE FUNCTION app.hours_revoke_approval(p_org_id uuid, p_entry_id uuid, p_reason text)
  RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_old record;
  -- Trim all whitespace (btrim only removes spaces); whitespace-only means no reason.
  v_reason text := NULLIF(regexp_replace(p_reason, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '');
BEGIN
  IF p_org_id IS DISTINCT FROM app.current_org_id() OR app.current_user_id() IS NULL
     OR NOT app.has_org_role(p_org_id, ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_old FROM public.hour_entries h
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_old.status::text <> 'approved' THEN
    RAISE EXCEPTION 'Only approved hour entries can be revoked' USING ERRCODE = '23514';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'A reason is required to revoke an approval' USING ERRCODE = '23514';
  END IF;
  UPDATE public.hour_entries h
     SET status = 'revoked'::public.hour_entry_status, revocation_reason = v_reason
   WHERE h.organization_id = p_org_id AND h.id = p_entry_id;
  -- Never the reason (it may contain personal details) or the description.
  INSERT INTO public.audit_events (organization_id, actor_user_id, action, target_type, target_id, details)
  VALUES (p_org_id, app.current_user_id(), 'hours.approval_revoked', 'hour_entry', p_entry_id::text,
          jsonb_build_object('entryId', p_entry_id, 'enrollmentId', v_old.enrollment_id,
                             'learnerUserId', v_old.learner_user_id, 'minutes', v_old.minutes,
                             'from', 'approved', 'to', 'revoked'));
  RETURN p_entry_id;
END $$;

REVOKE ALL ON FUNCTION app.hours_revoke_approval(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.hours_revoke_approval(uuid, uuid, text) TO credentialtrack_app;

-- The guard (as in 0021) plus the revocation rules.
CREATE OR REPLACE FUNCTION app.hour_entries_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v record;
  v_latest date := (now() AT TIME ZONE 'UTC')::date + 1;
  v_start date;
  v_end date;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'submitted' OR NEW.reviewed_at IS NOT NULL OR NEW.reviewed_by_user_id IS NOT NULL
       OR NEW.review_note IS NOT NULL OR NEW.withdrawn_at IS NOT NULL
       OR NEW.revoked_at IS NOT NULL OR NEW.revoked_by_user_id IS NOT NULL
       OR NEW.revocation_reason IS NOT NULL THEN
      RAISE EXCEPTION 'A new hour entry must be submitted' USING ERRCODE = '23514';
    END IF;
    -- Lock order: cohort -> enrollment (the new entry row does not exist yet).
    SELECT * INTO v FROM app.lock_for_hours(NEW.organization_id, NEW.enrollment_id);
    IF v.enrollment_status IS DISTINCT FROM 'active' OR v.cohort_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Hours can only be logged for active enrollments in active cohorts'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.activity_date < v.cohort_start OR NEW.activity_date > LEAST(v.cohort_end, v_latest) THEN
      RAISE EXCEPTION 'The activity date must be within the cohort dates and not in the future'
        USING ERRCODE = '23514';
    END IF;
    -- Stage 10.4: an optional reviewer must be an active trainer of this cohort.
    IF NEW.assigned_reviewer_user_id IS NOT NULL AND (
         NEW.assigned_reviewer_user_id = NEW.learner_user_id
         OR NOT app.is_active_cohort_trainer(NEW.organization_id, NEW.enrollment_id,
                                              NEW.assigned_reviewer_user_id)) THEN
      RAISE EXCEPTION 'The reviewer must be an active trainer of this cohort' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE (only inside the definer functions: hours_edit / hours_withdraw / hours_review /
  -- hours_assign_reviewer / hours_revoke_approval)
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.enrollment_id IS DISTINCT FROM OLD.enrollment_id
     OR NEW.learner_user_id IS DISTINCT FROM OLD.learner_user_id THEN
    RAISE EXCEPTION 'Hour entry ownership cannot be changed' USING ERRCODE = '42501';
  END IF;

  -- Stage 10.5: revoking an approval (approved -> revoked) - nothing else changes.
  IF NEW.status::text = 'revoked' AND OLD.status::text <> 'revoked' THEN
    IF OLD.status::text <> 'approved' THEN
      RAISE EXCEPTION 'Only approved hour entries can be revoked' USING ERRCODE = '23514';
    END IF;
    IF app.current_user_id() IS NULL OR NOT app.has_org_role(OLD.organization_id,
         ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
      RAISE EXCEPTION 'Only coordinators, admins and owners can revoke approvals'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.activity_date IS DISTINCT FROM OLD.activity_date OR NEW.minutes IS DISTINCT FROM OLD.minutes
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.assigned_reviewer_user_id IS DISTINCT FROM OLD.assigned_reviewer_user_id
       OR NEW.review_note IS DISTINCT FROM OLD.review_note THEN
      RAISE EXCEPTION 'Hour entry details cannot be changed when revoking' USING ERRCODE = '23514';
    END IF;
    IF NEW.revocation_reason IS NULL OR NEW.revocation_reason !~ '[^[:space:]]' THEN
      RAISE EXCEPTION 'A reason is required to revoke an approval' USING ERRCODE = '23514';
    END IF;
    -- The approval stays as history; who and when come from here.
    NEW.reviewed_at := OLD.reviewed_at;
    NEW.reviewed_by_user_id := OLD.reviewed_by_user_id;
    NEW.withdrawn_at := OLD.withdrawn_at;
    NEW.revoked_at := now();
    NEW.revoked_by_user_id := app.current_user_id();
    RETURN NEW;
  END IF;

  IF OLD.status <> 'submitted' THEN
    RAISE EXCEPTION 'Only submitted hour entries can be changed' USING ERRCODE = '23514';
  END IF;
  -- Lifecycle fields always come from here, never from the statement.
  NEW.reviewed_at := OLD.reviewed_at;
  NEW.reviewed_by_user_id := OLD.reviewed_by_user_id;
  NEW.withdrawn_at := OLD.withdrawn_at;
  NEW.revoked_at := OLD.revoked_at;
  NEW.revoked_by_user_id := OLD.revoked_by_user_id;
  IF NEW.revocation_reason IS DISTINCT FROM OLD.revocation_reason THEN
    RAISE EXCEPTION 'Revocation reasons can only be set when revoking' USING ERRCODE = '23514';
  END IF;

  -- Stage 10.4: (re)assigning the reviewer - nothing else may change in the same statement, only
  -- owner/admin/coordinator, and only to an active trainer of the cohort (or NULL).
  IF NEW.assigned_reviewer_user_id IS DISTINCT FROM OLD.assigned_reviewer_user_id THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.activity_date IS DISTINCT FROM OLD.activity_date
       OR NEW.minutes IS DISTINCT FROM OLD.minutes
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.review_note IS DISTINCT FROM OLD.review_note THEN
      RAISE EXCEPTION 'The reviewer can only be changed on its own' USING ERRCODE = '23514';
    END IF;
    IF app.current_user_id() IS NULL OR NOT app.has_org_role(OLD.organization_id,
         ARRAY['owner', 'admin', 'coordinator']::public.member_role[]) THEN
      RAISE EXCEPTION 'Only coordinators, admins and owners can assign reviewers'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.assigned_reviewer_user_id IS NOT NULL AND (
         NEW.assigned_reviewer_user_id = OLD.learner_user_id
         OR NOT app.is_active_cohort_trainer(OLD.organization_id, OLD.enrollment_id,
                                              NEW.assigned_reviewer_user_id)) THEN
      RAISE EXCEPTION 'The reviewer must be an active trainer of this cohort' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IN ('submitted', 'withdrawn') THEN
    -- The learner's own changes.
    IF app.current_user_id() IS DISTINCT FROM OLD.learner_user_id THEN
      RAISE EXCEPTION 'Only the learner can change their own hour entry' USING ERRCODE = '42501';
    END IF;
    IF NEW.review_note IS DISTINCT FROM OLD.review_note THEN
      RAISE EXCEPTION 'Review notes can only be set when reviewing' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'withdrawn' THEN
      IF NEW.activity_date IS DISTINCT FROM OLD.activity_date OR NEW.minutes IS DISTINCT FROM OLD.minutes
         OR NEW.description IS DISTINCT FROM OLD.description
         OR NEW.category IS DISTINCT FROM OLD.category THEN
        RAISE EXCEPTION 'Hour entry details cannot be changed when withdrawing or reviewing'
          USING ERRCODE = '23514';
      END IF;
      NEW.withdrawn_at := now();
    ELSIF NEW.activity_date IS DISTINCT FROM OLD.activity_date THEN
      SELECT c.start_date, c.end_date INTO v_start, v_end
        FROM public.enrollments e
        JOIN public.cohorts c ON c.organization_id = e.organization_id AND c.id = e.cohort_id
       WHERE e.organization_id = NEW.organization_id AND e.id = NEW.enrollment_id;
      IF NEW.activity_date < v_start OR NEW.activity_date > LEAST(v_end, v_latest) THEN
        RAISE EXCEPTION 'The activity date must be within the cohort dates and not in the future'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    -- approved / rejected: staff review, never by the entry's own learner.
    IF app.current_user_id() IS NULL OR app.current_user_id() = OLD.learner_user_id THEN
      RAISE EXCEPTION 'You cannot review your own hours' USING ERRCODE = '42501';
    END IF;
    IF NOT app.has_org_role(OLD.organization_id,
             ARRAY['owner', 'admin', 'coordinator', 'assessor']::public.member_role[]) THEN
      RAISE EXCEPTION 'Only staff can review hours' USING ERRCODE = '42501';
    END IF;
    -- Stage 10.3: assessors only for cohorts where they are an active trainer.
    IF NOT app.can_review_hours(OLD.organization_id, OLD.enrollment_id) THEN
      RAISE EXCEPTION 'You can only review hours for cohorts where you are an assigned trainer'
        USING ERRCODE = '42501';
    END IF;
    IF NEW.activity_date IS DISTINCT FROM OLD.activity_date OR NEW.minutes IS DISTINCT FROM OLD.minutes
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.category IS DISTINCT FROM OLD.category THEN
      RAISE EXCEPTION 'Hour entry details cannot be changed when withdrawing or reviewing'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'rejected' AND (NEW.review_note IS NULL OR btrim(NEW.review_note) = '') THEN
      RAISE EXCEPTION 'A reason is required to reject hours' USING ERRCODE = '23514';
    END IF;
    NEW.reviewed_at := now();
    NEW.reviewed_by_user_id := app.current_user_id();
  END IF;
  RETURN NEW;
END $$;

RESET ROLE;
