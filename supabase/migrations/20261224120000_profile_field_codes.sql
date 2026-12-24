-- Settings and Signup used to offer twelve fields of work under the letters A to
-- L, which are not the letters the IRS gives them: "Human Services" was saved
-- as G, the letter for diseases. They now offer the real list, so move each
-- saved choice to its own letter. Apply once, right after the site is live.
UPDATE public.user_profiles
SET ntee_codes = ARRAY(
  SELECT translate(code, 'ABCDEFGHIJKL', 'ABCEFGPQWXYZ')
  FROM unnest(ntee_codes) WITH ORDINALITY AS saved(code, position)
  ORDER BY position
)
WHERE cardinality(ntee_codes) > 0
  AND ntee_codes <@ ARRAY['A','B','C','D','E','F','G','H','I','J','K','L'];
