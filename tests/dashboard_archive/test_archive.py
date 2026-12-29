from datetime import date, datetime, timedelta, timezone
import json
from types import SimpleNamespace

import duckdb
import pytest

import archive
from archive import ArchiveError, Budget, parquet, partition_plan, snapshot_inputs, table_definition
from snapshot import compare_legacy, reconcile, snapshot
from source import SOURCES


def test_partition_roundtrip_preserves_duplicates_and_rejects_wrong_count(tmp_path):
    source = next(source for source in SOURCES if source.table == "usage_stats_daily")
    record = '{"stat_date":"2026-12-10","feature_name":"summary","usage_count":3}'
    data = tmp_path / "input.jsonl"
    data.write_text(f"{record}\n{record}\n", encoding="utf-8")
    with duckdb.connect() as db:
        assert parquet(db, source, data, tmp_path / "good.parquet", 2)[:4] == b"PAR1"
        with pytest.raises(ArchiveError, match="did not match"):
            parquet(db, source, data, tmp_path / "wrong.parquet", 1)


def test_priority_and_budget_fail_closed():
    plan = partition_plan(date(2026, 12, 13), {"2026-12-05": {}})
    assert plan[:5] == [date(2026, 12, 12), date(2026, 12, 11), date(2026, 12, 6),
                        date(2026, 11, 12), date(2026, 11, 13)]
    assert len(plan) == len(set(plan)) == 14
    budget = Budget(10, 2)
    budget.query(9)
    with pytest.raises(ArchiveError, match="traffic budget"):
        budget.query(2)
    assert budget.remaining == 1


def test_backfill_prefers_90_day_window_before_older_history():
    today = date(2026, 12, 14)
    end = today - timedelta(days=1)
    archived = {str(end - timedelta(days=offset)): {} for offset in range(31)}
    for offset in (90, 91):
        archived[str(today - timedelta(days=offset))] = {}
    assert partition_plan(today, archived)[0] == end - timedelta(days=88)


@pytest.mark.parametrize("ready", [False, None, True])
def test_rollup_checked_before_claim(monkeypatch, ready):
    from unittest.mock import MagicMock

    storage = MagicMock()
    storage.budget = Budget()
    storage.get.return_value = None
    storage.put.return_value = 409
    connection = MagicMock()
    connection.execute.return_value.fetchone.return_value = (ready,)
    monkeypatch.setenv("BILITATO_STORAGE_KEY", "test")
    monkeypatch.setenv("BILITATO_ARCHIVE_DSN", "test")
    monkeypatch.setattr(archive, "Storage", lambda *_: storage)
    monkeypatch.setattr(archive, "db_connect", lambda _: connection)
    connection.__enter__.return_value = connection
    with pytest.raises(ArchiveError, match="Daily claim" if ready else "rollup not confirmed"):
        archive.run_batch(date(2026, 12, 26), extra_backfill=False, target=None)
    assert connection.execute.call_args.args[1] == (date(2026, 12, 25),)
    assert storage.put.call_count == int(ready is True)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "schedule")
    storage.get.return_value = b"claimed"
    assert archive.run_batch(date(2026, 12, 26), extra_backfill=False, target=None) is None
    connection.execute.assert_called_once()


def test_scheduled_duplicate_does_not_start_supplement(monkeypatch):
    from unittest.mock import Mock

    monkeypatch.setenv("GITHUB_EVENT_NAME", "schedule")
    monkeypatch.setattr(archive, "run_batch", Mock(side_effect=[None, False]))
    supplement = Mock()
    monkeypatch.setattr("details.run", supplement)
    archive.run()
    supplement.assert_not_called()
    archive.run()
    supplement.assert_called_once()


