"""Export verified Parquet partitions and publish an aggregate-only shadow snapshot."""

from contextlib import closing
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
from http.client import HTTPSConnection, HTTPException
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from typing import Final

import duckdb
import psycopg
from psycopg.conninfo import conninfo_to_dict

from source import DAY_ROWS, DETAIL_START, MIN_DAY, PAGE_BYTES, PAGE_ROWS, SHANGHAI, SOURCES, Source, bounds, extended, page_sql

PROJECT: Final = "qdksdauixnbgrgkilgac"
BUCKET: Final = "bilitato-dashboard-archive"
STATE: Final = "v1/manifest.json"
MIB: Final = 1024 * 1024
MAX_BYTES: Final = 48 * MIB
MAX_OBJECT: Final = 5 * MIB
ARCHIVE_LIMIT: Final = 192 * MIB
ARCHIVE_REQUESTS: Final = 420
MAX_DAYS: Final = 14
EXTRA_BACKFILL_BYTES: Final = 64 * MIB
EXTRA_BACKFILL_REQUESTS: Final = 600
STANDARD_INPUT_DAYS: Final = 31
HISTORY_DAYS: Final = 90
STANDARD_RESERVE: Final = 16 * MIB


class ArchiveError(RuntimeError):
    """An operational failure whose message can be shown in the workflow log."""


@dataclass(slots=True)
class Budget:
    remaining: int = MAX_BYTES
    queries: int = ARCHIVE_REQUESTS

    def charge(self, size: int) -> None:
        if size > self.remaining:
            raise ArchiveError("Daily traffic budget exhausted")
        self.remaining -= size

    def query(self, allowance: int) -> None:
        if self.queries == 0:
            raise ArchiveError("Daily query budget exhausted")
        self.queries -= 1
        self.charge(allowance)


class Storage:
    def __init__(self, secret: str, budget: Budget) -> None:
        self.secret = secret
        self.budget = budget

    def request(self, method: str, path: str, *, data: bytes | None = None,
                limit: int, content_type: str = "application/json",
                upsert: bool = False, mirror: bool = False) -> tuple[int, bytes]:
        self.budget.charge((len(data) if data else 0) + limit + 2048)
        headers = {"apikey": self.secret, "Content-Type": content_type,
                   "x-upsert": str(upsert).lower(), "Cache-Control": "no-cache"}
        endpoint = "/storage/v1/"
        if mirror:
            endpoint = "/rest/v1/"
            headers["Prefer"] = "resolution=merge-duplicates,return=representation"
        if not self.secret.startswith("sb_secret_"):
            headers["Authorization"] = f"Bearer {self.secret}"
        with closing(HTTPSConnection(f"{PROJECT}.supabase.co", timeout=20)) as connection:
            connection.request(method, f"{endpoint}{path}", body=data, headers=headers)
            with connection.getresponse() as response:
                body = response.read(limit + 1)
                if len(body) > limit:
                    raise ArchiveError("Storage response exceeded its limit")
                self.budget.remaining += limit - len(body)
                return response.status, body

    def confirm_private(self) -> None:
        status, body = self.request("GET", f"bucket/{BUCKET}", limit=4096)
        if status != 200 or json.loads(body).get("public") is not False:
            raise ArchiveError("Archive bucket missing or not private")

    def get(self, path: str, limit: int, *, missing: bool = False) -> bytes | None:
        status, body = self.request("GET", f"object/authenticated/{BUCKET}/{path}", limit=limit)
        if status == 200:
            return body
        if missing and (status == 404 or (
            status == 400 and str(json.loads(body).get("statusCode")) == "404"
        )):
            return None
        raise ArchiveError(f"Storage download failed (HTTP {status})")

    def put(self, path: str, body: bytes, *, upsert: bool = False,
            binary: bool = False) -> int:
        if len(body) > MAX_OBJECT:
            raise ArchiveError("Object exceeds 5 MiB")
        status, _ = self.request("POST", f"object/{BUCKET}/{path}", data=body, limit=4096,
                                 content_type="application/octet-stream" if binary else "application/json",
                                 upsert=upsert)
        return status

    def immutable(self, path: str, body: bytes, *, binary: bool = False) -> None:
        if self.put(path, body, binary=binary) not in (200, 201, 400, 409):
            raise ArchiveError("Immutable upload failed")
        if self.get(path, max(len(body), 4096)) != body:
            raise ArchiveError("Uploaded object differs from local bytes")

    def publish(self, path: str, body: bytes) -> None:
        if self.put(path, body, upsert=True) not in (200, 201):
            raise ArchiveError("Could not update Storage pointer")


