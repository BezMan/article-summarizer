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
