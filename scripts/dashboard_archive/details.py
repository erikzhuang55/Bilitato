from datetime import date, datetime, timedelta
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import duckdb

from archive import (ARCHIVE_LIMIT, EXTRA_BACKFILL_BYTES, EXTRA_BACKFILL_REQUESTS, MAX_DAYS,
                     MIB, STATE, ArchiveError, Budget, Storage, db_connect, digest, extract,
                     local_file, parquet, payload)
from source import SHANGHAI, SOURCES, extended
from retention import certify


def pending(days, today):
    jobs = []
    for key, day in days.items():
        if day.get("detail_version") == 2:
            continue
        for source in SOURCES:
            name = source.table
            if name == "usage_activity_daily" or name not in day["sources"] or name in day.get("details", {}):
                continue
            when = date.fromisoformat(key)
            if name == "usage_events":
                if when < today - timedelta(days=90):
                    continue
                expiry = when + timedelta(days=7 if when >= today - timedelta(days=7) else 30)
            else:
                expiry = date.max
            jobs.append((expiry, when, source))
    return sorted(jobs, key=lambda item: item[:2])


def compare(db, original, extra, source):
    fields = "id" if source.table == "usage_events" else ", ".join(c[0] for c in source.columns)
    diff = db.execute(f"""
        WITH old_rows AS (SELECT {fields} FROM read_parquet(?)),
             new_rows AS (SELECT {fields} FROM read_parquet(?))
        SELECT (SELECT count(*) FROM (FROM old_rows EXCEPT ALL FROM new_rows)),
               (SELECT count(*) FROM (FROM new_rows EXCEPT ALL FROM old_rows))
    """, [original, extra]).fetchone()
    return diff


def run():
    today = datetime.now(SHANGHAI).date()
    initial = today == date(2026, 12, 19)
    cap, queries = (8 * MIB, 100) if initial else (EXTRA_BACKFILL_BYTES, EXTRA_BACKFILL_REQUESTS)
    budget = Budget(cap, queries)
    storage = Storage(os.environ["BILITATO_STORAGE_KEY"], budget)
    storage.confirm_private()
    manifest = json.loads(storage.get(STATE, MIB))
    jobs = pending(manifest["days"], today)
    if not jobs:
        print("No remaining online supplements")
        return
    kind = "details" if initial else "extra-backfill"
    if storage.get(f"v1/budget/{kind}/{today}.json", 4096, missing=True) is not None:
        print("Daily supplement allowance already claimed")
        return
    if storage.get(f"v1/budget/{today}.json", 4096, missing=True) is None:
        raise ArchiveError("Regular batch must run first")
    if storage.put(f"v1/budget/{kind}/{today}.json", payload({"date": today})) not in (200, 201):
        raise ArchiveError("Budget already claimed")
    done = set()
    with TemporaryDirectory() as root, duckdb.connect(config={"threads": 1, "memory_limit": "512MB"}) as db:
        work = Path(root)
        for _, day, source in jobs:
            if (day not in done and len(done) >= MAX_DAYS) or budget.remaining < 2 * MIB or budget.queries < 20:
                break
            if initial and len(done) >= 4:
                break
            entry = manifest["days"][str(day)]
            name = source.table
            original = local_file(storage, work, entry["sources"][name])
            projection = extended(source, supplement=True)
            raw, path = work / "input.jsonl", work / "detail.parquet"
            with db_connect(os.environ["BILITATO_ARCHIVE_DSN"]) as connection:
                rows = extract(connection, budget, projection, day, raw)
            data = parquet(db, projection, raw, path, rows)
            missing, added = compare(db, original, str(path), source)
            if manifest["stored_bytes"] + len(data) > ARCHIVE_LIMIT:
                raise ArchiveError("Storage ceiling reached")
            checksum = digest(data)
            key = f"v2/details/{name}/{day}/{checksum}.parquet"
            storage.immutable(key, data, binary=True)
            entry.setdefault("details", {})[name] = {
                "key": key, "sha256": checksum, "bytes": len(data), "rows": rows,
                "missing_from_supplement": missing, "additional_rows": added,
            }
            manifest["stored_bytes"] += len(data)
            storage.publish(STATE, payload(manifest))
            if name == "usage_events" and str(day) in manifest["indexed_days"] and budget.remaining >= 2 * MIB:
                certify(db, storage, work, day, entry)
            done.add(day)
            print(f"Verified {day} {name} rows={rows} missing={missing} additional={added}")
    print(f"Charged {cap - budget.remaining} bytes, {queries - budget.queries} queries")


if __name__ == "__main__":
    try:
        run()
    except Exception as exc:
        sys.exit(f"Detail archive stopped ({type(exc).__name__})")
