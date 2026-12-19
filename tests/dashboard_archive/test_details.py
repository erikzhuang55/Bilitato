from datetime import date
import json

import duckdb

import archive
from details import compare, pending
from source import DETAIL_KEYS, SOURCES, extended, page_sql


def test_detail_allowlist_and_mixed_snapshot(tmp_path):
    event = SOURCES[0]
    extra = extended(event, supplement=True)
    assert len(set(DETAIL_KEYS)) == 21
    assert [c[0] for c in extra.columns] == ["id", "bvid", *DETAIL_KEYS]
    assert "message" not in page_sql(extra, False)
    assert "title" not in page_sql(extra, False)
    for source in SOURCES[2:]:
        assert extended(source).columns[-1][0] == "bvid"
    with duckdb.connect() as db:
        files = []
        for source in (event, extended(event), extra):
            raw = tmp_path / "source.jsonl"
            raw.write_text(json.dumps({"id": "a", "bvid": "BVtest", "recovered": "false",
                                       "fallback_models_tried": '["first","second"]'}))
            path = tmp_path / f"{len(files)}.parquet"
            data = archive.parquet(db, source, raw, path, 1)
            checksum = archive.digest(data)
            path.rename(tmp_path / f"{checksum}.parquet")
            files.append({"sha256": checksum})
        original, _, supplement = [archive.local_file(None, tmp_path, f) for f in files]
        assert compare(db, original, supplement, event) == (0, 0)
        assert db.execute("SELECT bvid,recovered,fallback_models_tried FROM read_parquet(?)",
                          [supplement]).fetchone() == ("BVtest", "false", '["first","second"]')
        archive.consume(db, None, tmp_path, files[:2], event)
        assert db.execute("SELECT count(*) FROM usage_events").fetchone() == (2,)
        assert "bvid" not in db.table("usage_events").columns


def test_prioritize_both_prune_windows_and_skip_completed_dates():
    days = {f"2026-{day}": {"sources": {s.table: {} for s in SOURCES}}
            for day in ["09-14", "09-20", "09-21", "12-12", "12-13", "12-14"]}
    days["2026-12-14"]["detail_version"] = 2
    days["2026-12-13"]["details"] = {"usage_events": {}}
    jobs = pending(days, date(2026, 12, 19))
    assert [str(day) for _, day, s in jobs if s.table == "usage_events"] == [
        "2026-09-20", "2026-12-12", "2026-09-21"]
    assert sum(s.table == "usage_stats_daily" for _, _, s in jobs) == 5
