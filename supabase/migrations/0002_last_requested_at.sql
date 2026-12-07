-- Re-submitting an existing URL moves it to the top of the list.
-- created_at stays the creation time (the daily cap counts it); last_requested_at drives ordering.
alter table public.summaries
  add column if not exists last_requested_at timestamptz not null default now();

-- Existing rows: last requested = when they were created.
update public.summaries set last_requested_at = created_at;

-- Newest-requested-first listing on the home page.
create index if not exists summaries_last_requested_at_idx on public.summaries (last_requested_at desc);

-- Least privilege: the server may update ONLY this column. A leaked service key still cannot
-- change a url or summary, delete rows, or truncate the table.
grant update (last_requested_at) on public.summaries to service_role;
