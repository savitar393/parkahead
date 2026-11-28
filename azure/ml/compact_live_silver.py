"""Lightweight incremental daily lakehouse compactor (zero Synapse Spark wakeup).

Compacts 5-minute live event JSONs under `silver/availability_events/date_sgt=YYYY-MM-DD/`
into clean, deduplicated hourly Snappy Parquet files under
`gold/live_incremental/date_sgt=YYYY-MM-DD/hourly.parquet`.

Can run standalone (`python compact_live_silver.py`) or automatically inside Azure ML
training jobs (`train_compare.py --compact-live`) using Managed Identity.
"""

from __future__ import annotations

import argparse
import io
import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any

import pandas as pd

SGT = timezone(timedelta(hours=8))
DATE_PART_RE = re.compile(r"availability_events/date_sgt=(\d{4}-\d{2}-\d{2})/.+\.json$")
LIVE_INCREMENTAL_PREFIX = "live_incremental"
LIVE_INCREMENTAL_MANIFEST = f"{LIVE_INCREMENTAL_PREFIX}/manifest.json"


def _floor_hour_utc(iso_str: str) -> datetime | None:
    try:
        dt = datetime.fromisoformat(iso_str)
    except ValueError:
        return None
    if dt.utcoffset() is None:
        dt = dt.replace(tzinfo=timezone.utc)
    dt_sgt = dt.astimezone(SGT).replace(minute=0, second=0, microsecond=0)
    return dt_sgt.astimezone(timezone.utc)


def compact_day_records(event_docs: list[dict[str, Any]]) -> pd.DataFrame:
    """Deduplicate live Silver event documents for one SGT date into exact hourly rows.

    Keeps the latest valid observation per `(carpark_number, hour_slot)` matching the
    Gold Parquet column contract (`hour_slot` UTC datetime, `carpark_number`, `total_lots`,
    `lots_available`, `occupancy_rate`).
    """
    best_by_key: dict[tuple[str, datetime], tuple[str, int, int]] = {}
    for doc in event_docs:
        for rec in doc.get("records") or []:
            if rec.get("lot_type", "C") != "C":
                continue
            cp = str(rec.get("carpark_number") or "").strip().upper()
            ev_time = str(rec.get("event_time_utc") or "")
            if not cp or not ev_time:
                continue
            slot_utc = _floor_hour_utc(ev_time)
            if slot_utc is None:
                continue
            try:
                total = int(rec["total_lots"])
                avail = int(rec["lots_available"])
            except (KeyError, TypeError, ValueError):
                continue
            if total <= 0 or not (0 <= avail <= total):
                continue
            key = (cp, slot_utc)
            prev = best_by_key.get(key)
            if prev is None or ev_time >= prev[0]:
                best_by_key[key] = (ev_time, total, avail)

    if not best_by_key:
        return pd.DataFrame(
            columns=["hour_slot", "carpark_number", "total_lots", "lots_available", "occupancy_rate"]
        )

    rows = [
        {
            "hour_slot": slot_utc,
            "carpark_number": cp,
            "total_lots": total,
            "lots_available": avail,
            "occupancy_rate": round(1.0 - (avail / total), 6),
        }
        for (cp, slot_utc), (_, total, avail) in best_by_key.items()
    ]
    df = pd.DataFrame(rows)
    df["hour_slot"] = pd.to_datetime(df["hour_slot"], utc=True)
    df["total_lots"] = df["total_lots"].astype("int32")
    df["lots_available"] = df["lots_available"].astype("int32")
    df["occupancy_rate"] = df["occupancy_rate"].astype("float64")
    return df.sort_values(["hour_slot", "carpark_number"]).reset_index(drop=True)


def compact_live_silver_to_parquet(
    silver_container,
    gold_container,
    *,
    force: bool = False,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Incrementally compact `silver/availability_events/` dates into `gold/live_incremental/`."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    from azure.storage.blob import ContentSettings

    now = now_utc or datetime.now(timezone.utc)
    today_sgt = now.astimezone(SGT).date()
    refresh_dates = {today_sgt.isoformat(), (today_sgt - timedelta(days=1)).isoformat()}

    blobs_by_date: dict[str, list[str]] = {}
    for blob in silver_container.list_blobs(name_starts_with="availability_events/date_sgt="):
        m = DATE_PART_RE.fullmatch(blob.name)
        if m:
            blobs_by_date.setdefault(m.group(1), []).append(blob.name)

    existing_parquet_dates: set[str] = set()
    for blob in gold_container.list_blobs(name_starts_with=f"{LIVE_INCREMENTAL_PREFIX}/date_sgt="):
        if blob.name.endswith("/hourly.parquet"):
            part = blob.name.split("date_sgt=", 1)[1].split("/", 1)[0]
            existing_parquet_dates.add(part)

    compacted_dates: list[str] = []
    skipped_dates: list[str] = []
    total_rows_written = 0
    parquet_ct = ContentSettings(content_type="application/octet-stream")
    json_ct = ContentSettings(content_type="application/json")

    for day_str in sorted(blobs_by_date):
        if not force and day_str in existing_parquet_dates and day_str not in refresh_dates:
            skipped_dates.append(day_str)
            continue

        docs: list[dict[str, Any]] = []
        for bname in sorted(blobs_by_date[day_str]):
            try:
                raw = silver_container.get_blob_client(bname).download_blob().readall()
                docs.append(json.loads(raw))
            except Exception:
                continue

        df = compact_day_records(docs)
        if df.empty:
            continue

        buf = io.BytesIO()
        table = pa.Table.from_pandas(df, preserve_index=False)
        pq.write_table(table, buf, compression="snappy")
        out_blob = f"{LIVE_INCREMENTAL_PREFIX}/date_sgt={day_str}/hourly.parquet"
        gold_container.get_blob_client(out_blob).upload_blob(
            buf.getvalue(), overwrite=True, content_settings=parquet_ct
        )
        compacted_dates.append(day_str)
        total_rows_written += len(df)

    all_dates = sorted(set(existing_parquet_dates) | set(compacted_dates))
    summary = {
        "schema_version": 1,
        "compacted_at_utc": now.isoformat(timespec="seconds"),
        "available_dates_sgt": all_dates,
        "compacted_dates_this_run": compacted_dates,
        "skipped_existing_dates": skipped_dates,
        "rows_written_this_run": total_rows_written,
        "total_date_partitions": len(all_dates),
    }
    gold_container.get_blob_client(LIVE_INCREMENTAL_MANIFEST).upload_blob(
        json.dumps(summary, indent=2, sort_keys=True).encode("utf-8"),
        overwrite=True,
        content_settings=json_ct,
    )
    return summary


def main() -> None:
    from azure.identity import DefaultAzureCredential
    from azure.storage.blob import ContainerClient

    parser = argparse.ArgumentParser()
    parser.add_argument("--storage-account-url", default="https://sthdbparking.blob.core.windows.net")
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    cred = DefaultAzureCredential()
    silver = ContainerClient(account_url=args.storage_account_url, container_name="silver", credential=cred)
    gold = ContainerClient(account_url=args.storage_account_url, container_name="gold", credential=cred)
    res = compact_live_silver_to_parquet(silver, gold, force=args.force)
    print(json.dumps(res, indent=2))


if __name__ == "__main__":
    main()
