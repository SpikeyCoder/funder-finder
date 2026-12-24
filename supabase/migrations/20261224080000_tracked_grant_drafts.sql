-- The AI draft kept with a tracked grant: one each, private to the person who tracks the grant.
-- The ai-draft function writes it; its owner reads it, edits its text, and saves one the function couldn't.
create table if not exists public.tracked_grant_drafts (
  tracked_grant_id uuid primary key references public.tracked_grants(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  content text not null default '' check (length(content) <= 200000),
  -- Figures the model recalled, since the web search found too little
  unverified_statistics boolean not null default false,
  -- Set while the function writes a new draft; content is still the one before it
  writing_since timestamptz,
  -- When the draft was written; an edit leaves it
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists tracked_grant_drafts_user_idx on public.tracked_grant_drafts (user_id);

-- Read as a column of the table. Past three minutes the function stopped without saying so.
create or replace function public.being_written(d public.tracked_grant_drafts)
returns boolean
language sql
stable
set search_path = ''
as $function$ select coalesce(d.writing_since > now() - interval '3 minutes', false) $function$;
revoke execute on function public.being_written(public.tracked_grant_drafts) from public, anon;
grant execute on function public.being_written(public.tracked_grant_drafts) to authenticated;

alter table public.tracked_grant_drafts enable row level security;
revoke all on public.tracked_grant_drafts from anon, authenticated;
grant select,
  insert (tracked_grant_id, user_id, content, unverified_statistics),
  update (content, unverified_statistics)
  on public.tracked_grant_drafts to authenticated;

drop policy if exists tracked_grant_drafts_select on public.tracked_grant_drafts;
create policy tracked_grant_drafts_select on public.tracked_grant_drafts
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists tracked_grant_drafts_insert on public.tracked_grant_drafts;
create policy tracked_grant_drafts_insert on public.tracked_grant_drafts
  for insert to authenticated with check (
    (select auth.uid()) = user_id
    and exists (
      select 1 from public.tracked_grants g
      where g.id = tracked_grant_id and g.user_id = (select auth.uid())
    )
  );
drop policy if exists tracked_grant_drafts_update on public.tracked_grant_drafts;
create policy tracked_grant_drafts_update on public.tracked_grant_drafts
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop trigger if exists tracked_grant_drafts_updated_at on public.tracked_grant_drafts;
create trigger tracked_grant_drafts_updated_at
  before update on public.tracked_grant_drafts
  for each row execute function public.set_updated_at();

-- Kept as long as the AI Grant Writer's drafts: 12 months after the last edit
create or replace function public.purge_expired_grant_drafts()
returns integer
language plpgsql
security definer
set search_path = 'public'
as $function$
declare
  v_deleted integer;
begin
  with d as (
    delete from public.grant_drafts
    where updated_at < now() - interval '12 months'
    returning 1
  ), t as (
    delete from public.tracked_grant_drafts
    where updated_at < now() - interval '12 months'
    returning 1
  )
  select (select count(*) from d) + (select count(*) from t) into v_deleted;
  raise log 'purge_expired_grant_drafts: deleted % rows', v_deleted;
  return v_deleted;
end;
$function$;
revoke execute on function public.purge_expired_grant_drafts() from public, anon, authenticated;
