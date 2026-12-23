"""Build an aggregate-only T-1 report using the dashboard's verified history."""

from datetime import date, datetime, timedelta, timezone
import json

from snapshot import records
from source import SOURCES

KEY = "v1/reports/daily-report.json"


def build(db, day: date, days: int) -> dict:
    if days not in (30, 90):
        raise ValueError("Unexpected reporting window")
    db.execute("CREATE OR REPLACE TEMP TABLE clock AS SELECT ?::date AS d", [day])
    db.execute("""
        CREATE OR REPLACE TEMP VIEW report_events AS
          SELECT *, timezone('Asia/Shanghai', created_at)::date AS day FROM usage_events;
        CREATE OR REPLACE TEMP TABLE activity AS
          SELECT stat_date AS day, user_key FROM usage_activity_daily
          UNION SELECT day, user_key FROM report_events
          UNION SELECT stat_date, user_key FROM usage_daily_unique_users;
        CREATE OR REPLACE TEMP TABLE registry AS
          SELECT user_key,min(first_day) first_day,min(install_day) install_day FROM (
            SELECT user_key,first_day,install_day FROM users
            UNION ALL SELECT user_key,day,NULL FROM activity
            UNION ALL SELECT user_key,day,day FROM report_events WHERE event_name='extension_installed'
          ) GROUP BY user_key;
        CREATE OR REPLACE TEMP TABLE outcomes AS
          SELECT * FROM report_events WHERE task_id IS NOT NULL AND event_name IN
          ('task_success','task_failed','task_partial','task_cancelled','task_blocked')
          QUALIFY row_number() OVER (PARTITION BY day,user_key,feature_name,task_id
                                    ORDER BY created_at DESC,id DESC)=1;
    """)
    daily = records(db, """
      WITH a AS (
        SELECT day,count(*) dau,count(*) FILTER (WHERE first_day=day) first_observed
        FROM activity JOIN registry USING(user_key) GROUP BY day
      ), i AS (
        SELECT day,count(DISTINCT user_key) installs FROM report_events
        WHERE event_name='extension_installed' GROUP BY day
      ), t AS (
        SELECT day,count(*) terminals,count(*) FILTER (WHERE event_name='task_success') successes,
          count(DISTINCT user_key) FILTER (WHERE event_name='task_success') success_uv
        FROM outcomes GROUP BY day
      ) SELECT a.*,i.installs,t.terminals,t.successes,t.success_uv FROM a
      LEFT JOIN i USING(day) LEFT JOIN t USING(day) ORDER BY day
    """)
    dates = {r['day'] for r in daily}
    if day not in dates:
        raise ValueError("No activity on target day")
    missing = {day-timedelta(days=i) for i in range(days+1)} - dates
    missing.update(d for d in (date(2026,11,13)+timedelta(days=i) for i in range(14))
                   if day-timedelta(days=days) <= d <= day)
    windows = {}
    for n in (7,30,90):
        if n > days:
            continue
        start = day-timedelta(days=n-1)
        uv = db.execute("SELECT count(DISTINCT user_key) FROM activity WHERE day BETWEEN ? AND ?",
                        [start,day]).fetchone()[0]
        windows[str(n)] = dict(start=start, observed_uv=uv, complete=not any(d>=start for d in missing))
    cohorts = []
    for n in (1,7,14,30):
        start = day-timedelta(days=n)
        if any(d >= start for d in missing):
            cohorts.append(dict(age=n, cohort=start, users=None, retained=None))
            continue
        total, kept = db.execute("""
          SELECT count(*),count(a.day) FROM registry r LEFT JOIN activity a
          ON a.user_key=r.user_key AND a.day=? WHERE r.first_day=?
        """,[day,start]).fetchone()
        cohorts.append(dict(age=n, cohort=start, users=total, retained=kept))
    tasks = records(db, """
      SELECT feature_name,count(*) terminals,count(*) FILTER(WHERE event_name='task_success') successes,
        count(DISTINCT user_key) FILTER(WHERE event_name='task_success') success_uv,
        quantile_cont(duration_ms,0.95) FILTER(WHERE event_name='task_success' AND duration_ms>=0) p95_ms
      FROM outcomes,clock WHERE day=d GROUP BY feature_name ORDER BY terminals DESC
    """)
    usage = records(db, """
      SELECT feature_name,count(DISTINCT user_key) started_uv,count(DISTINCT (user_key, task_id))
        FILTER(WHERE task_id IS NOT NULL) started_tasks FROM report_events,clock
      WHERE day=d AND event_name='task_started' GROUP BY feature_name
    """)
    models = records(db, """
      SELECT provider,model,extension_version,count(*) terminals FROM outcomes,clock
      WHERE day=d GROUP BY ALL ORDER BY terminals DESC LIMIT 30
    """)
    stats = records(db, """
      WITH last_seen AS (
        SELECT user_key,max(day) FILTER (WHERE day<d) prior_day,bool_or(day=d) active
        FROM activity,clock GROUP BY user_key
      ) SELECT count(*) observable_users,
        count(*) FILTER(WHERE active AND prior_day=d-1) consecutive,
        count(*) FILTER(WHERE active AND first_day<d-1 AND (prior_day IS NULL OR prior_day<d-1)) returned_after_absence,
        count(*) FILTER(WHERE NOT active AND d-prior_day BETWEEN 7 AND 13) inactive_7_13,
        count(*) FILTER(WHERE NOT active AND d-prior_day BETWEEN 14 AND 29) inactive_14_29,
        count(*) FILTER(WHERE first_day<=d-30 AND NOT coalesce(active,false)
          AND (prior_day IS NULL OR prior_day<=d-30)) inactive_30_plus,
        (SELECT count(DISTINCT user_key) FROM outcomes,clock WHERE day BETWEEN d-6 AND d
          AND event_name='task_success') weekly_success_uv
      FROM registry LEFT JOIN last_seen USING(user_key) CROSS JOIN clock
    """)[0]
    stats['activation_7d'] = records(db, """
      SELECT count(DISTINCT r.user_key) installs,count(DISTINCT o.user_key) activated
      FROM registry r CROSS JOIN clock LEFT JOIN outcomes o ON o.user_key=r.user_key
        AND o.day BETWEEN r.install_day AND r.install_day+6 AND o.event_name='task_success'
      WHERE r.install_day=d-6
    """)[0] if not any((day-d).days<7 for d in missing) else None
    for key,n in [('consecutive',2),('returned_after_absence',2),('inactive_7_13',14),
                  ('inactive_14_29',30),('inactive_30_plus',30),('weekly_success_uv',7)]:
        if any((day-d).days<n for d in missing):
            stats[key] = None
    return dict(schema_version=1,through_date=day,generated_at=datetime.now(timezone.utc).isoformat(),
                timezone="Asia/Shanghai",archive_through=day-timedelta(days=1),
                missing_days=sorted(missing),windows=windows,retention=cohorts,stats=stats,
                daily=[r for r in daily if r['day'] not in missing and (day-r['day']).days<days],
                features=tasks,starts=usage,models_top30=models)


