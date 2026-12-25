from datetime import date
import json
from unittest.mock import Mock

import duckdb
import pytest

from archive import ArchiveError, digest, parquet
from retention import certify, certify_days, fingerprint


def test_old_incomplete_supplement_stays_visible_and_blocked(capsys):
    storage = Mock()
    manifest = {"indexed_days": ["2026-12-07"], "days": {
        "2026-12-07": {"details": {"usage_events": {"missing_from_supplement": 2, "additional_rows": 0}}}
    }}
    certify_days(None, storage, None, manifest, date(2026, 12, 26))
    assert "Retention held for 2026-12-07: missing=2 additional=0" in capsys.readouterr().out
    storage.immutable.assert_not_called()
from source import SOURCES, extended


@pytest.mark.parametrize("inline", [True, False])
def test_receipt_requires_complete_files(tmp_path, inline):
    day = date(2026, 12, 13)
    event, activity = SOURCES[:2]
    storage = Mock()
    with duckdb.connect() as db:
        def partition(source, row, prefix="v1/parquet"):
            raw = tmp_path / "input.jsonl"
            raw.write_text(json.dumps(row))
            path = tmp_path / "input.parquet"
            data = parquet(db, source, raw, path, 1)
            sha = digest(data)
            path.rename(tmp_path / f"{sha}.parquet")
            return {"key": f"{prefix}/{source.table}/{day}/{sha}.parquet", "rows": 1,
                    "sha256": sha, "bytes": len(data)}

        row = {"id": "a", "event_name": "extension_started", "bvid": "BVtest"}
        base = partition(extended(event) if inline else event, row)
        daily = partition(activity, {"stat_date": str(day)})
        entry = {"detail_may_be_pruned": False, "detail_version": 2 if inline else 1,
                 "sources": {event.table: base, activity.table: daily}}
        if not inline:
            assert not certify(db, storage, tmp_path, day, entry)
            extra = partition(extended(event, supplement=True), row, "v2/details")
            entry["details"] = {event.table: extra}
            extra.update(missing_from_supplement=1, additional_rows=0)
            assert not certify(db, storage, tmp_path, day, entry)
            extra["missing_from_supplement"] = 0
        assert certify(db, storage, tmp_path, day, entry)
        assert storage.immutable.call_args.args[0].split("/")[7] == fingerprint([])
        daily["rows"] = 0
        with pytest.raises(ArchiveError, match="row count"):
            certify(db, storage, tmp_path, day, entry)
        (tmp_path / (base["sha256"] + ".parquet")).write_bytes(b"broken")
        with pytest.raises(ArchiveError, match="checksum"):
            certify(db, storage, tmp_path, day, entry)
        storage.immutable.assert_called_once()