def db_connect(dsn: str) -> psycopg.Connection:
    settings = conninfo_to_dict(dsn)
    host = settings.get("host", "")
    if (host != f"db.{PROJECT}.supabase.co" and not host.endswith(".pooler.supabase.com")) or (
        settings.get("user") not in ("bilitato_dashboard_archive", f"bilitato_dashboard_archive.{PROJECT}")
    ) or (host.endswith(".pooler.supabase.com") and settings.get("user") != f"bilitato_dashboard_archive.{PROJECT}"):
        raise ArchiveError("Expected the dedicated read-only archive login for this project")
    connection = psycopg.connect(dsn, connect_timeout=10, sslmode="verify-full",
                                  sslrootcert=os.environ["BILITATO_DB_CA"],
                                  options="-c statement_timeout=5000 -c idle_in_transaction_session_timeout=15000",
                                  prepare_threshold=None)
    connection.read_only = True
    connection.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
    return connection


def extract(connection: psycopg.Connection, budget: Budget, source: Source, day: date,
            ndjson: Path) -> int:
    window = bounds(source, day)
    time_key = source.key[0]
    budget.query(2048)
    counted = connection.execute(
        f"SELECT count(*) FROM (SELECT 1 FROM public.{source.table} "
        f"WHERE {time_key} >= %s AND {time_key} < %s LIMIT {DAY_ROWS + 1}) AS bounded",
        window,
    ).fetchone()
    if counted is None or not 0 <= counted[0] <= DAY_ROWS:
        raise ArchiveError("Source day exceeds its row cap")
    expected = counted[0]
    after = []
    written = 0
    with ndjson.open("w", encoding="utf-8", newline="\n") as stream:
        while written < expected:
            budget.query(PAGE_BYTES + 4096)
            row = connection.execute(page_sql(source, bool(after)), [*window, *after]).fetchone()
            if row is None or row[0] is None:
                raise ArchiveError("Source page exceeds its byte cap")
            budget.remaining += PAGE_BYTES - len(row[0].encode("utf-8"))
            records = json.loads(row[0])
            if not 0 < len(records) <= min(PAGE_ROWS, expected - written):
                raise ArchiveError("Source pagination failed its count check")
            for record in records:
                after = record.pop("cursor_key")
                stream.write(json.dumps(record, ensure_ascii=False) + "\n")
            written += len(records)
    return written


def table_definition(source: Source) -> str:
    return ", ".join(f"{name} {kind}" for name, kind, _ in source.columns)


def parquet(db: duckdb.DuckDBPyConnection, source: Source, ndjson: Path,
            dest: Path, expected: int) -> bytes:
    db.execute(f"CREATE OR REPLACE TEMP TABLE partition_data ({table_definition(source)})")
    if expected:
        types = {name: kind for name, kind, _ in source.columns}
        db.execute("INSERT INTO partition_data SELECT * FROM read_json(?, columns=?)", [str(ndjson), types])
    db.table("partition_data").write_parquet(str(dest), compression="zstd")
    check = db.execute("""
      SELECT (SELECT count(*) FROM read_parquet(?)), count(*) FROM (
        (SELECT * FROM partition_data EXCEPT ALL SELECT * FROM read_parquet(?))
        UNION ALL
        (SELECT * FROM read_parquet(?) EXCEPT ALL SELECT * FROM partition_data)
      ) AS differences
    """, [str(dest)] * 3).fetchone()
    if check != (expected, 0):
        raise ArchiveError("Parquet rows did not match the source partition")
    return dest.read_bytes()


def payload(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str).encode()


def digest(data: bytes) -> str:
    return sha256(data).hexdigest()


def dates(start: date, end: date) -> list[date]:
    return [start + timedelta(days=n) for n in range((end - start).days + 1)]


