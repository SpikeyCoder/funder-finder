-- The search cache is used with the service role, which needs no policy.
DROP POLICY IF EXISTS "Users can view own search cache" ON public.search_cache;
DROP POLICY IF EXISTS "Authenticated users can insert search cache" ON public.search_cache;
DROP POLICY IF EXISTS "Authenticated users can delete search cache" ON public.search_cache;
-- From 20260430100000, where that ran in full
DROP POLICY IF EXISTS "search_cache_authenticated_select" ON public.search_cache;
DROP POLICY IF EXISTS "search_cache_service_write" ON public.search_cache;

ALTER TABLE public.search_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.search_cache FROM PUBLIC, anon, authenticated;