def publish(db, storage, dsn, work, day, days, api):
    # The previous snapshot loaded through T-2. Never register the provisional day.
    counts = {}
    with api.db_connect(dsn) as connection:
        for source in SOURCES:
            path = work / f"report-{source.table}.jsonl"
            count = api.extract(connection, storage.budget, source, day, path)
            counts[source.table] = count
            if count:
                types = {name: kind for name, kind, _ in source.columns}
                db.execute(f"INSERT INTO {source.table} SELECT * FROM read_json(?, columns=?)",
                           [str(path), types])
            path.unlink()
    if not counts['usage_events'] or not counts['usage_activity_daily']:
        raise api.ArchiveError("Daily report lacks current event or activity rows")
    report = build(db, day, days)
    report['source_rows'] = counts
    body = api.payload(report)
    if len(body) > 240000:
        raise api.ArchiveError("Report exceeded mirror limit")
    storage.publish(KEY,body)
    if storage.get(KEY,len(body)) != body:
        raise api.ArchiveError("Report verification failed")
    status, result = storage.request("POST","bilitato_daily_report",
        data=api.payload(dict(singleton=True,report=report)),limit=len(body)+4096,mirror=True)
    if status not in (200,201) or json.loads(result) != [dict(singleton=True,report=json.loads(body))]:
        raise api.ArchiveError("Report mirror verification failed")
    print(f"Verified daily report for {day} with {days} days of inputs")