def partition_plan(today: date, archived: dict) -> list[date]:
    last = today - timedelta(days=1)
    # Cron can delete yesterday's cutoff day at 02:30 Shanghai time. Include both sides
    # of the cutoff in case GitHub starts late or the previous run was missed.
    days = priority_dates(today)
    days += dates(last - timedelta(days=STANDARD_INPUT_DAYS - 1), last)[::-1]
    days += older_snapshot_dates(last)
    days += dates(MIN_DAY, last)
    return [day for day in dict.fromkeys(days) if day >= MIN_DAY and str(day) not in archived][:MAX_DAYS]


def priority_dates(today: date) -> list[date]:
    return [today - timedelta(days=n) for n in (1, 2, 8, 7, 31, 30)]


def older_snapshot_dates(end: date) -> list[date]:
    """Additional partitions needed for the 90-day report."""
    return dates(end - timedelta(days=HISTORY_DAYS - 1), end - timedelta(days=STANDARD_INPUT_DAYS))


def backfill_dates(value: str, end: date) -> list[date]:
    if not value:
        return []
    try:
        first, last = (date.fromisoformat(day) for day in value.split(":"))
    except ValueError as exc:
        raise ArchiveError("Backfill range must use YYYY-MM-DD:YYYY-MM-DD") from exc
    if not (DETAIL_START <= first <= last <= end) or (last - first).days >= 30:
        raise ArchiveError("Backfill range must contain up to 30 eligible historical dates")
    return dates(first, last)


def extra_backfill_plan(end: date, archived: dict, target: list[date] | None = None) -> list[date]:
    """Select up to two weeks of gaps in the configured range or primary window."""
    if target is not None:
        return [day for day in target if str(day) not in archived][:MAX_DAYS]
    window = dates(end - timedelta(days=STANDARD_INPUT_DAYS - 1), end)
    return [day for day in reversed(window) if day >= DETAIL_START and str(day) not in archived][:MAX_DAYS]


def snapshot_inputs(end: date, window_days: int, archived: dict) -> list[dict]:
    """Return consecutive, verified source partitions, or an empty list while backfill is pending."""
    start = end - timedelta(days=max(window_days, STANDARD_INPUT_DAYS) - 1)
    expected = {source.table for source in SOURCES}
    entries = []
    for day in dates(start, end):
        entry = archived.get(str(day))
        if entry is None or not expected.issubset(entry["sources"]):
            return []
        if window_days == HISTORY_DAYS and entry["detail_may_be_pruned"]:
            return []
        entries.append(entry)
    return entries


def extra_history_download_budget(end: date, archived: dict) -> int:
    """Estimate added Storage reads once the 90-day window has its older partitions."""
    additional = [archived.get(str(day)) for day in older_snapshot_dates(end)]
    if any(entry is None or entry["detail_may_be_pruned"] for entry in additional):
        return 0
    # Each GET reserves at least 4 KiB plus overhead until its response arrives.
    return sum(max(item["bytes"], 4096) + 2048 for entry in additional
               for item in entry["sources"].values()) + 2 * MIB


def archive_day(db: duckdb.DuckDBPyConnection, storage: Storage, dsn: str, work: Path,
                day: date, remaining_storage: int) -> dict:
    local = []
    now = datetime.now(timezone.utc)
    with db_connect(dsn) as connection:
        for source in map(extended, SOURCES):
            if day < source.starts:
                continue
            ndjson = work / f"{source.table}.jsonl"
            rows = extract(connection, storage.budget, source, day, ndjson)
            local.append((source, rows, ndjson))
    entries = {}
    for source, rows, ndjson in local:
        path = work / f"{day}-{source.table}.parquet"
        data = parquet(db, source, ndjson, path, rows)
        ndjson.unlink()
        checksum = digest(data)
        key = f"v1/parquet/{source.table}/{day}/{checksum}.parquet"
        remaining_storage -= len(data)
        if remaining_storage < 0:
            raise ArchiveError("Archive reached its configured storage ceiling")
        storage.immutable(key, data, binary=True)
        (work / f"{checksum}.parquet").write_bytes(data)
        entries[source.table] = {"key": key, "sha256": checksum, "bytes": len(data), "rows": rows}
    local_now = now.astimezone(SHANGHAI)
    prune_date = local_now.date() - timedelta(days=(local_now.hour, local_now.minute) < (2, 30))
    age = (prune_date - day).days
    return {"captured_at": now.isoformat(), "detail_version": 2, "startup_and_exposure_may_be_pruned": age > 7,
            "detail_may_be_pruned": age > 30, "sources": entries}


