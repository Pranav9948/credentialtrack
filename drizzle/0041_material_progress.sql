CREATE TABLE "material_progress" (
	"organization_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"material_id" uuid NOT NULL,
	"first_opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "material_progress_pkey" PRIMARY KEY("organization_id","user_id","material_id")
);
--> statement-breakpoint
ALTER TABLE "material_progress" ADD CONSTRAINT "material_progress_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "material_progress" ADD CONSTRAINT "material_progress_material_id_materials_id_fk" FOREIGN KEY ("material_id") REFERENCES "public"."materials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "material_progress_material_idx" ON "material_progress" USING btree ("material_id");--> statement-breakpoint
CREATE INDEX "material_progress_user_idx" ON "material_progress" USING btree ("user_id");--> statement-breakpoint
-- =====================================================================================
-- Material progress (Stage 12.11, My training) - security in the SAME migration as the table.
--
-- What it is: the CALLING learner's own record of each course material - when they first opened
-- it and when they completed it. Shown to that learner only. It does NOT count toward
-- requirements, eligibility, hours or certificates (nothing reads it except app.my_materials).
--
-- Completion rule:
--   file (PDF, Word, Excel, PowerPoint, image)  completed the first time it is opened
--   video (video/*)                             opened = started; completed only by the event
--                                               'video_watched' (sent by the player at the end)
--   Completion is never undone (completed_at is set once).
--
-- Access: the app role has NO privilege and NO policy on the table (forced RLS). Only:
--   app.my_materials(org)                          the caller's visible materials, in course and
--                                                  module order, with their own progress
--   app.record_material_progress(org, id, event)   records for the CALLER only, and only for a
--                                                  material app.learner_can_view_material lets
--                                                  them open right now (otherwise: nothing)
-- Both run for the session's user in the session's organization; staff, other users, another
-- organization or no session get no rows and record nothing.
-- =====================================================================================

-- ----------------------------------------------------------------------- privileges
REVOKE ALL ON public.material_progress FROM PUBLIC, credentialtrack_app;
GRANT SELECT, INSERT, UPDATE ON public.material_progress TO credentialtrack_rls;

-- ---------------------------------------------------------------- row-level security
ALTER TABLE public.material_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.material_progress FORCE ROW LEVEL SECURITY;
-- No policy for the app role: it can never see or change a row directly.
CREATE POLICY rls_helper_all ON public.material_progress AS PERMISSIVE FOR ALL
  TO credentialtrack_rls USING (true) WITH CHECK (true);

SET ROLE credentialtrack_rls;

-- ------------------------------------------------------------------------ functions
-- The materials the CALLING learner may open now (app.learner_can_view_material: available;
-- program, course and module active; ACTIVE or COMPLETED enrollment of the current learner
-- membership), with course and module names and their order, and the caller's own progress.
-- Ordered by program, then course position, then module position (materials without a module
-- first), then upload order. Never the storage key.
CREATE FUNCTION app.my_materials(p_org_id uuid)
  RETURNS TABLE (material_id uuid, program_id uuid, program_name text, course_id uuid,
                 course_name text, course_position integer, module_id uuid, module_name text,
                 module_position integer, title text, description text, file_name text,
                 mime_type text, size_bytes bigint, updated_at timestamptz,
                 first_opened_at timestamptz, completed_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
    SELECT mt.id, mt.program_id, p.name::text, mt.course_id, co.name::text, co.position,
           mt.module_id, mo.name::text, mo.position, mt.title, mt.description, mt.file_name,
           mt.mime_type, mt.size_bytes, mt.updated_at, mp.first_opened_at, mp.completed_at
      FROM public.materials mt
      JOIN public.programs p ON p.organization_id = mt.organization_id AND p.id = mt.program_id
      JOIN public.courses co ON co.organization_id = mt.organization_id AND co.id = mt.course_id
      LEFT JOIN public.modules mo
        ON mo.organization_id = mt.organization_id AND mo.id = mt.module_id
      LEFT JOIN public.material_progress mp
        ON mp.organization_id = mt.organization_id AND mp.material_id = mt.id
       AND mp.user_id = app.current_user_id()
     WHERE p_org_id = app.current_org_id()
       AND app.current_user_id() IS NOT NULL
       AND mt.organization_id = p_org_id
       AND mt.status = 'available'
       AND app.learner_can_view_material(p_org_id, mt.id)
     ORDER BY p.name, p.id, co.position, co.id, mo.position NULLS FIRST, mo.id, mt.created_at,
              mt.id $$;

-- Records progress for the CALLING learner. p_event: 'opened' (the material was opened through
-- /materials/{id}/open) or 'video_watched' (the player reached the end of a video). Returns the
-- material's completed_at after the call (NULL: not completed yet, or nothing was recorded
-- because the caller may not open this material now).
CREATE FUNCTION app.record_material_progress(p_org_id uuid, p_material_id uuid, p_event text)
  RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
  AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_mime text;
  v_complete boolean;
  v_done timestamptz;
BEGIN
  IF p_event IS NULL OR p_event NOT IN ('opened', 'video_watched') THEN
    RAISE EXCEPTION 'Unknown material progress event' USING ERRCODE = '22023';
  END IF;
  IF v_user IS NULL OR p_org_id IS NULL OR p_material_id IS NULL
     OR p_org_id IS DISTINCT FROM app.current_org_id()
     OR NOT app.learner_can_view_material(p_org_id, p_material_id) THEN
    RETURN NULL;
  END IF;
  SELECT mt.mime_type INTO v_mime FROM public.materials mt
   WHERE mt.organization_id = p_org_id AND mt.id = p_material_id;
  -- Files are done once opened; a video only when it was watched to the end.
  v_complete := v_mime NOT LIKE 'video/%' OR p_event = 'video_watched';

  INSERT INTO public.material_progress AS mp
         (organization_id, user_id, material_id, first_opened_at, completed_at)
  VALUES (p_org_id, v_user, p_material_id, now(), CASE WHEN v_complete THEN now() END)
  ON CONFLICT (organization_id, user_id, material_id) DO UPDATE
     SET completed_at = COALESCE(mp.completed_at, EXCLUDED.completed_at)
  RETURNING mp.completed_at INTO v_done;
  RETURN v_done;
END $$;

REVOKE ALL ON FUNCTION app.my_materials(uuid), app.record_material_progress(uuid, uuid, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.my_materials(uuid), app.record_material_progress(uuid, uuid, text)
  TO credentialtrack_app;
RESET ROLE;

-- ---------------------------------------------------------------------- triggers
CREATE TRIGGER material_progress_timestamps BEFORE INSERT OR UPDATE ON public.material_progress
  FOR EACH ROW EXECUTE FUNCTION app.touch_timestamps();
