-- grant-uploads takes files at the two places the site puts them:
--   <session uuid>/<uuid>.<ext>                   AI Grant Writer
--   reference-docs/<user>/<grant uuid>/<ms>.<ext>  a grant's reference documents
-- Keep in step with isGrantWriterUploadPath and isReferenceDocPath.
DROP POLICY IF EXISTS "grant-uploads: owner uploads" ON storage.objects;
CREATE POLICY "grant-uploads: owner uploads" ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'grant-uploads'
    AND owner_id = (SELECT auth.uid())::text
    AND (
      name ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[^./]+$'
      OR name ~ ('^reference-docs/' || (SELECT auth.uid())::text || '/[0-9a-f-]{36}/[0-9]+\.[^./]+$')
    )
  );
