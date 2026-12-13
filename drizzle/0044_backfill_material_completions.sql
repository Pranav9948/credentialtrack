-- =====================================================================================
-- Stage 12.12 (part 3): one-time repair - automatic course / module completions for learners
-- who finished their materials BEFORE automatic completion existed.
--
-- Why: drizzle/0041 recorded material progress, but courses were only completed automatically
-- from drizzle/0042 on, and only at the moment a material BECOMES completed. A learner who had
-- already finished every material of a course before 0042 therefore had no course completion,
-- could never get one (opening or marking the material again does not "become" completed), was
-- never ready for the assessment and showed 0% progress.
--
-- What it does: for every learner material that is completed, it runs the same trusted function
-- the app uses when a material is completed (app.material_auto_complete), as that learner.
-- That function already checks everything: only active enrollments of that program, only when
-- EVERY available material of the course (or module) is completed, never for a practical course
-- (app.materials_all_completed, drizzle/0043), never twice (an active completion is skipped),
-- and it writes the usual completion.recorded audit event (source "materials").
-- Extra rule here: a course where staff REVOKED a completion of this learner is skipped, so a
-- revocation is never undone by this repair.
--
-- Safe to run on any database: it only INSERTs completions through the guarded path; no table,
-- column, policy or grant changes; nothing is deleted; running it again adds nothing.
-- =====================================================================================

SET ROLE credentialtrack_rls;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT ON (mp.organization_id, mp.user_id, m.course_id, m.module_id)
           mp.organization_id AS org_id, mp.user_id, mp.material_id
      FROM public.material_progress mp
      JOIN public.materials m ON m.organization_id = mp.organization_id AND m.id = mp.material_id
     WHERE mp.completed_at IS NOT NULL
       AND m.course_id IS NOT NULL
       AND NOT EXISTS (
             SELECT 1 FROM public.completions c
              WHERE c.organization_id = mp.organization_id
                AND c.learner_user_id = mp.user_id
                AND c.course_id = m.course_id
                AND c.status = 'revoked')
     ORDER BY mp.organization_id, mp.user_id, m.course_id, m.module_id, mp.material_id
  LOOP
    -- Act as the learner, exactly as when they complete a material themselves.
    PERFORM set_config('app.user_id', r.user_id::text, true);
    PERFORM set_config('app.org_id', r.org_id::text, true);
    PERFORM app.material_auto_complete(r.org_id, r.material_id);
  END LOOP;
  PERFORM set_config('app.user_id', '', true);
  PERFORM set_config('app.org_id', '', true);
END $$;

RESET ROLE;
