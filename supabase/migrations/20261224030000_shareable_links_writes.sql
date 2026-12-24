-- Share links are created and turned off by the share-link Edge Function.
REVOKE INSERT, UPDATE, DELETE ON public.shareable_links FROM anon, authenticated;
