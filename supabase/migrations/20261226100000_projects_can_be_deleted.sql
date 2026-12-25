-- Onboarding records the first project a user makes, and that record stopped
-- the project from being deleted. Clear the record instead.
ALTER TABLE public.onboarding_progress
  DROP CONSTRAINT IF EXISTS onboarding_progress_first_project_id_fkey,
  ADD CONSTRAINT onboarding_progress_first_project_id_fkey
    FOREIGN KEY (first_project_id) REFERENCES public.projects(id) ON DELETE SET NULL;
