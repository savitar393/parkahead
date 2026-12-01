"""Fetch and cache Singapore NEA hourly island-wide rainfall from data.gov.sg into ADLS Gen2.

Aggregates 5-minute NEA rainfall station readings into exact SGT hourly slots
(`gold/external/nea_rainfall_hourly.json`) so Azure ML training and live Azure Functions
inference share the exact same causal rainfall features.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.request import Request, urlopen

SGT = timezone(timedelta(hours=8))
RAINFALL_URL = "https://api.data.gov.sg/v1/environment/rainfall"


def fetch_day_hourly_rainfall(day_str: str) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, float]]]:
    """Return ({hour_slot_sgt_iso: {... 'station_mm': {sid: mm}}}, {sid: {'lat': ..., 'lon': ...}})."""
    url = f"{RAINFALL_URL}?date={day_str}"
    req = Request(url, headers={"Accept": "application/json", "User-Agent": "HDBParkingLot/3.0"})
    raw = None
    for attempt in range(3):
        try:
            with urlopen(req, timeout=25) as resp:
                raw = json.loads(resp.read())
            break
        except Exception:
            if attempt == 2:
                return {}, {}
            time.sleep(1.0 * (attempt + 1))

    if not isinstance(raw, dict):
        return {}, {}

    stations_meta: dict[str, dict[str, float]] = {}
    for st in (raw.get("metadata") or {}).get("stations") or []:
        sid = st.get("id")
        loc = st.get("location") or {}
        lat = loc.get("latitude")
        lon = loc.get("longitude")
        if sid is not None and lat is not None and lon is not None:
            try:
                stations_meta[str(sid)] = {
                    "lat": round(float(lat), 5),
                    "lon": round(float(lon), 5),
                }
            except (TypeError, ValueError):
                pass

    # Accumulate per SGT hour: sum of station readings across 5-min ticks -> hourly mm per station
    hour_station_totals: dict[str, dict[str, float]] = {}
    hour_tick_counts: dict[str, int] = {}

    for item in raw.get("items") or []:
        ts_str = item.get("timestamp")
        if not isinstance(ts_str, str) or "T" not in ts_str:
            continue
        try:
            dt = datetime.fromisoformat(ts_str)
            if dt.utcoffset() is None:
                dt = dt.replace(tzinfo=SGT)
            slot_key = dt.astimezone(SGT).replace(minute=0, second=0, microsecond=0).isoformat(timespec="seconds")
        except ValueError:
            continue

        readings = item.get("readings") or []
        if not readings:
            continue
        bucket = hour_station_totals.setdefault(slot_key, {})
        hour_tick_counts[slot_key] = hour_tick_counts.get(slot_key, 0) + 1
        for rd in readings:
            sid = rd.get("station_id")
            val = rd.get("value")
            if sid is None or val is None:
                continue
            try:
                fval = float(val)
            except (TypeError, ValueError):
                continue
            if fval < 0 or fval > 300:
                continue
            bucket[str(sid)] = bucket.get(str(sid), 0.0) + fval

    out: dict[str, dict[str, Any]] = {}
    for skey, st_map in hour_station_totals.items():
        if not st_map:
            continue
        vals = list(st_map.values())
        mean_mm = sum(vals) / len(vals)
        max_mm = max(vals)
        raining_stations = sum(1 for v in vals if v >= 0.2)
        is_raining = 1 if (mean_mm >= 0.2 or max_mm >= 1.0) else 0
        # Keep compact nonzero per-station hourly mm (stations not listed recorded 0.0 mm)
        nonzero_mm = {sid: round(mm, 2) for sid, mm in st_map.items() if mm > 0.0}
        out[skey] = {
            "rainfall_island_mean_mm": round(mean_mm, 4),
            "rainfall_max_mm": round(max_mm, 4),
            "is_raining": is_raining,
            "raining_stations": raining_stations,
            "station_count": len(vals),
            "ticks": hour_tick_counts.get(skey, 0),
            "station_mm": nonzero_mm,
        }
    return out, stations_meta


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--start-date", default="2026-09-21")
    parser.add_argument("--end-date", default="2026-11-09")
    parser.add_argument("--storage-account", default="sthdbparking")
    parser.add_argument("--blob-name", default="external/nea_rainfall_hourly.json")
    parser.add_argument("--local-out", default="")
    args = parser.parse_args()

    d0 = date.fromisoformat(args.start_date)
    d1 = date.fromisoformat(args.end_date)
    days: list[str] = []
    cur = d0
    while cur <= d1:
        days.append(cur.isoformat())
        cur += timedelta(days=1)

    print(f"Fetching NEA 5-min rainfall for {len(days)} days ({args.start_date}..{args.end_date})...")
    hourly: dict[str, dict[str, Any]] = {}
    stations: dict[str, dict[str, float]] = {}
    failed_days: list[str] = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = {pool.submit(fetch_day_hourly_rainfall, d): d for d in days}
        for fut in as_completed(futs):
            d = futs[fut]
            res, st_meta = fut.result()
            if not res:
                failed_days.append(d)
            else:
                hourly.update(res)
                stations.update(st_meta)

    raining_hours = sum(1 for v in hourly.values() if v.get("is_raining") == 1)
    doc = {
        "schema_version": 2,
        "source_url": RAINFALL_URL,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "start_date_sgt": args.start_date,
        "end_date_sgt": args.end_date,
        "total_hours": len(hourly),
        "raining_hours": raining_hours,
        "station_locations_count": len(stations),
        "stations": dict(sorted(stations.items())),
        "failed_days": sorted(failed_days),
        "hourly": dict(sorted(hourly.items())),
    }
    payload = json.dumps(doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    print(
        f"Aggregated {len(hourly)} hourly rainfall slots ({raining_hours} raining hours, "
        f"{len(stations)} NEA station coordinates, {len(failed_days)} failed days)."
    )

    if args.local_out:
        Path(args.local_out).write_bytes(payload)
        print(f"Saved local copy: {args.local_out}")

    with tempfile.NamedTemporaryFile(suffix=".json", delete=False) as tf:
        tf.write(payload)
        tmp_path = Path(tf.name)
    try:
        subprocess.run(
            [
                "az", "storage", "blob", "upload",
                "--account-name", args.storage_account,
                "--container-name", "gold",
                "--name", args.blob_name,
                "--file", str(tmp_path),
                "--overwrite", "true",
                "--content-type", "application/json",
                "--auth-mode", "login",
                "--only-show-errors", "-o", "none",
            ],
            check=True,
            shell=True,
        )
        print(f"Uploaded gold/{args.blob_name} ({len(payload):,} bytes) to {args.storage_account}.")
    finally:
        tmp_path.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