@pytest.mark.parametrize("passes", [True, False])
def test_compare_old_formula_before_publishing_unified_trend(monkeypatch, passes):
    from unittest.mock import MagicMock

    day = date(2026, 12, 25)
    old = [{"dau": 1}]
    new = [{"dau": 2}]
    result = {"legacy_activity_trend": old, "website": {"views": [{"trend": new}]}}
    monkeypatch.setattr("snapshot.snapshot", lambda *_: result)
    monkeypatch.setattr(archive, "db_connect", MagicMock())

    def compare(_, item, budget):
        assert item["legacy_activity_trend"] == old
        return {"status": "pass" if passes else "fail"}

    monkeypatch.setattr("snapshot.compare_legacy", compare)
    storage = MagicMock()
    manifest = {"days": {str(day): {}}, "stored_bytes": 0}
    args = (None, storage, "", manifest, day, 7, [], "latest")
    if passes:
        archive.publish_window(*args)
        key, body = storage.publish.call_args.args
        assert key == "latest"
        assert json.loads(body)["legacy_activity_trend"] == new
    else:
        with pytest.raises(ArchiveError, match="reconciliation failed"):
            archive.publish_window(*args)
        assert all(call.args[0] != "latest" for call in storage.publish.call_args_list)


def test_extra_backfill_selects_only_the_next_14_missing_recent_days():
    end = date(2026, 12, 12)
    archived = {str(end - timedelta(days=offset)): {} for offset in range(7)}
    archived.update({"2026-09-14": {}, "2026-09-15": {}})
    assert archive.extra_backfill_plan(end, archived) == [
        date(2026, 12, 5) - timedelta(days=offset) for offset in range(14)
    ]


def test_configured_backfill_is_bounded_and_skips_verified_dates():
    end = date(2026, 12, 13)
    target = archive.backfill_dates("2026-10-23:2026-11-21", end)
    assert len(target) == 30
    first_batch = archive.extra_backfill_plan(end, {str(target[0]): {}}, target)
    assert first_batch == target[1:15]
    assert archive.extra_backfill_plan(end, {str(day): {} for day in target}, target) == []
    with pytest.raises(ArchiveError, match="up to 30"):
        archive.backfill_dates("2026-10-22:2026-11-21", end)


@pytest.mark.parametrize(("live_dau", "expected"), [(973, "pass"), (974, "fail")])
def test_reconciliation_excludes_partial_cache_day_and_checks_missing_complete_days(live_dau, expected):
    days = [date(2026, 12, 11) + timedelta(days=offset) for offset in range(7)]
    trend = [{"date": str(day), "dau": 973, "task_volume": 388,
              "task_success_rate_percent": 53.0} for day in days]
    cache = trend[:5] + [{**trend[5], "dau": 401, "task_volume": 13,
                          "task_success_rate_percent": 61.5}]

    class LegacyConnection:
        def execute(self, sql, parameters=None):
            if "private.usage_dashboard_cache" in sql:
                return SimpleNamespace(fetchone=lambda: (datetime(2026, 12, 16, 4, tzinfo=timezone.utc),
                                                            json.dumps(cache)))
            return SimpleNamespace(fetchall=lambda: [(day, live_dau, 388, 53.0) for day in parameters[0]])

    report = compare_legacy(LegacyConnection(), {"legacy_activity_trend": trend}, Budget())
    assert report["status"] == expected
    assert report["cache_complete_through"] == "2026-12-15"
    assert report["cached_days_compared"] == 5
    assert report["live_days_compared"] == 2
    assert report["days_compared"] == 7
    assert len(report["differences"]) == (0 if expected == "pass" else 2)


def test_90_day_snapshot_requires_all_sources_and_unpruned_detail():
    end = date(2026, 12, 14)
    files = {source.table: {} for source in SOURCES}
    archived = {
        str(end - timedelta(days=offset)): {"sources": dict(files), "detail_may_be_pruned": False}
        for offset in range(90)
    }
    assert len(snapshot_inputs(end, 7, archived)) == 31
    assert len(snapshot_inputs(end, 90, archived)) == 90
    oldest = archived[str(end - timedelta(days=89))]
    oldest["detail_may_be_pruned"] = True
    assert snapshot_inputs(end, 90, archived) == []
    assert len(snapshot_inputs(end, 30, archived)) == 31
    oldest["detail_may_be_pruned"] = False
    del oldest["sources"]["usage_events"]
    assert snapshot_inputs(end, 90, archived) == []


