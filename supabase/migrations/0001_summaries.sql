-- Summaries table. Only the service role (server) reads/writes it.
create table if not exists public.summaries (
  id uuid primary key default gen_random_uuid(),
  url text not null unique,
  summary text not null,
  created_at timestamptz not null default now()
);

-- Speeds up the rolling 24h daily-cap count and the newest-first listing.
create index if not exists summaries_created_at_idx on public.summaries (created_at desc);

alter table public.summaries enable row level security;
-- Intentionally NO policies: anon/authenticated roles get nothing; service role bypasses RLS.

-- Least privilege. Supabase's defaults vary by project age: older projects grant everything
-- to the API roles, newer ones grant nothing. Reset explicitly, then grant exactly what the
-- server uses: select + insert. No update/delete/truncate/trigger/references, so a leaked
-- service key can read and add rows but not modify or wipe them.
revoke all on public.summaries from anon, authenticated, service_role;
grant select, insert on public.summaries to service_role;
