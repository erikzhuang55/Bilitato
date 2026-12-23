create table public.bilitato_daily_report (
  singleton boolean primary key default true check (singleton),
  report jsonb not null check (jsonb_typeof(report) = 'object'
    and report ?& array['through_date','generated_at','daily','windows','missing_days']
    and pg_column_size(report) < 262144)
);
alter table public.bilitato_daily_report enable row level security;
revoke all on public.bilitato_daily_report from public, anon, authenticated, service_role;
grant select, insert, update on public.bilitato_daily_report to service_role;