def test_snapshot_ranges_keep_actual_mau_and_filter_older_tasks():
    with duckdb.connect() as db:
        db.execute("SET TimeZone='UTC'")
        for source in SOURCES:
            db.execute(f"CREATE TABLE {source.table} ({table_definition(source)})")
        db.execute("""
          CREATE TABLE users (user_key VARCHAR, first_day DATE, install_day DATE);
          INSERT INTO users VALUES ('old','2026-10-16',NULL), ('monthly','2026-12-01',NULL),
            ('weekly','2026-12-10',NULL);
          INSERT INTO usage_events (id,created_at,user_key,event_name,feature_name,task_id) VALUES
            ('1','2026-10-16 12:00:00+00','old','task_success','summary','a'),
            ('2','2026-12-01 12:00:00+00','monthly','task_success','summary','b'),
            ('3','2026-12-10 12:00:00+00','weekly','task_success','summary','c'),
            ('4','2026-12-12 16:00:00+00','weekly','task_success','summary','after-cutoff');
        """)
        results = [snapshot(db, date(2026, 12, 12), days) for days in (7, 30, 90)]
    assert [len(result["legacy_activity_trend"]) for result in results] == [7, 30, 90]
    assert [result["task_quality"][0]["successes"] for result in results] == [1, 2, 3]
    assert [result["overview"]["mau"] for result in results] == [2, 2, 2]
    assert [result["overview"]["dau"] for result in results] == [0, 0, 0]


def test_site_views_use_exact_version_scopes_and_model_quantiles():
    with duckdb.connect() as db:
        db.execute("SET TimeZone='UTC'")
        for source in SOURCES:
            db.execute(f"CREATE TABLE {source.table} ({table_definition(source)})")
        db.execute("""
          CREATE TABLE users (user_key VARCHAR, first_day DATE, install_day DATE);
          INSERT INTO users VALUES ('same','2026-12-11',NULL), ('other','2026-12-11',NULL);
          INSERT INTO usage_activity_daily (stat_date,user_key,extension_version,event_name,feature_name,status,event_count,first_seen_at)
            VALUES ('2026-12-11','same','1','panel_opened','summary','',1,'2026-12-11 01:00:00+00'),
              ('2026-12-11','same','2','panel_opened','summary','',2,'2026-12-11 01:00:00+00'),
              ('2026-12-11','other','2','panel_opened','summary','',1,'2026-12-11 01:00:00+00');
          INSERT INTO usage_events (id,created_at,user_key,extension_version,event_name,feature_name,provider,model,task_id,duration_ms)
            VALUES ('1','2026-12-11 01:00:00+00','same','1','task_success','summary','p','m','a',100),
                   ('2','2026-12-11 01:00:00+00','same','2','task_success','summary','p','m','b',200),
                   ('3','2026-12-11 01:00:00+00','other','2','task_success','summary','p','m','c',1000);
        """)
        website = snapshot(db, date(2026, 12, 11))["website"]
    views = {row["version"]: row for row in website["views"]}
    assert [views[version]["overview"]["dau"] for version in ("", "1", "2")] == [2, 1, 2]
    assert [views[version]["adoption"][0]["users"] for version in ("", "1", "2")] == [2, 1, 2]
    models = {row["version"]: row for row in website["model_performance"]}
    assert [models[version]["terminal_tasks"] for version in ("", "1", "2")] == [3, 1, 2]
    assert [models[version]["p50_duration_ms"] for version in ("", "1", "2")] == [200, 100, 600]
    assert website["filter_options"]["models"] == [{"provider": "p", "model": "m"}]
    assert "same" not in str(website) and "other" not in str(website)


