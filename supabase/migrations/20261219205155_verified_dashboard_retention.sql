create or replace function private.prune_verified_usage_day(p_day date, p_dry_run boolean default true, p_limit integer default 25000)
returns text language plpgsql security invoker
set search_path = pg_catalog, pg_temp
set timezone = 'UTC'
set datestyle = 'ISO, MDY'
as $$
declare
  today date := (now() at time zone 'Asia/Shanghai')::date;
  full_day boolean := p_day < today - 30;
  lo timestamptz := p_day::timestamp at time zone 'Asia/Shanghai';
  hi timestamptz := (p_day+1)::timestamp at time zone 'Asia/Shanghai';
  bucket constant text := 'bilitato-dashboard-archive';
  receipt text[];
  certified_at timestamptz;
  files text[];
  event_ids tid[];
  activity_ids tid[];
  events_hash text;
  daily_hash text;
  affected integer;
begin
  if p_day is null or p_day >= today - 7 and p_dry_run is not true then
    return 'not_due';
  end if;
  if not exists (select from storage.buckets where id=bucket and public is false) then
    return 'unsafe_bucket';
  end if;

  begin
    select string_to_array(name, '/'), created_at into strict receipt, certified_at
    from storage.objects
    where bucket_id=bucket and name like 'v3/verified/' || p_day || '/%'
      and archived_at is null and is_delete_marker is not true
    for share;
  exception when no_data_found or too_many_rows then
    return 'missing_or_ambiguous_receipt';
  end;
  if array_length(receipt,1) <> 9 or certified_at is null
      or exists (select from unnest(receipt[4:9]) with ordinality as a(val,i)
                 where not (i=3 and val='inline') and val !~ '^[0-9a-f]{64}$') then
    return 'bad_receipt';
  end if;
  files := array[
    'v1/parquet/usage_events/'||p_day||'/'||receipt[4]||'.parquet',
    'v1/parquet/usage_activity_daily/'||p_day||'/'||receipt[5]||'.parquet'
  ];
  if receipt[6] <> 'inline' then
    files := array_append(files,'v2/details/usage_events/'||p_day||'/'||receipt[6]||'.parquet');
  end if;
  perform 1 from storage.objects where bucket_id=bucket and name=any(files)
    and archived_at is null and is_delete_marker is not true
    and created_at<=certified_at and updated_at<=certified_at and (metadata->>'size')::bigint>0
    order by name for share;
  get diagnostics affected = row_count;
  if affected <> cardinality(files) then return 'missing_or_replaced_file'; end if;

  select array_agg(row_id) filter (where full_day or startup),
         encode(sha256(convert_to(coalesce(string_agg(h,'' order by h collate "C"),''),'UTF8')),'hex')
    into event_ids, events_hash
    from (
      select ctid as row_id, event_name in ('extension_started','feature_viewed') as startup,
        encode(sha256(convert_to(array_to_json(array[
          id::text, to_char(created_at,'YYYY-MM-DD"T"HH24:MI:SS.US'),
          encode(sha256(convert_to(user_hash,'UTF8')),'hex'), session_id, extension_version,
          event_name, feature_name, status, error_code, provider, model,
          duration_ms::text, token_count::text, nullif(metadata->>'task_id',''),
          nullif(metadata->>'strategy',''), nullif(metadata->>'outcome_category',''), bvid,
          (metadata->'recovery_attempts')::text, (metadata->'recovery_strategies')::text,
          (metadata->'recovered')::text, (metadata->'model_fallback_used')::text,
          (metadata->'model_fallback_models')::text, (metadata->'attempt_no')::text,
          (metadata->'summary_ok')::text, (metadata->'segments_ok')::text,
          (metadata->'trigger_error_code')::text, (metadata->'fallback_attempts')::text,
          (metadata->'from_model')::text, (metadata->'to_model')::text,
          (metadata->'fallback_models_tried')::text, (metadata->'event_schema_version')::text,
          (metadata->'active_page')::text, (metadata->'pref_mode')::text,
          (metadata->'component')::text, (metadata->'asr_provider')::text,
          (metadata->'prompt_mode')::text, (metadata->'stream')::text, (metadata->'install_source')::text
        ])::text,'UTF8')),'hex') as h
      from public.usage_events where created_at>=lo and created_at<hi limit 20001 for update
    ) locked;
  if events_hash <> receipt[7] and not (full_day and events_hash=receipt[8]) then
    return 'events_changed';
  end if;

  select array_agg(row_id),
         encode(sha256(convert_to(coalesce(string_agg(h,'' order by h collate "C"),''),'UTF8')),'hex')
    into activity_ids, daily_hash
    from (
      select ctid as row_id, encode(sha256(convert_to(array_to_json(array[
        stat_date::text, encode(sha256(convert_to(user_hash,'UTF8')),'hex'),
        extension_version, event_name, feature_name, status, direct_event_count::text,
        raw_event_count::text, event_count::text, to_char(first_seen_at,'YYYY-MM-DD"T"HH24:MI:SS.US'),
        to_char(last_seen_at,'YYYY-MM-DD"T"HH24:MI:SS.US')
      ])::text,'UTF8')),'hex') as h
      from public.usage_activity_daily where stat_date=p_day limit 20001 for update
    ) locked;
  if daily_hash <> receipt[9] then return 'activity_changed'; end if;
  if greatest(cardinality(event_ids),cardinality(activity_ids)) > least(coalesce(p_limit,25000),20000) then
    return 'batch_limit';
  end if;
  if p_dry_run is not false then return 'verified'; end if;

  delete from public.usage_events where ctid=any(event_ids) and created_at>=lo and created_at<hi
    and (full_day or event_name in ('extension_started','feature_viewed'));
  get diagnostics affected = row_count;
  if affected<>coalesce(cardinality(event_ids),0) then raise exception 'event rows changed'; end if;
  if full_day then
    delete from public.usage_activity_daily where ctid=any(activity_ids) and stat_date=p_day;
    get diagnostics affected = row_count;
    if affected<>coalesce(cardinality(activity_ids),0) then raise exception 'daily rows changed'; end if;
  end if;
  return 'cleaned';