def local_file(storage: Storage, work: Path, entry: dict) -> str:
    path = work / f"{entry['sha256']}.parquet"
    if not path.exists():
        body = storage.get(entry["key"], max(entry["bytes"], 4096))
        if body is None or len(body) != entry["bytes"] or digest(body) != entry["sha256"]:
            raise ArchiveError("Archived Parquet failed verification")
        path.write_bytes(body)
    return str(path)


def consume(db: duckdb.DuckDBPyConnection, storage: Storage, work: Path, entries: list[dict],
            source: Source) -> None:
    files = [local_file(storage, work, entry) for entry in entries]
    db.execute(f"CREATE OR REPLACE TEMP TABLE {source.table} ({table_definition(source)})")
    if files:
        fields = ", ".join(name for name, _, _ in source.columns)
        db.execute(f"INSERT INTO {source.table} SELECT {fields} FROM read_parquet(?, union_by_name=true)", [files])


def update_users(db: duckdb.DuckDBPyConnection, storage: Storage, work: Path,
                 manifest: dict) -> None:
    pending = [day["sources"] for key, day in manifest["days"].items() if key not in manifest["indexed_days"]]
    if not pending:
        return
    for source in SOURCES:
        if source.table != "usage_stats_daily":
            consume(db, storage, work, [day[source.table] for day in pending if source.table in day], source)
    db.execute("CREATE OR REPLACE TEMP TABLE previous_users (user_key VARCHAR, first_day DATE, install_day DATE)")
    if manifest["users"]:
        db.execute("INSERT INTO previous_users SELECT * FROM read_parquet(?)",
                   [local_file(storage, work, manifest["users"])])
    path = work / "users.parquet"
    db.sql("""
      SELECT user_key, min(first_day) AS first_day, min(install_day) AS install_day FROM (
        SELECT * FROM previous_users
        UNION ALL SELECT user_key, stat_date, NULL FROM usage_activity_daily
        UNION ALL SELECT user_key, stat_date, NULL FROM usage_daily_unique_users
        UNION ALL SELECT user_key, timezone('Asia/Shanghai', created_at)::date,
          CASE WHEN event_name = 'extension_installed' THEN timezone('Asia/Shanghai', created_at)::date END
          FROM usage_events
      ) GROUP BY user_key ORDER BY user_key
    """).write_parquet(str(path), compression="zstd")
    data = path.read_bytes()
    checksum = digest(data)
    users = manifest["users"]
    if users is None or users["sha256"] != checksum:
        slot = 1 - users["slot"] if users else 0
        key = f"v1/users/slot-{slot}.parquet"
        sizes = manifest.setdefault("registry_slots", [0, 0])
        manifest["stored_bytes"] += len(data) - sizes[slot]
        sizes[slot] = len(data)
        if manifest["stored_bytes"] > ARCHIVE_LIMIT:
            raise ArchiveError("Archive reached its configured storage ceiling")
        if storage.put(key, data, upsert=True, binary=True) not in (200, 201) or (
            storage.get(key, max(len(data), 4096)) != data
        ):
            raise ArchiveError("User registry upload failed verification")
        manifest["users"] = {"key": key, "sha256": checksum, "bytes": len(data), "slot": slot}
    manifest["indexed_days"] = sorted(manifest["days"])
    storage.publish(STATE, payload(manifest))


def require_rollup(dsn: str, budget: Budget, end: date) -> None:
    budget.query(2048)
    with db_connect(dsn) as connection:
        ready = connection.execute("SELECT private.dashboard_rollup_ready(%s::date)", (end,)).fetchone()
    if not ready or ready[0] is not True:
        raise ArchiveError("Daily rollup not confirmed; no budget claimed or partitions published")


