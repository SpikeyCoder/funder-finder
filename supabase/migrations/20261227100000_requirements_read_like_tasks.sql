-- Post-award requirements are read as tasks are: by project.
ALTER POLICY compliance_select ON public.compliance_requirements
  USING (user_id = (SELECT auth.uid()) AND private.can_view_project(project_id));
