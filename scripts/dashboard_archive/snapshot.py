"""Aggregate-only dashboard contract and read-only reconciliation against the legacy cache."""

from datetime import date, datetime, timedelta, timezone
import json

from source import SHANGHAI
from website import website_views


def records(db, sql: str) -> list[dict]:
    query = db.execute(sql)
    fields = [column[0] for column in query.description]
    return [dict(zip(fields, row, strict=True)) for row in query.fetchall()]


def prepare_metrics(db) -> None:
    db.execute("""
      CREATE OR REPLACE TEMP VIEW events AS SELECT *, coalesce(task_id,id) AS task_key, timezone('Asia/Shanghai', created_at)::date AS day
      FROM usage_events WHERE user_key IS NOT NULL;
      CREATE OR REPLACE TEMP VIEW activity_by_version AS
        SELECT stat_date AS day,user_key,extension_version FROM usage_activity_daily
        UNION ALL SELECT day,user_key,extension_version FROM events
        UNION ALL SELECT stat_date,user_key,extension_version FROM usage_daily_unique_users;
      CREATE OR REPLACE TEMP VIEW active_days AS
        SELECT DISTINCT day,user_key FROM activity_by_version WHERE user_key IS NOT NULL;
      CREATE OR REPLACE TEMP MACRO final_tasks(input_table) AS TABLE
        SELECT * FROM query_table(input_table) WHERE event_name IN
          ('task_success','task_partial','task_failed','task_cancelled','task_blocked')
        QUALIFY row_number() OVER (PARTITION BY user_key,feature_name,task_key ORDER BY created_at DESC,id DESC)=1;
      CREATE OR REPLACE TEMP MACRO first_starts(input_table) AS TABLE
        SELECT user_key,feature_name,task_key,min(day) AS day FROM query_table(input_table)
        WHERE event_name='task_started' GROUP BY user_key,feature_name,task_key;
    """)