end;
$$;
revoke all on function private.prune_verified_usage_day(date,boolean,integer) from public, anon, authenticated, service_role;

create or replace function private.prune_usage_events(p_batch_size integer default 25000, p_max_batches integer default 4)
returns jsonb language plpgsql security definer
set search_path = pg_catalog, pg_temp
set lock_timeout = '1s'
set datestyle = 'ISO, MDY'
as $$
declare
  today date := (now() at time zone 'Asia/Shanghai')::date;
  d date;
  result text;
  outcomes jsonb := '{}'::jsonb;
  rolled bigint;
  batches integer := 0;
begin
  rolled := private.rollup_usage_activity(today+1);
  for d in
    select distinct split_part(name,'/',3)::date as day from storage.objects
      where bucket_id='bilitato-dashboard-archive' and name like 'v3/verified/%'
        and split_part(name,'/',3) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        and split_part(name,'/',3) < (today-7)::text
      order by day desc
  loop
    exit when batches >= least(greatest(coalesce(p_max_batches,4),1),4);
    if not exists (select from public.usage_events
          where created_at >= (d::timestamp at time zone 'Asia/Shanghai')
            and created_at < ((d+1)::timestamp at time zone 'Asia/Shanghai')
            and (d < today-30 or event_name in ('extension_started','feature_viewed')))
       and not (d<today-30 and exists (select from public.usage_activity_daily where stat_date=d)) then
      continue;
    end if;
    result := private.prune_verified_usage_day(d,false,p_batch_size);
    outcomes := outcomes || jsonb_build_object(d::text,result);
    if result='cleaned' then batches := batches+1; end if;
  end loop;
  return jsonb_build_object('rolled_up_rows',rolled,'activity_cutoff',today-7,'detail_cutoff',today-30,'days',outcomes);
end;
$$;