def run() -> None:
    today = datetime.now(SHANGHAI).date()
    if os.environ.get("BILITATO_RECOVER_SNAPSHOTS") == "true":
        end = today - timedelta(days=1)
        run_batch(today, extra_backfill=True, target=dates(end - timedelta(days=HISTORY_DAYS - 1), end),
                  recover_snapshots=True)
        return
    extra_backfill = os.environ.get("BILITATO_EXTRA_BACKFILL") == "true"
    target = backfill_dates(os.environ.get("BILITATO_ARCHIVE_BACKFILL_RANGE", ""), today - timedelta(days=1))
    pending = run_batch(today, extra_backfill=extra_backfill, target=target or None)
    if pending and not extra_backfill:
        run_batch(today, extra_backfill=True, target=target)
    if pending is not None and os.environ.get("GITHUB_EVENT_NAME") == "schedule":
        from details import run as supplement
        try:
            supplement()
        except Exception as exc:
            raise ArchiveError(f"Detail archive stopped ({type(exc).__name__})") from None


def run_batch(today: date, *, extra_backfill: bool, target: list[date] | None,
              recover_snapshots: bool = False) -> bool | None:
    bytes_cap = EXTRA_BACKFILL_BYTES if extra_backfill else MAX_BYTES
    query_cap = EXTRA_BACKFILL_REQUESTS if extra_backfill else ARCHIVE_REQUESTS
    storage = Storage(os.environ["BILITATO_STORAGE_KEY"], Budget(bytes_cap, query_cap))
    dsn = os.environ["BILITATO_ARCHIVE_DSN"]
    storage.confirm_private()
    daily_claim = f"v1/budget/{today}.json"
    end = today - timedelta(days=1)
    if not extra_backfill and os.environ.get("GITHUB_EVENT_NAME") == "schedule":
        if storage.get(daily_claim, 4096, missing=True) is not None:
            print("Daily archive already claimed; skipping scheduled duplicate")
            return None
    require_rollup(dsn, storage.budget, end)
    claim = daily_claim
    if extra_backfill:
        if storage.get(daily_claim, 4096, missing=True) is None:
            raise ArchiveError("The regular archive must run before the extra backfill")
        claim = f"v1/budget/extra-backfill/{today}.json"
    status = storage.put(claim, payload({"date": today}))
    if status not in (200, 201):
        raise ArchiveError(f"Daily claim unavailable (HTTP {status}); no source reads attempted")
    state = storage.get(STATE, MIB, missing=True)
    manifest = json.loads(state) if state is not None else {
        "days": {}, "indexed_days": [], "users": None, "stored_bytes": 0,
    }
    config = {"threads": 1, "memory_limit": "512MB"}
    with TemporaryDirectory() as directory, duckdb.connect(config=config) as db:
        db.execute("SET TimeZone='UTC'")
        work = Path(directory)
        priority = set(priority_dates(today))
        plan = (extra_backfill_plan(end, manifest["days"], target) if extra_backfill
                else partition_plan(today, manifest["days"]))
        for day in plan:
            # Protect near-expiry exports, then reserve room for rolling snapshots.
            reserve = MIB if extra_backfill and not recover_snapshots else STANDARD_RESERVE
            if not extra_backfill and day not in priority:
                extra = extra_history_download_budget(end, manifest["days"])
                if extra + reserve < MAX_BYTES:
                    reserve += extra
            if storage.budget.remaining < reserve or storage.budget.queries < 35:
                break
            entry = archive_day(db, storage, dsn, work, day, ARCHIVE_LIMIT - manifest["stored_bytes"])
            if day == end and any(not entry["sources"][name]["rows"]
                                  for name in ("usage_events", "usage_activity_daily")):
                raise ArchiveError("Yesterday lacks event or activity rows; previous snapshots preserved")
            manifest["days"][str(day)] = entry
            manifest["stored_bytes"] += sum(item["bytes"] for item in entry["sources"].values())
            storage.publish(STATE, payload(manifest))
            print(f"Verified archive partition {day}")
        if not extra_backfill or recover_snapshots:
            update_users(db, storage, work, manifest)
            from retention import certify_days
            certify_days(db, storage, work, manifest, today)
            publish_snapshots(db, storage, dsn, work, manifest, end)
        used = (bytes_cap - storage.budget.remaining) / MIB
        print(f"Charged {used:.2f} MiB and {query_cap - storage.budget.queries} database queries")
        if extra_backfill and any(str(day) not in manifest["days"] for day in plan):
            raise ArchiveError("Extra backfill reached its budget; verified dates were preserved")
        pending = sum(str(day) not in manifest["days"] for day in target or [])
        if target:
            print(f"Configured backfill has {pending} of {len(target)} dates remaining")
        return pending > 0