def snapshot(db, end: date, window_days: int = 30) -> dict:
    prepare_metrics(db)
    db.execute("""
      CREATE OR REPLACE TEMP TABLE period AS
      SELECT ?::date AS end_day, ?::date - ?::integer AS start_day
    """, [end, end, window_days - 1])
    db.execute("""
      CREATE OR REPLACE TEMP VIEW recent AS
        SELECT events.* FROM events, period WHERE day BETWEEN start_day AND end_day;
      CREATE OR REPLACE TEMP VIEW legacy_days AS SELECT stat_date AS day, count(DISTINCT user_key) AS dau,
        sum(event_count) FILTER (WHERE event_name='task_started') AS task_volume,
        round(100.0 * coalesce(sum(event_count) FILTER (WHERE event_name='task_success'), 0) /
          nullif(sum(event_count) FILTER (WHERE event_name IN
            ('task_success','task_partial','task_failed','task_cancelled','task_blocked')),0),1)
          AS task_success_rate_percent
        FROM usage_activity_daily GROUP BY stat_date;
      CREATE OR REPLACE TEMP VIEW terminal AS SELECT *, CASE
           WHEN event_name = 'task_success' THEN 'success'
           WHEN event_name = 'task_partial' THEN 'partial_success'
           WHEN event_name = 'task_blocked' THEN 'blocked'
           WHEN event_name = 'task_cancelled' OR upper(error_code) IN ('ABORTED','USER_CANCELLED')
             THEN 'cancelled'
           ELSE coalesce(failure_class, 'failed') END AS outcome
        FROM final_tasks('recent');
    """)
    result = {
        "schema_version": 1, "window_days": window_days, "through_date": str(end), "timezone": "Asia/Shanghai",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "overview": records(db, """
          SELECT count(DISTINCT user_key) FILTER (WHERE day=end_day) AS dau,
            count(DISTINCT user_key) FILTER (WHERE day BETWEEN end_day-6 AND end_day) AS wau,
            count(DISTINCT user_key) FILTER (WHERE day BETWEEN end_day-29 AND end_day) AS mau,
            (SELECT count(*) FROM users) AS observable_users,
            (SELECT count(DISTINCT user_key) FROM terminal, period
              WHERE outcome='success' AND day>=end_day-6)
              AS weekly_successful_task_users
          FROM active_days, period
        """)[0],
        "growth_retention": records(db, """
          WITH cohorts AS (
            SELECT 'first_observed' AS basis, user_key, first_day AS cohort_day FROM users, period
              WHERE first_day BETWEEN least(start_day,end_day-30) AND end_day
            UNION ALL
            SELECT 'install_event', user_key, install_day FROM users, period
              WHERE install_day BETWEEN least(start_day,end_day-30) AND end_day
          )
          SELECT basis, cohort_day, count(DISTINCT c.user_key) AS users,
            CASE WHEN cohort_day+1 <= end_day THEN count(DISTINCT c.user_key) FILTER (WHERE a.day=cohort_day+1) END AS d1,
            CASE WHEN cohort_day+7 <= end_day THEN count(DISTINCT c.user_key) FILTER (WHERE a.day=cohort_day+7) END AS d7,
            CASE WHEN cohort_day+30 <= end_day THEN count(DISTINCT c.user_key) FILTER (WHERE a.day=cohort_day+30) END AS d30
          FROM cohorts c LEFT JOIN active_days a ON c.user_key=a.user_key
            AND a.day IN (cohort_day+1,cohort_day+7,cohort_day+30)
          CROSS JOIN period GROUP BY basis,cohort_day,end_day ORDER BY basis,cohort_day
        """),
        "growth_daily": records(db, """
          SELECT day, count(*) AS active_users, count(*) FILTER (WHERE first_day=day) AS first_observed_users,
            count(*) FILTER (WHERE first_day<day) AS returning_users
          FROM active_days LEFT JOIN users USING (user_key), period
          WHERE day BETWEEN start_day AND end_day GROUP BY day ORDER BY day
        """),
        "features": records(db, """
          WITH grouped_events AS (
            SELECT day, user_key, extension_version, event_name, feature_name, status, count(*) AS raw_count
            FROM recent GROUP BY ALL
          ), reconciled AS (
            SELECT coalesce(a.feature_name,e.feature_name) AS feature_name,
              coalesce(a.event_name,e.event_name) AS event_name,coalesce(a.user_key,e.user_key) AS user_key,
              coalesce(a.direct_event_count,0) + greatest(coalesce(a.raw_event_count,0),coalesce(e.raw_count,0)) AS n
            FROM (SELECT * FROM usage_activity_daily, period WHERE stat_date BETWEEN start_day AND end_day) a
            FULL JOIN grouped_events e ON stat_date=day AND e.user_key=a.user_key
              AND e.extension_version=a.extension_version AND e.event_name=a.event_name
              AND e.feature_name=a.feature_name AND e.status=a.status
          )
          SELECT feature_name,event_name,count(*) AS users,sum(n) AS events,
            count(*) FILTER (WHERE n>1) AS repeat_users
          FROM (SELECT feature_name,event_name,user_key,sum(n) AS n FROM reconciled
            WHERE feature_name<>'' AND event_name IN ('feature_viewed','panel_opened','task_started','task_success')
              AND n>0 GROUP BY ALL)
          GROUP BY ALL ORDER BY feature_name,event_name
        """),
        "task_quality": records(db, """
          SELECT feature_name,provider,model,extension_version,count(*) AS observed_terminal_tasks,
            count(*) FILTER (WHERE outcome='success') AS successes,
            round(count(*) FILTER (WHERE outcome='success')::double / count(*),4) AS success_rate,
            quantile_cont(duration_ms,0.5) FILTER (WHERE outcome='success' AND duration_ms>=0) AS success_p50_ms,
            quantile_cont(duration_ms,0.95) FILTER (WHERE outcome='success' AND duration_ms>=0) AS success_p95_ms
          FROM terminal GROUP BY ALL ORDER BY ALL
        """),
        "task_lifecycle": records(db, """
          WITH starts AS (SELECT * FROM first_starts('recent'))
          SELECT feature_name, count(*) AS started_tasks, count(t.task_key) AS with_terminal,
            count(*) FILTER (WHERE outcome='success') AS succeeded
          FROM starts s LEFT JOIN terminal t USING(user_key,feature_name,task_key)
          GROUP BY feature_name ORDER BY feature_name
        """),
        "errors": records(db, """
          SELECT feature_name,outcome,error_code,count(*) AS tasks FROM terminal
          WHERE outcome NOT IN ('success','partial_success','cancelled') GROUP BY ALL ORDER BY ALL
        """),
        "retries": records(db, """
          WITH recovery AS (
            SELECT user_key,feature_name,task_id,coalesce(strategy,'unknown') AS strategy,count(*) AS attempts,
              bool_or(status='success') AS direct_recovered FROM recent
            WHERE event_name='task_recovery_finished' AND task_id IS NOT NULL GROUP BY ALL
          )
          SELECT recovery.strategy,count(*) AS tasks,sum(attempts) AS attempts,
            count(*) FILTER (WHERE direct_recovered) AS direct_recovered,
            count(*) FILTER (WHERE outcome IN ('success','partial_success')) AS final_completed
          FROM recovery LEFT JOIN terminal USING (user_key,feature_name,task_id)
          GROUP BY recovery.strategy ORDER BY recovery.strategy
        """),
        "retry_events": records(db, """
          SELECT event_name,count(*) AS events,count(DISTINCT user_key) AS users FROM recent
          WHERE event_name IN ('retry_clicked','task_attempt_failed','task_recovery_finished')
          GROUP BY event_name ORDER BY event_name
        """),
        "legacy_usage_rollup": records(db, """
          SELECT s.feature_name,s.status,sum(usage_count) AS events,sum(total_tokens) AS reported_tokens,
            sum(total_duration_ms) AS reported_duration_ms
          FROM usage_stats_daily s, period WHERE stat_date BETWEEN start_day AND end_day GROUP BY ALL ORDER BY ALL
        """),
        "legacy_activity_trend": records(db, """
          SELECT calendar.day::date AS date,coalesce(dau,0) AS dau,coalesce(task_volume,0) AS task_volume,
            task_success_rate_percent FROM period,
            LATERAL generate_series(start_day,end_day,INTERVAL 1 DAY) calendar(day)
            LEFT JOIN legacy_days ON calendar.day=legacy_days.day ORDER BY date
        """),
        "website": website_views(db, records),
    }
    check_metrics(result)
    return result


