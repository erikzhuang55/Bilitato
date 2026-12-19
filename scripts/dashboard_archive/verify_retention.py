"""Read-only archive checks for the first 60-day retention cutover."""

from datetime import date, datetime, timezone
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import duckdb

from archive import Budget, MIB, STATE, Storage, dates, digest, local_file
from source import SOURCES


def field(value):
    if value is None:
        return "-"
    if isinstance(value, datetime):
        value = value.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")
    return str(value).encode().hex()


def fingerprint(rows):
    # Match PostgreSQL hex-encoded UTF-8 fields. Keep duplicates, ignore row order.
    hashes = [digest("|".join(map(field, row)).encode()) for row in rows]
    return digest("".join(sorted(hashes)).encode())


def verify():
    budget = Budget(5 * MIB, 0)
    storage = Storage(os.environ["BILITATO_STORAGE_KEY"], budget)
    storage.confirm_private()
    days = json.loads(storage.get(STATE, MIB))["days"]
    results = []
    with TemporaryDirectory() as root, duckdb.connect(config={"threads": 1, "TimeZone": "UTC"}) as db:
        for day in dates(date(2026, 9, 20), date(2026, 10, 19)):
            entry = days[str(day)]
            if entry["detail_may_be_pruned"]:
                raise ValueError("Uncertain day")
            parts = []
            for source in SOURCES[:2]:
                item = entry["sources"][source.table]
                if item["key"] != f"v1/parquet/{source.table}/{day}/{item['sha256']}.parquet":
                    raise ValueError("Unexpected partition")
                path = local_file(storage, Path(root), item)
                columns = ", ".join(name for name, _, _ in source.columns)
                rows = db.execute(f"SELECT {columns} FROM read_parquet(?)", [path]).fetchall()
                if len(rows) != item["rows"] or not 0 < len(rows) <= 20000:
                    raise ValueError("Unexpected row count")
                parts.append(fingerprint(rows))
            results.append((day, digest("".join(parts).encode())))
    for day, checksum in results:
        print("Verified pair", day, checksum)
    print("Charged bytes", 5 * MIB - budget.remaining)


if __name__ == "__main__":
    try:
        verify()
    except Exception as exc:
        sys.exit(f"Archive preflight failed ({type(exc).__name__})")
