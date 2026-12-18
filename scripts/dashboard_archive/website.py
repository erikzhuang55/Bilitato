"""Aggregate dashboard site views with exact per-version user and task counts."""


def website_views(db, records) -> dict:
    all_versions = records(db, """
      SELECT DISTINCT extension_version AS version FROM (
        SELECT extension_version FROM usage_activity_daily, period WHERE stat_date BETWEEN start_day AND end_day
        UNION SELECT extension_version FROM recent
        UNION SELECT extension_version FROM usage_daily_unique_users, period WHERE stat_date BETWEEN start_day AND end_day
      ) WHERE coalesce(extension_version,'')<>'' ORDER BY version
    """)
    versions = [row["version"] for row in all_versions]
    views, version_health, models = [], [], []
    for version in ["", *versions]:
        db.execute("""
          CREATE OR REPLACE TEMP TABLE site_activity AS
          SELECT a.* FROM usage_activity_daily a, period
          WHERE a.stat_date BETWEEN least(start_day,end_day-29) AND end_day
            AND (?='' OR extension_version=?)
        """, [version, version])
        db.execute("""
          CREATE OR REPLACE TEMP TABLE site_events AS SELECT * FROM recent WHERE (?='' OR extension_version=?)
        """, [version, version])
        db.execute("""
          CREATE OR REPLACE TEMP TABLE site_active AS
          SELECT stat_date AS day,user_key FROM site_activity
          UNION SELECT day,user_key FROM events,period
            WHERE day BETWEEN least(start_day,end_day-29) AND end_day AND (?='' OR extension_version=?)
          UNION SELECT stat_date,user_key FROM usage_daily_unique_users,period
            WHERE stat_date BETWEEN least(start_day,end_day-29) AND end_day AND (?='' OR extension_version=?)
        """, [version, version, version, version])
        db.execute("""
          CREATE OR REPLACE TEMP TABLE site_terminal AS
          SELECT *, coalesce(task_id,id) AS task_key, CASE
            WHEN event_name='task_success' THEN 'success'
            WHEN event_name='task_partial' THEN 'partial_success'
            WHEN event_name='task_cancelled' OR status='cancelled' OR upper(error_code) IN ('ABORTED','USER_CANCELLED') THEN 'cancelled'
            WHEN event_name='task_blocked' OR upper(error_code) IN ('MISSING_API_KEY','CONFIG_REQUIRED','VALIDATION_ERROR','HTTP_401',
              'CUSTOM_PROVIDER_AUTH_REQUIRED','CUSTOM_PROVIDER_BASE_URL_REQUIRED') THEN 'user_config_failed'
            WHEN regexp_matches(upper(coalesce(error_code,'')), '^(HTTP_|AI_|ASR_|PROVIDER_|NETWORK_|MODEL_|SUMMARY_EMPTY|SEGMENTS_(EMPTY|PARSE|NORMALIZE)|JSON_)|TIMEOUT')
              THEN 'provider_service_failed'
            WHEN failure_class IN ('plugin_logic_failed','provider_service_failed','user_config_failed','cancelled','partial_success') THEN failure_class
            ELSE 'plugin_logic_failed' END AS result
          FROM site_events WHERE event_name IN ('task_success','task_partial','task_failed','task_cancelled','task_blocked')
          QUALIFY row_number() OVER (PARTITION BY user_key,feature_name,coalesce(task_id,id) ORDER BY created_at DESC,id DESC)=1;
          CREATE OR REPLACE TEMP TABLE site_starts AS
          SELECT DISTINCT user_key,feature_name,task_id AS task_key FROM site_events
          WHERE event_name='task_started' AND task_id IS NOT NULL;
          CREATE OR REPLACE TEMP TABLE site_recovery AS
          SELECT user_key,feature_name,task_id AS task_key,coalesce(nullif(strategy,''),'unknown') AS strategy,
            status,duration_ms,token_count FROM site_events WHERE event_name='task_recovery_finished' AND task_id IS NOT NULL;
          CREATE OR REPLACE TEMP TABLE site_attempted AS
          SELECT DISTINCT user_key,feature_name,task_id AS task_key FROM site_events
          WHERE event_name IN ('task_attempt_failed','task_recovery_started','task_recovery_finished') AND task_id IS NOT NULL;
        """)
        overview = records(db, """
          SELECT count(DISTINCT user_key) FILTER (WHERE day=end_day) AS dau,
            count(DISTINCT user_key) FILTER (WHERE day BETWEEN end_day-6 AND end_day) AS wau,
            count(DISTINCT user_key) FILTER (WHERE day BETWEEN end_day-29 AND end_day) AS mau,
            (SELECT count(*) FROM users) AS observable_users
          FROM site_active,period
        """)[0]
        overview["wau_mau_percent"] = round(100 * overview["wau"] / overview["mau"], 1) if overview["mau"] else 0
        adoption = records(db, """
          WITH catalog(feature_key,feature,sort_order) AS (VALUES ('summary','Summary',1),('cc','CC',2),
            ('chat','Chat',3),('real','Real-time',4),('settings','Settings',5))
          SELECT c.feature,c.feature_key,count(DISTINCT a.user_key) AS users, coalesce(sum(a.event_count),0) AS uses
          FROM catalog c CROSS JOIN period LEFT JOIN site_activity a ON lower(a.feature_name)=c.feature_key
            AND a.event_name='panel_opened' AND a.stat_date BETWEEN start_day AND end_day
          GROUP BY c.feature,c.feature_key,c.sort_order ORDER BY c.sort_order
        """)
        # A 90-day feature reach percentage uses the users active in that same report window.
        active_in_window = records(db, """SELECT count(DISTINCT user_key) AS users FROM site_active,period
          WHERE day BETWEEN start_day AND end_day""")[0]["users"]
        for row in adoption:
            row["mau_share_percent"] = round(100 * row["users"] / active_in_window, 1) if active_in_window else 0
        funnel = records(db, """
          WITH firsts AS (
            SELECT user_key,
              min(first_seen_at) FILTER(WHERE event_name='extension_started') AS extension_at,
              min(first_seen_at) FILTER(WHERE event_name='panel_opened' AND lower(feature_name)='summary') AS panel_at,
              min(first_seen_at) FILTER(WHERE event_name='task_started' AND feature_name='summary_segments_merged') AS started_at,
              min(first_seen_at) FILTER(WHERE event_name='task_success' AND feature_name='summary_segments_merged') AS success_at
            FROM site_activity,period WHERE stat_date BETWEEN start_day AND end_day GROUP BY user_key
          ), steps AS (
            SELECT 1 AS n,'extension_started' AS step,'Extension started' AS label,count(*) FILTER(WHERE extension_at IS NOT NULL) AS users FROM firsts
            UNION ALL SELECT 2,'panel_opened_summary','Summary opened',count(*) FILTER(WHERE panel_at>=extension_at) FROM firsts
            UNION ALL SELECT 3,'task_started_summary','Summary task started',count(*) FILTER(WHERE panel_at>=extension_at AND started_at>=panel_at) FROM firsts
            UNION ALL SELECT 4,'task_success_summary','Summary task succeeded',count(*) FILTER(WHERE panel_at>=extension_at AND started_at>=panel_at AND success_at>=started_at) FROM firsts
          ) SELECT step,label,users,coalesce(lag(users) OVER(ORDER BY n)-users,0) AS dropoff,
            coalesce(round(100.0*users/nullif(lag(users) OVER(ORDER BY n),0),1),0) AS conversion_percent FROM steps ORDER BY n
        """)
        health = records(db, """
          WITH counts AS (SELECT feature_name,count(*) AS total,
            count(*) FILTER(WHERE result='success') AS success,
            count(*) FILTER(WHERE result='partial_success') AS partial_success,
            count(*) FILTER(WHERE result='plugin_logic_failed') AS plugin_logic_failed,
            count(*) FILTER(WHERE result='provider_service_failed') AS provider_service_failed,
            count(*) FILTER(WHERE result='user_config_failed') AS user_config_failed,
            count(*) FILTER(WHERE result='cancelled') AS cancelled FROM site_terminal GROUP BY feature_name),
          starts AS (SELECT feature_name,count(*) AS started FROM site_starts GROUP BY feature_name)
          SELECT coalesce(c.feature_name,s.feature_name) AS feature,coalesce(s.started,c.total,0) AS started,
            coalesce(c.success,0) AS success,coalesce(c.partial_success,0) AS partial_success,
            coalesce(c.plugin_logic_failed,0) AS plugin_logic_failed,coalesce(c.provider_service_failed,0) AS provider_service_failed,
            coalesce(c.user_config_failed,0) AS user_config_failed,coalesce(c.cancelled,0) AS cancelled,
            round(100.0*(c.plugin_logic_failed+c.provider_service_failed+c.user_config_failed)/nullif(c.total,0),1) AS task_failure_rate_percent
          FROM counts c FULL JOIN starts s USING(feature_name) ORDER BY started DESC, feature
        """)
        errors = records(db, """
          SELECT feature_name,coalesce(nullif(error_code,''),'UNKNOWN') AS error_code,count(*) AS events,count(DISTINCT user_key) AS users
          FROM site_terminal WHERE result IN ('plugin_logic_failed','provider_service_failed','user_config_failed')
          GROUP BY ALL ORDER BY events DESC,error_code LIMIT 10
        """)
        retry_overview = records(db, """
          SELECT count(*) AS initial_failed_tasks,(SELECT count(*) FROM site_recovery) AS recovery_attempts,
            count(*) FILTER(WHERE t.result IN ('success','partial_success')) AS recovery_successes,
            count(*) FILTER(WHERE t.result IN ('success','partial_success')) AS recovered_tasks,
            count(*) FILTER(WHERE t.result IN ('plugin_logic_failed','provider_service_failed','user_config_failed')) AS unrecovered_tasks,
            round(100.0*count(*) FILTER(WHERE t.result IN ('success','partial_success'))/nullif(count(*),0),1) AS recovery_rate_percent
          FROM site_attempted a LEFT JOIN site_terminal t USING(user_key,feature_name,task_key)
        """)[0]
        retry_strategies = records(db, """
          WITH grouped AS (SELECT strategy,count(*) AS attempts,count(*) FILTER(WHERE status='success') AS successes,
            avg(duration_ms) FILTER(WHERE duration_ms>=0) AS avg_duration_ms,
            quantile_cont(duration_ms,0.5) FILTER(WHERE duration_ms>=0) AS p50_duration_ms,
            quantile_cont(duration_ms,0.95) FILTER(WHERE duration_ms>=0) AS p95_duration_ms,
            avg(token_count) FILTER(WHERE token_count>=0) AS avg_token_count FROM site_recovery GROUP BY strategy)
          SELECT *,round(100.0*attempts/nullif(sum(attempts) OVER(),0),1) AS share_percent,
            round(100.0*successes/nullif(attempts,0),1) AS success_rate_percent FROM grouped ORDER BY attempts DESC,strategy
        """)
        trend = records(db, """
          WITH daily AS (SELECT stat_date,count(DISTINCT user_key) AS dau,
            coalesce(sum(event_count) FILTER(WHERE event_name='task_started'),0) AS task_volume,
            round(100.0*coalesce(sum(event_count) FILTER(WHERE event_name='task_success'),0)/nullif(sum(event_count)
              FILTER(WHERE event_name IN ('task_success','task_partial','task_failed','task_cancelled','task_blocked')),0),1) AS task_success_rate_percent
            FROM site_activity GROUP BY stat_date)
          SELECT calendar.day::date AS date,coalesce(dau,0) AS dau,coalesce(task_volume,0) AS task_volume,task_success_rate_percent
          FROM period,LATERAL generate_series(start_day,end_day,INTERVAL 1 DAY) calendar(day)
          LEFT JOIN daily ON daily.stat_date=calendar.day ORDER BY date
        """)
        model_rows = records(db, """
          WITH requests AS (SELECT user_key,feature_name,task_id AS task_key,provider,model,duration_ms,token_count,
            CASE WHEN event_name='task_recovery_finished' AND status='success' THEN 'success' ELSE 'failed' END AS result
            FROM site_events WHERE event_name IN ('task_attempt_failed','task_recovery_finished') AND task_id IS NOT NULL
              AND coalesce(provider,'')<>'' AND coalesce(model,'')<>''),
          all_requests AS (SELECT * FROM requests UNION ALL
            SELECT t.user_key,t.feature_name,t.task_key,t.provider,t.model,t.duration_ms,t.token_count,t.result FROM site_terminal t
              WHERE coalesce(t.provider,'')<>'' AND coalesce(t.model,'')<>'' AND NOT EXISTS
                (SELECT 1 FROM requests r WHERE r.user_key=t.user_key AND r.feature_name=t.feature_name AND r.task_key=t.task_key))
          SELECT feature_name,provider,model,count(*) AS terminal_tasks,count(*) FILTER(WHERE result='success') AS successful_tasks,
            count(*) FILTER(WHERE result NOT IN ('success','partial_success')) AS failed_tasks,
            round(100.0*count(*) FILTER(WHERE result='success')/count(*),1) AS success_rate_percent,
            avg(duration_ms) FILTER(WHERE result='success' AND duration_ms>=0) AS avg_duration_ms,
            quantile_cont(duration_ms,0.5) FILTER(WHERE result='success' AND duration_ms>=0) AS p50_duration_ms,
            quantile_cont(duration_ms,0.95) FILTER(WHERE result='success' AND duration_ms>=0) AS p95_duration_ms,
            avg(token_count) FILTER(WHERE result='success' AND token_count>=0) AS avg_token_count
          FROM all_requests GROUP BY ALL ORDER BY terminal_tasks DESC,feature_name,provider,model
        """)
        models.extend({"version": version, **row} for row in model_rows)
        if version:
            version_row = records(db, """
              SELECT count(*) AS total,
                coalesce(round(100.0*count(*) FILTER(WHERE result='success')/nullif(count(*),0),1),0) AS success_rate_percent,
                coalesce(round(100.0*count(*) FILTER(WHERE result IN ('plugin_logic_failed','provider_service_failed','user_config_failed'))/nullif(count(*),0),1),0) AS task_failure_rate_percent,
                coalesce(round(100.0*count(*) FILTER(WHERE result='plugin_logic_failed')/nullif(count(*),0),1),0) AS plugin_logic_failed_percent,
                coalesce(round(100.0*count(*) FILTER(WHERE result='provider_service_failed')/nullif(count(*),0),1),0) AS provider_service_failed_percent,
                coalesce(round(100.0*count(*) FILTER(WHERE result='user_config_failed')/nullif(count(*),0),1),0) AS user_config_failed_percent,
                coalesce(round(100.0*count(*) FILTER(WHERE result='cancelled')/nullif(count(*),0),1),0) AS cancelled_percent,
                coalesce(round(100.0*count(*) FILTER(WHERE result='partial_success')/nullif(count(*),0),1),0) AS partial_success_percent
              FROM site_terminal
            """)[0]
            version_health.append({"version": version, "users": active_in_window, **version_row})
        views.append({"version": version, "overview": overview, "adoption": adoption, "funnel": funnel,
                      "task_health": health, "errors": errors, "retry_overview": retry_overview,
                      "retry_strategies": retry_strategies, "trend": trend})
    pairs = sorted({(row["provider"], row["model"]) for row in models})
    return {"views": views, "versions": sorted(version_health, key=lambda row: -row["users"]),
            "model_performance": models, "filter_options": {"versions": versions,
            "tasks": sorted({row["feature_name"] for row in models}),
            "models": [{"provider": provider, "model": model} for provider, model in pairs]}}
