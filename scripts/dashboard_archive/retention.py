import re
from datetime import timedelta
from pathlib import Path

from archive import ArchiveError, DAY_ROWS, MIB, digest, local_file, payload
from source import SOURCES, extended


def fingerprint(rows):
    hashes = [digest(payload([None if v is None else str(v) for v in row])) for row in rows]
    return digest("".join(sorted(hashes)).encode())


def read_rows(db, storage, work, day, item, source, prefix):
    sha = item["sha256"]
    if (not re.fullmatch("[0-9a-f]{64}", sha) or not 0 <= item["rows"] <= DAY_ROWS
            or item["key"] != f"{prefix}/{source.table}/{day}/{sha}.parquet"):
        raise ArchiveError("Invalid retention partition")
    path = local_file(storage, work, item)
    if Path(path).stat().st_size != item["bytes"] or digest(Path(path).read_bytes()) != sha:
        raise ArchiveError("Retention checksum differs")
    fields = ", ".join(
        f"strftime({name} AT TIME ZONE 'UTC', '%Y-%m-%dT%H:%M:%S.%f')" if kind == "TIMESTAMPTZ" else name
        for name, kind, _ in source.columns
    )
    rows = db.execute(f"SELECT {fields} FROM read_parquet(?) LIMIT {DAY_ROWS + 1}", [path]).fetchall()
    if len(rows) != item["rows"]:
        raise ArchiveError("Retention row count differs")
    return rows


def certify(db, storage, work, day, entry):
    events, daily = SOURCES[:2]
    base, activity = (entry["sources"][s.table] for s in (events, daily))
    inline = entry.get("detail_version") == 2
    extra = entry.get("details", {}).get(events.table)
    if entry["detail_may_be_pruned"] or (not inline and (
        not extra or extra["missing_from_supplement"] or extra["additional_rows"]
    )):
        return False
    rows = read_rows(db, storage, work, day, base, extended(events) if inline else events, "v1/parquet")
    active = read_rows(db, storage, work, day, activity, daily, "v1/parquet")
    if len({r[0] for r in rows}) != len(rows) or any(str(r[0]) != str(day) for r in active):
        raise ArchiveError("Invalid retention keys")
    suffix = "inline"
    if not inline:
        more = read_rows(db, storage, work, day, extra, extended(events, supplement=True), "v2/details")
        by_id = {r[0]: r[1:] for r in more}
        if len(rows) != len(more) or set(by_id) != {r[0] for r in rows}:
            raise ArchiveError("Supplement does not match event IDs")
        rows = [r + by_id[r[0]] for r in rows]
        suffix = extra["sha256"]
    event_index = [c[0] for c in events.columns].index("event_name")
    details = [r for r in rows if r[event_index] not in ("extension_started", "feature_viewed")]
    key = "/".join(["v3/verified", str(day), base["sha256"], activity["sha256"], suffix,
                    fingerprint(rows), fingerprint(details), fingerprint(active)])
    storage.immutable(key, payload({"date": day, "events": len(rows), "activity": len(active)}))
    return True


def certify_days(db, storage, work, manifest, today):
    for key, entry in sorted(manifest["days"].items()):
        extra = entry.get("details", {}).get("usage_events")
        if extra and (extra["missing_from_supplement"] or extra["additional_rows"]):
            print(f"::warning::Retention held for {key}: missing={extra['missing_from_supplement']} "
                  f"additional={extra['additional_rows']}")
    for age in (7, 30, 8, 31):
        day = today - timedelta(days=age)
        entry = manifest["days"].get(str(day))
        if entry is None or str(day) not in manifest["indexed_days"]:
            continue
        if storage.budget.remaining < 3 * MIB:
            break
        if certify(db, storage, work, day, entry):
            print(f"Verified retention files for {day}")
        else:
            print(f"Retention held: incomplete archive for {day}")