@pytest.mark.parametrize(
    ("archived_days", "budget_bytes", "expected"),
    [(31, 48 * archive.MIB, [30, 7]), (90, 2 * archive.MIB, [30, 7]),
     (90, 48 * archive.MIB, [30, 7, 90])],
)
def test_standard_snapshots_publish_independently_of_90_day_report(
    tmp_path, monkeypatch, archived_days, budget_bytes, expected,
):
    end = date(2026, 12, 14)
    files = {source.table: {"bytes": 1024} for source in SOURCES}
    archived = {
        str(end - timedelta(days=offset)): {"sources": dict(files), "detail_may_be_pruned": False}
        for offset in range(archived_days)
    }
    registry = tmp_path / "users.parquet"
    published = []

    def record_window(_db, _storage, _dsn, _manifest, _end, days, _entries, key):
        published.append((days, key))

    monkeypatch.setattr(archive, "consume", lambda *_args: None)
    monkeypatch.setattr(archive, "local_file", lambda *_args: str(registry))
    monkeypatch.setattr(archive, "publish_window", record_window)
    reports = []
    monkeypatch.setattr("daily_report.publish", lambda *args: reports.append(args[4:6]))
    storage = SimpleNamespace(budget=Budget(remaining=budget_bytes))
    with duckdb.connect() as db:
        db.sql("SELECT 'fixture' AS user_key").write_parquet(str(registry))
        archive.publish_snapshots(db, storage, "unused", tmp_path, {"days": archived, "users": {}}, end)
    assert [days for days, _ in published] == expected
    assert published[0] == (30, "v1/shadow/latest.json")
    assert reports == [(end, 90 if 90 in expected else 30)]


def test_snapshot_uses_exact_cohorts_and_deduplicates_terminal_and_exposure():
    with duckdb.connect() as db:
        db.execute("SET TimeZone='UTC'")
        for source in SOURCES:
            db.execute(f"CREATE TABLE {source.table} ({table_definition(source)})")
        db.execute("""
          CREATE TABLE users (user_key VARCHAR, first_day DATE, install_day DATE);
          INSERT INTO users VALUES ('fixture-a','2026-11-11','2026-11-11'), ('fixture-b','2026-12-11',NULL);
          INSERT INTO usage_activity_daily (
             stat_date,user_key,extension_version,event_name,feature_name,status,event_count,
             direct_event_count,raw_event_count
          ) VALUES ('2026-12-11','fixture-a','1','feature_viewed','summary','',4,2,2);
          INSERT INTO usage_events (
             id,created_at,user_key,extension_version,event_name,feature_name,status,task_id,duration_ms,strategy
          ) VALUES
            ('1','2026-12-11 01:00:00+00','fixture-a','1','feature_viewed','summary','',NULL,NULL,NULL),
            ('2','2026-12-11 02:00:00+00','fixture-a','1','task_started','summary','','t',NULL,NULL),
            ('3','2026-12-11 03:00:00+00','fixture-a','1','task_failed','summary','failed','t',NULL,NULL),
            ('4','2026-12-11 04:00:00+00','fixture-a','1','task_recovery_finished','summary','success','t',100,'fallback'),
            ('5','2026-12-11 05:00:00+00','fixture-a','1','task_success','summary','success','t',250,NULL);
        """)
        result = snapshot(db, date(2026, 12, 11))
    assert result["overview"]["observable_users"] == 2
    assert result["overview"]["weekly_successful_task_users"] == 1
    assert result["task_quality"][0]["observed_terminal_tasks"] == 1
    assert result["task_quality"][0]["success_p95_ms"] == 250
    assert result["task_lifecycle"][0]["succeeded"] == 1
    assert result["retries"][0]["final_completed"] == 1
    assert next(x for x in result["features"] if x["event_name"] == "feature_viewed")["events"] == 4
    assert next(x for x in result["growth_retention"] if x["basis"] == "install_event")["d30"] == 1
    assert next(x for x in result["growth_retention"] if str(x["cohort_day"]) == "2026-12-11")["d1"] is None
    assert "fixture-a" not in str(result)
    trend = result["legacy_activity_trend"]
    assert reconcile(trend, trend)["status"] == "pass"
    wrong = [{**row, "dau": row["dau"] + 1} for row in trend]
    assert reconcile(trend, wrong)["status"] == "fail"
