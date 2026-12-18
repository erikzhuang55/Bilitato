-- Provision the shadow pipeline without changing existing telemetry writes or cron.
create role bilitato_dashboard_archive nologin noinherit connection limit 1;
alter role bilitato_dashboard_archive set default_transaction_read_only = on;
alter role bilitato_dashboard_archive set statement_timeout = '5s';
alter role bilitato_dashboard_archive set idle_in_transaction_session_timeout = '15s';

grant usage on schema public, private to bilitato_dashboard_archive;
grant select (
  id, created_at, user_hash, session_id, extension_version, event_name, feature_name,
  status, error_code, provider, model, duration_ms, token_count, metadata
) on public.usage_events to bilitato_dashboard_archive;
grant select (
  stat_date, user_hash, extension_version, event_name, feature_name, status,
  direct_event_count, raw_event_count, event_count, first_seen_at, last_seen_at
) on public.usage_activity_daily to bilitato_dashboard_archive;
grant select (
  stat_date, feature_name, status, error_code, provider, model, extension_version,
  bvid, usage_count, total_tokens, total_duration_ms
) on public.usage_stats_daily to bilitato_dashboard_archive;
grant select (
  stat_date, feature_name, status, error_code, provider, model, extension_version,
  bvid, user_hash, first_seen_at
) on public.usage_daily_unique_users to bilitato_dashboard_archive;
grant select (cache_key, payload, generated_at) on private.usage_dashboard_cache
  to bilitato_dashboard_archive;

create policy dashboard_archive_read_events on public.usage_events
  for select to bilitato_dashboard_archive using (true);
create policy dashboard_archive_read_activity on public.usage_activity_daily
  for select to bilitato_dashboard_archive using (true);
create policy dashboard_archive_read_stats on public.usage_stats_daily
  for select to bilitato_dashboard_archive using (true);
create policy dashboard_archive_read_unique_users on public.usage_daily_unique_users
  for select to bilitato_dashboard_archive using (true);
create policy dashboard_archive_read_cache on private.usage_dashboard_cache
  for select to bilitato_dashboard_archive using (cache_key = '30|||');

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'bilitato-dashboard-archive', 'bilitato-dashboard-archive', false, 5242880,
  array['application/octet-stream', 'application/json']
);
