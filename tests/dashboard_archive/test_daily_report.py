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


def test_verified_publication_and_rejected_mirror(tmp_path,monkeypatch):
    from contextlib import nullcontext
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

    def extract(conn,budget,source,day,path):
        rows={'usage_events':{'created_at':str(day)+'T00:00:00Z','user_key':'z','event_name':'extension_installed'},
              'usage_activity_daily':{'stat_date':str(day),'user_key':'z'}}
        path.write_text(json.dumps(rows.get(source.table,{})))
        return int(source.table in rows)

    monkeypatch.setattr(archive,'db_connect',lambda dsn:nullcontext())
    monkeypatch.setattr(archive,'extract',extract)
    store=Storage()
    with duckdb.connect() as db:
        fixture(db,date(2027,4,1))
        publish(db,store,'',tmp_path,date(2027,4,2),90,archive)
        result=json.loads(store.body)
        assert result['daily'][-1]['installs']==1
        assert result['through_date']=='2027-04-02'
        assert 'user_key' not in store.body.decode()
        store.request=lambda *a,**k:(403,b'')
        with pytest.raises(archive.ArchiveError,match='mirror'):
            publish(db,store,'',tmp_path,date(2027,4,2),90,archive)