def publish_snapshots(db: duckdb.DuckDBPyConnection, storage: Storage, dsn: str,
                      work: Path, manifest: dict, end: date) -> None:
    archived = manifest["days"]
    standard = snapshot_inputs(end, 30, archived)
    if not standard or manifest["users"] is None:
        print("Backfill in progress; shadow snapshot was preserved")
        return
    db.execute("CREATE TEMP TABLE users AS SELECT * FROM read_parquet(?)",
               [local_file(storage, work, manifest["users"])])
    for source in SOURCES:
        consume(db, storage, work, [entry["sources"][source.table] for entry in standard], source)
    publish_window(db, storage, dsn, manifest, end, 30, standard, "v1/shadow/latest.json")
    publish_window(db, storage, dsn, manifest, end, 7, standard, "v1/shadow/7d/latest.json")

    history = snapshot_inputs(end, HISTORY_DAYS, archived)
    if not history:
        print("90-day shadow snapshot pending complete detail coverage")
        publish_report(db, storage, dsn, work, end, 30)
        return
    if storage.budget.remaining < extra_history_download_budget(end, archived) or storage.budget.queries == 0:
        print("90-day shadow snapshot deferred within the daily budget")
        publish_report(db, storage, dsn, work, end, 30)
        return
    for source in SOURCES:
        consume(db, storage, work, [entry["sources"][source.table] for entry in history], source)
    publish_window(db, storage, dsn, manifest, end, HISTORY_DAYS, history, "v1/shadow/90d/latest.json")
    publish_report(db, storage, dsn, work, end, HISTORY_DAYS)


def publish_report(db, storage, dsn, work, end, days):
    from daily_report import publish
    try:
        publish(db, storage, dsn, work, end, days, sys.modules[__name__])
    except Exception as exc:
        # Preserve successful dashboard publication and allow the remaining archive jobs.
        print(f"::warning::Daily report unavailable ({type(exc).__name__}); check report date")


def publish_window(db: duckdb.DuckDBPyConnection, storage: Storage, dsn: str, manifest: dict,
                   end: date, window_days: int, entries: list[dict], latest_key: str) -> None:
    from snapshot import compare_legacy, snapshot

    result = snapshot(db, end, window_days)
    result["coverage"] = {
        "archived_days": len(manifest["days"]),
        "missing_days_from_source_baseline": len(dates(MIN_DAY, end)) - len(manifest["days"]),
        "first_source_day": str(min(manifest["days"])),
        "recent_source_days": [str(end - timedelta(days=len(entries) - 1)), str(end)],
        "startup_exposure_prune_risk_days": sum(day["startup_and_exposure_may_be_pruned"] for day in entries),
        "detail_prune_risk_days": sum(day["detail_may_be_pruned"] for day in entries),
    }
    storage.budget.query(PAGE_BYTES + 4096)
    with db_connect(dsn) as connection:
        report = compare_legacy(connection, result, storage.budget)
    result["legacy_comparison"] = report
    # Older clients read this field directly. Compare the original formula before replacing it.
    result["legacy_activity_trend"] = result["website"]["views"][0]["trend"]
    body = payload(result)
    if manifest["stored_bytes"] + len(body) > ARCHIVE_LIMIT:
        raise ArchiveError("Archive reached its configured storage ceiling")
    storage.immutable(f"v1/shadow/{end}/{digest(body)}.json", body)
    manifest["stored_bytes"] += len(body)
    storage.publish(STATE, payload(manifest))
    if report["status"] != "pass":
        raise ArchiveError(f"{window_days}-day legacy reconciliation failed; previous pointer preserved")
    storage.publish(latest_key, body)
    print(f"Published reconciled private {window_days}-day shadow snapshot for {end}")


if __name__ == "__main__":
    try:
        run()
    except ArchiveError as exc:
        sys.exit(str(exc))
    except (OSError, HTTPException, psycopg.Error, duckdb.Error, KeyError, TypeError, ValueError) as exc:
        # Exception detail can contain connection strings or telemetry values.
        sys.exit(f"Dashboard archive failed ({type(exc).__name__}); previous snapshot preserved")
