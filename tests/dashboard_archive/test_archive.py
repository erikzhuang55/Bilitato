from datetime import date

import duckdb
import pytest

from archive import ArchiveError, Budget, parquet, partition_plan, table_definition
from snapshot import reconcile, snapshot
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
    assert plan[:4] == [date(2026, 12, 6), date(2026, 9, 13), date(2026, 9, 14), date(2026, 12, 11)]
    assert len(plan) == len(set(plan)) == 14
    budget = Budget(10, 2)
    budget.query(9)
    with pytest.raises(ArchiveError, match="traffic budget"):
        budget.query(2)
    assert budget.remaining == 1


def test_snapshot_uses_exact_cohorts_and_deduplicates_terminal_and_exposure():
    with duckdb.connect(config={"TimeZone": "UTC"}) as db:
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
