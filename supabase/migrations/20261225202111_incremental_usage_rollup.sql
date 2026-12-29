-- The retention transaction rolls up first. Only its committed success is a watermark.
create or replace function private.last_dashboard_rollup_day()
returns date language sql stable security invoker
set search_path = pg_catalog, pg_temp
as $$
  select max(r.start_time at time zone 'Asia/Shanghai')::date
  from cron.job j join cron.job_run_details r using (jobid)
  where j.jobname = 'bilitato-usage-events-retention'
    and j.database = current_database() and j.username = 'postgres'
    and j.command = 'select private.prune_usage_events(25000, 4);'
    and r.command = j.command and r.username = j.username and r.database = j.database
    and r.status = 'succeeded' and r.end_time between r.start_time and now();
$$;
revoke all on function private.last_dashboard_rollup_day() from public, anon, authenticated, service_role, bilitato_dashboard_archive;

-- Expose one boolean to the archive reader without granting access to cron logs.
create or replace function private.dashboard_rollup_ready(p_day date)
returns boolean language sql stable security definer
set search_path = pg_catalog, pg_temp
as $$
  select coalesce(p_day = today - 1 and private.last_dashboard_rollup_day() = today, false)
  from (select (now() at time zone 'Asia/Shanghai')::date as today) clock;
$$;
revoke all on function private.dashboard_rollup_ready(date) from public, anon, authenticated, service_role;
grant execute on function private.dashboard_rollup_ready(date) to bilitato_dashboard_archive;

create or replace function private.rollup_usage_activity(
  p_before_date date default ((now() at time zone 'Asia/Shanghai')::date + 1)
)
returns bigint language plpgsql security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  today date := (now() at time zone 'Asia/Shanghai')::date;
  first_day date := '-infinity';
  last_run date;
  changed bigint;
begin
  -- Recheck two complete days for late arrivals. After outages, cover the gap
  -- with the same overlap. Missing history or an explicit historical cutoff
  -- falls back to reconciliation of all retained rows before the cutoff.
  if p_before_date = today + 1 then
    last_run := private.last_dashboard_rollup_day();
    if last_run is not null then
      first_day := least(today - 2, last_run - 1);
    end if;
  end if;

  insert into public.usage_activity_daily as a (
    stat_date, user_hash, extension_version, event_name, feature_name, status,
    direct_event_count, raw_event_count, first_seen_at, last_seen_at, updated_at
  )
  select
    (e.created_at at time zone 'Asia/Shanghai')::date,
    e.user_hash, coalesce(e.extension_version, ''), e.event_name,
    coalesce(e.feature_name, ''), coalesce(e.status, ''),
    0, count(*), min(e.created_at), max(e.created_at), now()
  from public.usage_events e
  where e.created_at >= (first_day::timestamp at time zone 'Asia/Shanghai')
    and e.created_at < (p_before_date::timestamp at time zone 'Asia/Shanghai')
    and e.event_name in (
      'extension_started', 'feature_viewed', 'panel_opened', 'task_started',
      'task_success', 'task_partial', 'task_failed', 'task_cancelled', 'task_blocked'
    )
  group by 1, 2, 3, 4, 5, 6
  on conflict (stat_date, user_hash, extension_version, event_name, feature_name, status)
  do update set
    raw_event_count = excluded.raw_event_count,
    first_seen_at = least(a.first_seen_at, excluded.first_seen_at),
    last_seen_at = greatest(a.last_seen_at, excluded.last_seen_at),
    updated_at = now()
  where a.raw_event_count <> excluded.raw_event_count
     or a.first_seen_at > excluded.first_seen_at
     or a.last_seen_at < excluded.last_seen_at;

  get diagnostics changed = row_count;
  return changed;
end;
$$;