def check_metrics(result: dict) -> None:
    overall = result["website"]["views"][0]
    daily = {row["day"]: row["active_users"] for row in result["growth_daily"]}
    if any(point["dau"] != daily.get(point["date"], 0) for point in overall["trend"]):
        raise ValueError("Trend DAU differs from daily growth")
    if any(result["overview"][key] != overall["overview"][key] for key in ("dau", "wau", "mau")):
        raise ValueError("Active users differ between dashboard and overview")
    starts = sum(row["started_tasks"] for row in result["task_lifecycle"])
    if starts != sum(point["task_volume"] for point in overall["trend"]):
        raise ValueError("Daily task starts differ from task lifecycle")
    quality = result["task_quality"]
    expected = sum(row["observed_terminal_tasks"] for row in quality)
    successes = sum(row["successes"] for row in quality)
    health = overall["task_health"]
    outcomes = ("success", "partial_success", "plugin_logic_failed", "provider_service_failed", "user_config_failed", "cancelled")
    if (expected != sum(row[key] for row in health for key in outcomes)
            or successes != sum(row["success"] for row in health)):
        raise ValueError("Final task totals differ between dashboard and task quality")


def reconcile(new: list[dict], old: list[dict]) -> dict:
    archived = {str(row["date"]): row for row in new}
    compared = 0
    differences = []
    for legacy in old:
        day = str(legacy["date"])
        if day not in archived:
            continue
        compared += 1
        for metric in ("dau", "task_volume", "task_success_rate_percent"):
            if archived[day].get(metric) != legacy.get(metric):
                differences.append({"date": day, "metric": metric,
                                    "archive": archived[day].get(metric), "legacy": legacy.get(metric)})
    return {"status": "pass" if compared >= 7 and not differences else "fail",
            "days_compared": compared, "differences": differences}


def compare_legacy(connection, result: dict, budget) -> dict:
    item = connection.execute("""
      SELECT generated_at, CASE WHEN octet_length((payload->'trend')::text)<=262144
                                THEN (payload->'trend')::text END
      FROM private.usage_dashboard_cache WHERE cache_key='30|||'
    """).fetchone()
    if not item or item[1] is None:
        return {"status": "fail", "reason": "Legacy cache missing or outside its byte cap"}
    budget.remaining += 262144 - len(item[1].encode())
    complete_through = item[0].astimezone(SHANGHAI).date() - timedelta(days=1)
    trend = result["legacy_activity_trend"]
    archived_days = {str(row["date"]) for row in trend}
    cached = [row for row in json.loads(item[1])
              if str(row["date"]) in archived_days and str(row["date"]) <= str(complete_through)]
    recent = set(sorted(archived_days)[-7:])
    missing = sorted(recent - {str(row["date"]) for row in cached})
    live = []
    if missing:
        # Recompute only the recent complete dates that the old cache cannot attest to.
        # This is the old unfiltered daily trend formula, without its expensive other reports.
        budget.query(16 * 1024)
        rows = connection.execute("""
          WITH calendar AS (SELECT unnest(%s::date[]) AS day)
          SELECT c.day, count(DISTINCT a.user_hash),
            coalesce(sum(a.event_count) FILTER (WHERE a.event_name='task_started'), 0),
            round(100.0 * coalesce(sum(a.event_count) FILTER (WHERE a.event_name='task_success'),0) /
              nullif(sum(a.event_count) FILTER (WHERE a.event_name IN
                ('task_success','task_partial','task_failed','task_cancelled','task_blocked')),0),1)::double precision
          FROM calendar c LEFT JOIN public.usage_activity_daily a ON a.stat_date=c.day
          GROUP BY c.day ORDER BY c.day
        """, [[date.fromisoformat(day) for day in missing]]).fetchall()
        live = [dict(zip(("date", "dau", "task_volume", "task_success_rate_percent"), row, strict=True))
                for row in rows]
    comparison = reconcile(trend, cached + live)
    if not recent.issubset({str(row["date"]) for row in cached + live}):
        comparison["status"] = "fail"
        comparison["reason"] = "Latest complete dates were not all compared"
    return {"cache_key": "30|||", "scope": "complete_dates_with_live_recent_gaps",
            "cache_generated_at": str(item[0]), "cache_complete_through": str(complete_through),
            "cached_days_compared": len(cached), "live_days_compared": len(live), **comparison}
