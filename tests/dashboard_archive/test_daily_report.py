from datetime import date
import duckdb
import pytest
import archive
from daily_report import build
from source import SOURCES


def fixture(db,day):
    db.execute("SET TimeZone='UTC'")
    for src in SOURCES:
        db.execute(f"CREATE TABLE {src.table} ({archive.table_definition(src)})")
    db.execute("CREATE TABLE users AS SELECT 'a' user_key, ?::date-30 first_day,NULL::date install_day",[day])
    db.execute("""INSERT INTO usage_activity_daily(stat_date,user_key)
                  SELECT ?::date-i::int,if(i>30,'c','a') FROM range(91) t(i)""",[day])
    db.execute("INSERT INTO usage_daily_unique_users(stat_date,user_key) VALUES (?,'a'),(?,'b')",[day,day])
    db.execute("""INSERT INTO usage_events(id,created_at,user_key,feature_name,task_id,event_name)
      VALUES ('1',?::date-interval 7 hour,'a','chat','t','task_failed'),
             ('2',?::date-interval 6 hour,'a','chat','t','task_success')""",[day,day])


def test_cross_source_and_day_deduplication():
    with duckdb.connect() as db:
        day=date(2027,4,1)
        fixture(db,day)
        r=build(db,day,90)
        assert [v['observed_uv'] for v in r['windows'].values()]==[2,2,3]
        assert r['daily'][-1]['terminals']==r['daily'][-1]['successes']==1
        assert r['daily'][-1]['first_observed']==1
        assert r['retention'][-1]['retained']==1
        assert len(r['daily'])==90
        assert r['stats']['weekly_success_uv']==1


def test_gap_and_empty_day():
    with duckdb.connect() as db:
        day=date(2026,12,22)
        fixture(db,day)
        r=build(db,day,30)
        assert r['windows']['7']['complete'] and not r['windows']['30']['complete']
        assert '90' not in r['windows']
        assert r['retention'][-1]['retained'] is None
        assert r['stats']['inactive_30_plus'] is None
        with pytest.raises(ValueError):
            build(db,date(2026,12,23),30)


def test_verified_publication_and_rejected_mirror(tmp_path):
    import json
    from daily_report import publish,KEY

    class Storage:
        budget=archive.Budget()
        def publish(self,key,body):
            assert key==KEY
            self.body=body
        def get(self,key,limit):
            return self.body
        def request(self,method,path,*,data,limit,mirror):
            assert mirror and path=='bilitato_daily_report'
            assert json.loads(data)['report']==json.loads(self.body)
            return 201,b'['+data+b']'

    store=Storage()
    with duckdb.connect() as db:
        fixture(db,date(2027,4,2))
        db.execute("""INSERT INTO usage_events(id,created_at,user_key,event_name)
                      VALUES ('3','2027-04-01 16:00:00+00','z','extension_installed')""")
        publish(db,store,'',tmp_path,date(2027,4,2),90,archive)
        result=json.loads(store.body)
        assert result['daily'][-1]['installs']==1
        assert result['through_date']==result['archive_through']=='2027-04-02'
        assert result['source_rows']['usage_events']==3
        assert 'user_key' not in store.body.decode()
        store.request=lambda *a,**k:(403,b'')
        with pytest.raises(archive.ArchiveError,match='mirror'):
            publish(db,store,'',tmp_path,date(2027,4,2),90,archive)


def test_site_and_daily_report_share_users_and_final_tasks() -> None:
    from snapshot import snapshot

    day = date(2027, 4, 1)
    with duckdb.connect() as db:
        fixture(db, day)
        db.execute("""
            UPDATE usage_activity_daily SET extension_version='1', event_name='task_started', event_count=4
              WHERE stat_date='2027-04-01';
            UPDATE usage_daily_unique_users SET extension_version='1';
            UPDATE usage_events SET extension_version='1';
            INSERT INTO usage_events(id,created_at,user_key,feature_name,task_id,event_name,extension_version)
            VALUES ('3','2027-04-01 04:00:00+00','a','chat','t','task_started','1'),
                   ('4','2027-04-01 05:00:00+00','a','chat','t','task_started','1'),
                   ('5','2027-04-01 06:00:00+00','b','chat','t','task_started','1'),
                   ('6','2027-04-01 06:01:00+00','b','chat','t','task_failed','1'),
                   ('7','2027-04-01 06:02:00+00','c','chat',NULL,'task_success','2'),
                   ('8','2027-04-01 06:03:00+00','a','chat','other','task_partial','1'),
                   ('9','2027-04-01 16:00:00+00','a','chat','t','task_failed','1'),
                   ('10','2027-03-31 15:59:59+00','a','chat','t','task_failed','1'),
                   ('11','2027-04-01 06:04:00+00','c','chat',NULL,'task_failed','2'),
                   ('12','2027-04-01 06:05:00+00','c','chat',NULL,'task_started','2');
        """)

        windows = [snapshot(db, day, n) for n in (30, 7, 90)]
        result = windows[-1]
        report = build(db, day, 90)

    views = {v["version"]: v for v in result["website"]["views"]}
    trend = views[""]["trend"][-1]
    assert all(window["website"]["views"][0]["trend"][-1] == trend for window in windows)
    assert (trend["dau"], trend["task_volume"], trend["task_success_rate_percent"]) == (3, 3, 40.0)
    assert views[""]["trend"][-2]["task_success_rate_percent"] is None
    assert views["1"]["trend"][-1]["task_success_rate_percent"] == 33.3
    assert views["2"]["trend"][-1]["dau"] == 1
    assert result["legacy_activity_trend"][-1]["task_volume"] == 4
    assert report["daily"][-1]["dau"] == result["overview"]["dau"] == 3
    assert (report["daily"][-1]["terminals"], report["daily"][-1]["successes"]) == (5, 2)
    assert report["starts"][0]["started_tasks"] == 3
    assert sum(row["observed_terminal_tasks"] for row in result["task_quality"]) == 5


def test_report_rejects_inconsistent_daily_metrics() -> None:
    from snapshot import check_metrics, snapshot

    day = date(2027, 4, 1)
    with duckdb.connect() as db:
        fixture(db, day)
        result = snapshot(db, day)

    result["website"]["views"][0]["trend"][-1]["dau"] = 1
    with pytest.raises(ValueError, match="Trend DAU"):
        check_metrics(result)
