"""Indexed, repeatable-read exports from the Bilitato telemetry schema."""

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Final
from zoneinfo import ZoneInfo

SHANGHAI: Final = ZoneInfo("Asia/Shanghai")
PAGE_ROWS: Final = 200
PAGE_BYTES: Final = 256 * 1024
DAY_ROWS: Final = 20_000
MIN_DAY: Final = date(2026, 3, 22)
DETAIL_START: Final = date(2026, 9, 14)


@dataclass(frozen=True, slots=True)
class Source:
    table: str
    key: tuple[str, ...]
    columns: tuple[tuple[str, str, str], ...]
    starts: date


def columns(names: str, kind: str = "VARCHAR") -> tuple[tuple[str, str, str], ...]:
    return tuple((name, kind, name) for name in names.split())


USER = ("user_key", "VARCHAR", "encode(sha256(convert_to(user_hash, 'UTF8')), 'hex')")
DIMS = columns("extension_version event_name feature_name status")
STAT_DIMS = columns("feature_name status error_code provider model extension_version")

SOURCES: Final = (
    Source("usage_events", ("created_at", "id"), (
        *columns("id"), *columns("created_at", "TIMESTAMPTZ"), USER,
        *columns("session_id"), *DIMS, *columns("error_code provider model"),
        *columns("duration_ms token_count", "BIGINT"),
        ("task_id", "VARCHAR", "nullif(metadata->>'task_id', '')"),
        ("strategy", "VARCHAR", "nullif(metadata->>'strategy', '')"),
        ("failure_class", "VARCHAR", "nullif(metadata->>'outcome_category', '')"),
    ), DETAIL_START),
    Source("usage_activity_daily",
           ("stat_date", "user_hash", "extension_version", "event_name", "feature_name", "status"), (
        *columns("stat_date", "DATE"), USER, *DIMS,
        *columns("direct_event_count raw_event_count event_count", "BIGINT"),
        *columns("first_seen_at last_seen_at", "TIMESTAMPTZ"),
    ), DETAIL_START),
    Source("usage_stats_daily",
           ("stat_date", "feature_name", "status", "error_code", "provider", "model", "extension_version", "bvid"), (
        *columns("stat_date", "DATE"), *STAT_DIMS,
        *columns("usage_count total_tokens total_duration_ms", "BIGINT"),
    ), MIN_DAY),
    Source("usage_daily_unique_users",
           ("stat_date", "feature_name", "status", "error_code", "provider", "model", "extension_version", "bvid", "user_hash"), (
        *columns("stat_date", "DATE"), USER, *STAT_DIMS, *columns("first_seen_at", "TIMESTAMPTZ"),
    ), MIN_DAY),
)


DETAIL_KEYS = (
    "recovery_attempts recovery_strategies recovered model_fallback_used model_fallback_models "
    "attempt_no summary_ok segments_ok trigger_error_code fallback_attempts from_model to_model "
    "fallback_models_tried event_schema_version active_page pref_mode component asr_provider "
    "prompt_mode stream install_source"
).split()


def extended(source: Source, *, supplement: bool = False) -> Source:
    if source.table == "usage_activity_daily":
        return source
    fields = source.columns + columns("bvid")
    if source.table == "usage_events":
        if supplement:
            fields = columns("id bvid")
        for key in DETAIL_KEYS:
            fields += ((key, "VARCHAR", f"(metadata->'{key}')::text"),)
    return Source(source.table, source.key, fields, source.starts)


def bounds(source: Source, day: date) -> tuple[date | datetime, date | datetime]:
    following = day + timedelta(days=1)
    if source.key[0] == "created_at":
        return datetime.combine(day, time.min, SHANGHAI), datetime.combine(following, time.min, SHANGHAI)
    return day, following


def page_sql(source: Source, after: bool) -> str:
    clock = source.key[0]
    keys = ", ".join(source.key)
    projected = ", ".join(f"{expression} AS {name}" for name, _, expression in source.columns)
    anchor = f"AND ({keys}) > ({', '.join('%s' for _ in source.key)})" if after else ""
    return f"""
        WITH page AS MATERIALIZED (
          SELECT {projected}, jsonb_build_array({keys}) AS cursor_key,
            row_number() OVER (ORDER BY {keys}) AS page_order
          FROM public.{source.table}
          WHERE {clock} >= %s AND {clock} < %s {anchor}
          ORDER BY {keys} LIMIT {PAGE_ROWS}
        ), encoded AS (
          SELECT coalesce(jsonb_agg(jsonb_strip_nulls(to_jsonb(page) - 'page_order') ORDER BY page_order)::text, '[]') AS body FROM page
        )
        SELECT CASE WHEN octet_length(body) <= {PAGE_BYTES} THEN body END FROM encoded
    """
