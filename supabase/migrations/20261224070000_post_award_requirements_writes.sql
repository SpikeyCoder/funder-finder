-- Post-award requirements are written by the compliance function, as tasks and
-- teams are by theirs. People still read their own.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.compliance_requirements FROM anon, authenticated;
DROP POLICY IF EXISTS compliance_insert ON public.compliance_requirements;
DROP POLICY IF EXISTS compliance_update ON public.compliance_requirements;
DROP POLICY IF EXISTS compliance_delete ON public.compliance_requirements;
