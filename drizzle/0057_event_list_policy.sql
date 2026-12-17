-- =====================================================================================
-- Stage 13.6 Gate 2 - event list: the Owner/Admin check once per query
-- (docs/stage-13.6-gate-2-proposal.md, Section 7).
--
-- Before, the policy called app.has_org_role for EVERY row it looked at (about 0.02 ms each).
-- PostgreSQL applies a policy before a filter such as status = 'failed', so a rare status in an
-- organization with 100,000 events took about 2 seconds. Now an uncorrelated sub-select checks
-- the role once per query (InitPlan).
--
-- The same people see the same rows: an ACTIVE owner or admin of the CURRENT organization, while
-- that organization is active. app.has_org_role, its volatility (STABLE) and its owner do not
-- change, and it still runs for the querying user.
--
-- The sub-select returns the organization the role was checked FOR, and the row must belong to
-- exactly that one. "AND (SELECT app.has_org_role(...))" alone would not be enough: a query that
-- changes app.org_id while it runs could then combine the role of one organization with the rows
-- of another.
--
-- Nothing else changes: same policy name, command (SELECT) and role (credentialtrack_app);
-- row-level security stays enabled and forced; no grant, function, table, index or data.
-- =====================================================================================
ALTER POLICY inbound_events_select ON public.inbound_events
  USING (organization_id = app.current_org_id()
         AND organization_id = (
               SELECT app.current_org_id()
                WHERE app.has_org_role(app.current_org_id(),
                                       ARRAY['owner', 'admin']::public.member_role[])));
