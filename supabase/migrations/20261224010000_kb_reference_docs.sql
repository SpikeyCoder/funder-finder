-- Project Workspace saves a grant's reference documents with source_type
-- 'reference_doc', which the original check refused, so none was ever saved.
ALTER TABLE public.application_knowledge_base
  DROP CONSTRAINT IF EXISTS application_knowledge_base_source_type_check;
ALTER TABLE public.application_knowledge_base
  ADD CONSTRAINT application_knowledge_base_source_type_check
  CHECK (source_type IN ('upload', 'manual', 'ai_generated', 'reference_doc'));
