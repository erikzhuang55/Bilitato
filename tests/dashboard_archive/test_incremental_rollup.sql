\set ON_ERROR_STOP on
begin;
set local plpgsql.check_asserts = on;
set local timezone = 'Asia/Shanghai';
create role anon;
create role authenticated;
create role service_role;
create role bilitato_dashboard_archive;
create schema private;
grant usage on schema private to bilitato_dashboard_archive;
create schema cron;
create table cron.job (jobid bigint, jobname text, database text, username text, command text);
create table cron.job_run_details (
  jobid bigint, database text, username text, command text, status text, start_time timestamptz, end_time timestamptz
);
create table private.usage_dashboard_cache (cache_key text);
create table public.usage_events (
  created_at timestamptz, user_hash text, extension_version text, event_name text, feature_name text, status text
);
\ir ../../supabase/migrations/20261112090000_add_usage_activity_rollup.sql
\ir ../../supabase/migrations/20261225202111_incremental_usage_rollup.sql

insert into cron.job values (
  4, 'bilitato-usage-events-retention', current_database(), 'postgres', 'select private.prune_usage_events(25000, 4);'
);
insert into cron.job_run_details
  select jobid, database, username, command, 'succeeded', current_date - 1, now() from cron.job;
insert into public.usage_events(created_at, user_hash, event_name)
  values (current_date - 10, 'historical', 'task_started'),
         (current_date - 2, 'late', 'task_success'),
         (current_date - 1, 'recent', 'panel_opened'),
         (current_date, 'recent', 'panel_opened'),
         (current_date + 1, 'future', 'task_started'),
         (current_date, 'ignore', 'retry_clicked');
select public.record_usage_activity_daily('direct-user', '', 'extension_started');
insert into public.usage_events(created_at, user_hash, event_name) values (current_date, 'direct-user', 'extension_started');

do $$
begin
  assert private.rollup_usage_activity() = 4;
  assert (select event_count = 2 and direct_event_count = 1 and raw_event_count = 1
          from public.usage_activity_daily where user_hash = 'direct-user') is true;
  assert (select count(*) = 2 from public.usage_activity_daily where user_hash = 'recent');
  assert private.rollup_usage_activity() = 0;
  assert private.dashboard_rollup_ready(current_date - 1) is false;
  assert not has_function_privilege('anon', 'private.dashboard_rollup_ready(date)', 'execute');
  assert not has_function_privilege('authenticated', 'private.dashboard_rollup_ready(date)', 'execute');
  assert not has_function_privilege('bilitato_dashboard_archive', 'private.last_dashboard_rollup_day()', 'execute');
  assert not has_function_privilege('bilitato_dashboard_archive', 'private.rollup_usage_activity(date)', 'execute');
  assert has_function_privilege('service_role', 'private.rollup_usage_activity(date)', 'execute');
end;
$$;

insert into public.usage_events(created_at, user_hash, event_name)
  values ((current_date - 2)::timestamp + interval '1 hour', 'late', 'task_success');
do $$
begin
  assert private.rollup_usage_activity() = 1;
  assert (select raw_event_count = 2 from public.usage_activity_daily where user_hash = 'late') is true;
  assert private.rollup_usage_activity(current_date - 9) = 1;
end;
$$;

update cron.job_run_details set start_time = current_date - 5;
insert into public.usage_events(created_at, user_hash, event_name)
  values (current_date - 6, 'missed', 'task_partial'), (current_date - 7, 'older', 'task_blocked');
insert into cron.job_run_details
  select jobid, database, username, command, 'failed', current_date, now() from cron.job
  union all select jobid, database, username, 'select 1', 'succeeded', current_date, now() from cron.job
  union all select jobid, database, username, command, 'running', current_date, null from cron.job;
do $$
begin
  assert private.dashboard_rollup_ready(current_date - 1) is false;
  assert private.rollup_usage_activity() = 1;
  assert exists (select from public.usage_activity_daily where user_hash = 'missed');
  assert not exists (select from public.usage_activity_daily where user_hash = 'older');
  delete from cron.job_run_details;
  assert private.rollup_usage_activity() = 1;
  assert private.dashboard_rollup_ready(current_date - 1) is false;
end;
$$;

insert into cron.job_run_details
  select jobid, database, username, command, 'succeeded', current_date, now() from cron.job;
set local role bilitato_dashboard_archive;
do $$
begin
  assert private.dashboard_rollup_ready((now() at time zone 'Asia/Shanghai')::date - 1) is true;
  assert private.dashboard_rollup_ready((now() at time zone 'Asia/Shanghai')::date) is false;
  assert private.dashboard_rollup_ready(null) is false;
end;
$$;
rollback;
select 'incremental rollup checks passed';
