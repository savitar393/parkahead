"""Bronze -> Gold compaction & 169h feature-cache seeding for Motorcycle ('Y') and Heavy ('H') lots.

Reads raw `data.gov.sg` carpark availability snapshots already archived in ADLS Gen2 `bronze/`:
1. `history/eval-20260921_20261108/` (1,176 consecutive hourly snapshots, 7 full weeks)
   -> `gold/aux_lots/lot_type=Y/hourly.parquet` & `gold/aux_lots/lot_type=H/hourly.parquet`
2. `carpark_availability_live/date_sgt=YYYY-MM-DD/` (last 9 SGT days, 1 latest snapshot per hour)
   -> `serving/feature_cache/aux_hourly_window_169h.json.gz` & `serving/feature_cache/aux_latest.json`
   so Motorcycle ('Y') and Heavy ('H') forecasts have exact `lag_168h` immediately on Day 1.
"""

from __future__ import annotations

import gzip
import io
import json
import math
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

import pandas as pd

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

SGT = timezone(timedelta(hours=8))
AUX_LOT_TYPES = ("Y", "H")
ROW_MAX_AGE = timedelta(minutes=15)
HISTORY_WINDOW_HOURS = 169

GOLD_AUX_PREFIX = "aux_lots"
GOLD_AUX_MANIFEST = f"{GOLD_AUX_PREFIX}/manifest.json"
AUX_HISTORY_BLOB = "feature_cache/aux_hourly_window_169h.json.gz"
AUX_LATEST_FEATURES_BLOB = "feature_cache/aux_latest.json"

LIVE_BLOB_RE = re.compile(
    r"carpark_availability_live/date_sgt=(\d{4}-\d{2}-\d{2})/(\d{8}T\d{12})_[0-9a-f]{64}/snapshot\.json$"
)


def _parse_iso_utc(value: Any) -> datetime | None:
    if not isinstance(value, str) or "T" not in value:
        return None
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    if dt.utcoffset() is None:
        dt = dt.replace(tzinfo=SGT)
    return dt.astimezone(timezone.utc)


def _floor_hour_sgt(dt: datetime) -> datetime:
    return dt.astimezone(SGT).replace(minute=0, second=0, microsecond=0)


def extract_aux_lot_rows(
    payload: dict[str, Any],
    *,
    aux_types: tuple[str, ...] = AUX_LOT_TYPES,
) -> list[dict[str, Any]]:
    """Extract validated auxiliary lot observations (`Y`, `H`) from one raw data.gov.sg payload."""
    items = payload.get("items")
    if isinstance(items, list) and items and isinstance(items[0], dict):
        snapshot = items[0]
    elif isinstance(payload, dict) and "carpark_data" in payload:
        snapshot = payload
    else:
        return []

    source_utc = _parse_iso_utc(snapshot.get("timestamp"))
    if source_utc is None:
        return []

    best: dict[tuple[str, str, datetime], dict[str, Any]] = {}
    for cp in snapshot.get("carpark_data") or []:
        if not isinstance(cp, dict):
            continue
        cp_id = str(cp.get("carpark_number") or "").strip().upper()
        if not cp_id:
            continue
        ev_utc = _parse_iso_utc(cp.get("update_datetime"))
        if ev_utc is None:
            continue
        age = source_utc - ev_utc
        if age < timedelta(0) or age > ROW_MAX_AGE:
            continue

        slot_sgt = _floor_hour_sgt(ev_utc)
        slot_utc = slot_sgt.astimezone(timezone.utc)
        ev_iso = ev_utc.isoformat(timespec="seconds")

        for lot in cp.get("carpark_info") or []:
            if not isinstance(lot, dict):
                continue
            lt = str(lot.get("lot_type") or "").strip().upper()
            if lt not in aux_types:
                continue
            try:
                total = int(str(lot.get("total_lots")))
                avail = int(str(lot.get("lots_available")))
            except (TypeError, ValueError):
                continue
            if total <= 0 or not (0 <= avail <= total):
                continue
            key = (lt, cp_id, slot_utc)
            prev = best.get(key)
            if prev is None or ev_iso >= prev["event_time_utc"]:
                best[key] = {
                    "lot_type": lt,
                    "carpark_number": cp_id,
                    "hour_slot": slot_utc,
                    "hour_slot_sgt": slot_sgt.isoformat(timespec="seconds"),
                    "total_lots": total,
                    "lots_available": avail,
                    "occupancy_rate": round(1.0 - (avail / total), 6),
                    "event_time_utc": ev_iso,
                }
    return list(best.values())


def compact_aux_lots_from_bronze(
    bronze_container: ContainerClient,
    gold_container: ContainerClient,
    *,
    history_prefix: str = "history/eval-20260921_20261108",
    force: bool = False,
    max_workers: int = 24,
) -> dict[str, Any]:
    """Compact the 7-week historical Bronze snapshots into `gold/aux_lots/lot_type={Y,H}/hourly.parquet`."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    from azure.storage.blob import ContentSettings

    parquet_blobs = {lt: f"{GOLD_AUX_PREFIX}/lot_type={lt}/hourly.parquet" for lt in AUX_LOT_TYPES}
    if not force and all(gold_container.get_blob_client(b).exists() for b in parquet_blobs.values()):
        try:
            manifest = json.loads(gold_container.get_blob_client(GOLD_AUX_MANIFEST).download_blob().readall())
            return {"status": "cached", **manifest}
        except Exception:
            return {"status": "cached", "parquet_blobs": parquet_blobs}

    prefix_clean = history_prefix.strip("/")
    manifest_blob = f"{prefix_clean}/manifest.json"
    manifest_doc = json.loads(bronze_container.get_blob_client(manifest_blob).download_blob().readall())
    rel_files = sorted((manifest_doc.get("files") or {}).keys())
    blob_names = [f"{prefix_clean}/{rel}" for rel in rel_files]
    if not blob_names:
        raise RuntimeError(f"No snapshot files listed in bronze/{manifest_blob}")

    print(f"Compacting {len(blob_names)} historical Bronze snapshots for Y & H lots ({max_workers} threads)...")

    def _fetch_one(bname: str) -> list[dict[str, Any]]:
        raw = bronze_container.get_blob_client(bname).download_blob().readall()
        return extract_aux_lot_rows(json.loads(raw))

    best_by_lt: dict[str, dict[tuple[str, datetime], dict[str, Any]]] = {lt: {} for lt in AUX_LOT_TYPES}
    processed = 0
    failed = 0
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = [pool.submit(_fetch_one, b) for b in blob_names]
        for fut in as_completed(futs):
            try:
                rows = fut.result()
                processed += 1
                for r in rows:
                    lt = r["lot_type"]
                    key = (r["carpark_number"], r["hour_slot"])
                    prev = best_by_lt[lt].get(key)
                    if prev is None or r["event_time_utc"] >= prev["event_time_utc"]:
                        best_by_lt[lt][key] = r
            except Exception:
                failed += 1
            if (processed + failed) % 300 == 0:
                print(f"  compacted {processed}/{len(blob_names)} snapshots (failed={failed})")

    summary_by_lt: dict[str, Any] = {}
    for lt in AUX_LOT_TYPES:
        rows = list(best_by_lt[lt].values())
        if not rows:
            summary_by_lt[lt] = {"rows": 0, "carparks": 0}
            continue
        df = pd.DataFrame(rows)[
            ["hour_slot", "carpark_number", "total_lots", "lots_available", "occupancy_rate"]
        ]
        df["hour_slot"] = pd.to_datetime(df["hour_slot"], utc=True)
        df["total_lots"] = df["total_lots"].astype("int32")
        df["lots_available"] = df["lots_available"].astype("int32")
        df["occupancy_rate"] = df["occupancy_rate"].astype("float64")
        df = df.sort_values(["hour_slot", "carpark_number"]).reset_index(drop=True)

        buf = io.BytesIO()
        table = pa.Table.from_pandas(df, preserve_index=False)
        pq.write_table(table, buf, compression="snappy")
        gold_container.get_blob_client(parquet_blobs[lt]).upload_blob(
            buf.getvalue(),
            overwrite=True,
            content_settings=ContentSettings(content_type="application/octet-stream"),
        )
        summary_by_lt[lt] = {
            "rows": int(len(df)),
            "carparks": int(df["carpark_number"].nunique()),
            "min_hour_utc": df["hour_slot"].min().isoformat(),
            "max_hour_utc": df["hour_slot"].max().isoformat(),
            "parquet_blob": parquet_blobs[lt],
            "parquet_bytes": len(buf.getvalue()),
        }

    manifest_out = {
        "schema_version": 1,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "source_prefix": prefix_clean,
        "snapshots_processed": processed,
        "snapshots_failed": failed,
        "lot_types": summary_by_lt,
    }
    gold_container.get_blob_client(GOLD_AUX_MANIFEST).upload_blob(
        json.dumps(manifest_out, indent=2, sort_keys=True).encode("utf-8"),
        overwrite=True,
        content_settings=ContentSettings(content_type="application/json"),
    )
    return {"status": "compacted", **manifest_out}


def _sample_std(values: list[float]) -> float | None:
    n = len(values)
    if n < 2:
        return None
    mean = sum(values) / n
    var = sum((v - mean) ** 2 for v in values) / (n - 1)
    return math.sqrt(max(0.0, var))


def _compute_slot_features(
    target_slot_sgt: datetime,
    slots_by_key: dict[str, dict[str, list[Any]]],
) -> dict[str, dict[str, Any]]:
    """Compute exact-time 14 base temporal features (identical contract to `feature_cache.py`)."""
    cur_slot = _floor_hour_sgt(target_slot_sgt)
    cur_key = cur_slot.isoformat(timespec="seconds")
    cur_obs = slots_by_key.get(cur_key, {})
    if not cur_obs:
        return {}

    offset_maps: dict[int, dict[str, list[Any]]] = {
        off: slots_by_key.get((cur_slot - timedelta(hours=off)).isoformat(timespec="seconds"), {})
        for off in (*range(1, 25), 168)
    }

    hour_val = cur_slot.hour
    dow_val = cur_slot.weekday()
    is_weekend_val = 1 if dow_val >= 5 else 0

    def _occ(obs_map: dict[str, list[Any]], cp: str) -> float | None:
        entry = obs_map.get(cp)
        if not entry:
            return None
        total, avail = int(entry[0]), int(entry[1])
        return (1.0 - (avail / total)) if total > 0 else None

    out: dict[str, dict[str, Any]] = {}
    for cp, entry in cur_obs.items():
        total, avail, ev_time = int(entry[0]), int(entry[1]), str(entry[2])
        if total <= 0:
            continue
        occ = 1.0 - (avail / total)
        lag_1h = _occ(offset_maps[1], cp)
        lag_2h = _occ(offset_maps[2], cp)
        lag_3h = _occ(offset_maps[3], cp)
        lag_24h = _occ(offset_maps[24], cp)
        lag_168h = _occ(offset_maps[168], cp)

        w3 = [occ, *[_occ(offset_maps[o], cp) for o in (1, 2)]]
        w6 = [occ, *[_occ(offset_maps[o], cp) for o in range(1, 6)]]
        w24 = [occ, *[_occ(offset_maps[o], cp) for o in range(1, 24)]]
        w3_clean = [v for v in w3 if v is not None]
        w6_clean = [v for v in w6 if v is not None]
        w24_clean = [v for v in w24 if v is not None]

        roll_3h = (sum(w3_clean) / len(w3_clean)) if w3_clean else None
        roll_6h = (sum(w6_clean) / len(w6_clean)) if w6_clean else None
        roll_std_24h = _sample_std(w24_clean) if len(w24_clean) >= 2 else None
        change_1h = (occ - lag_1h) if lag_1h is not None else None

        feature_row: dict[str, Any] = {
            "occupancy_rate": round(occ, 6),
            "total_lots": total,
            "lots_available": avail,
            "event_time_utc": ev_time,
            "lag_1h": round(lag_1h, 6) if lag_1h is not None else None,
            "lag_2h": round(lag_2h, 6) if lag_2h is not None else None,
            "lag_3h": round(lag_3h, 6) if lag_3h is not None else None,
            "lag_24h": round(lag_24h, 6) if lag_24h is not None else None,
            "lag_168h": round(lag_168h, 6) if lag_168h is not None else None,
            "rolling_mean_3h": round(roll_3h, 6) if roll_3h is not None else None,
            "rolling_mean_6h": round(roll_6h, 6) if roll_6h is not None else None,
            "rolling_std_24h": round(roll_std_24h, 6) if roll_std_24h is not None else None,
            "occupancy_change_1h": round(change_1h, 6) if change_1h is not None else None,
            "hour": hour_val,
            "day_of_week": dow_val,
            "is_weekend": is_weekend_val,
        }
        required_keys = (
            "occupancy_rate",
            "total_lots",
            "lag_1h",
            "lag_2h",
            "lag_3h",
            "lag_24h",
            "lag_168h",
            "rolling_mean_3h",
            "rolling_mean_6h",
            "rolling_std_24h",
            "occupancy_change_1h",
            "hour",
            "day_of_week",
            "is_weekend",
        )
        feature_row["is_eligible"] = all(feature_row[k] is not None for k in required_keys)
        out[cp] = feature_row
    return out


def seed_aux_feature_cache_from_bronze(
    bronze_container: ContainerClient,
    serving_container: ContainerClient,
    *,
    lookback_days: int = 9,
    max_workers: int = 16,
) -> dict[str, Any]:
    """Seed `serving/feature_cache/aux_hourly_window_169h.json.gz` from live Bronze snapshots.

    Downloads only the latest snapshot per SGT hour (~180-216 blobs) so Day-1 `Y` and `H`
    forecasts immediately have full 168h weekly lag history.
    """
    from azure.storage.blob import ContentSettings

    now_sgt = datetime.now(timezone.utc).astimezone(SGT)
    date_strs = [(now_sgt.date() - timedelta(days=d)).isoformat() for d in range(lookback_days)]

    latest_blob_per_hour: dict[str, tuple[str, str]] = {}
    for d_str in date_strs:
        prefix = f"carpark_availability_live/date_sgt={d_str}/"
        for blob in bronze_container.list_blobs(name_starts_with=prefix):
            m = LIVE_BLOB_RE.fullmatch(blob.name)
            if not m:
                continue
            stamp = m.group(2)  # YYYYMMDDTHHMMSSffffff (SGT)
            hour_bucket = stamp[:11]  # YYYYMMDDTHH
            prev = latest_blob_per_hour.get(hour_bucket)
            if prev is None or stamp > prev[0]:
                latest_blob_per_hour[hour_bucket] = (stamp, blob.name)

    selected_blobs = [pair[1] for _, pair in sorted(latest_blob_per_hour.items())]
    if not selected_blobs:
        return {"status": "skipped_no_live_bronze"}

    print(f"Seeding Y/H 169h feature cache from {len(selected_blobs)} hourly live Bronze snapshots...")

    def _fetch_one(bname: str) -> list[dict[str, Any]]:
        raw = bronze_container.get_blob_client(bname).download_blob().readall()
        return extract_aux_lot_rows(json.loads(raw))

    slots_by_type: dict[str, dict[str, dict[str, list[Any]]]] = {lt: {} for lt in AUX_LOT_TYPES}
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futs = [pool.submit(_fetch_one, b) for b in selected_blobs]
        for fut in as_completed(futs):
            try:
                rows = fut.result()
            except Exception:
                continue
            for r in rows:
                lt = r["lot_type"]
                sk = r["hour_slot_sgt"]
                cp = r["carpark_number"]
                slot_map = slots_by_type[lt].setdefault(sk, {})
                prev = slot_map.get(cp)
                if prev is None or r["event_time_utc"] >= str(prev[2]):
                    slot_map[cp] = [int(r["total_lots"]), int(r["lots_available"]), r["event_time_utc"]]

    all_slots = sorted({sk for lt in AUX_LOT_TYPES for sk in slots_by_type[lt].keys()})
    if not all_slots:
        return {"status": "skipped_empty_aux"}

    keep_slots = set(all_slots[-HISTORY_WINDOW_HOURS:])
    for lt in AUX_LOT_TYPES:
        slots_by_type[lt] = {sk: slots_by_type[lt][sk] for sk in sorted(slots_by_type[lt]) if sk in keep_slots}

    latest_slot_sgt_str = all_slots[-1]
    latest_slot_dt = datetime.fromisoformat(latest_slot_sgt_str)
    target_slot_dt = latest_slot_dt + timedelta(hours=1)
    now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")

    history_doc = {
        "schema_version": 1,
        "updated_at_utc": now_iso,
        "latest_slot_sgt": latest_slot_sgt_str,
        "lot_types": list(AUX_LOT_TYPES),
        "slots_by_type": slots_by_type,
    }
    gz_bytes = gzip.compress(
        json.dumps(history_doc, separators=(",", ":"), sort_keys=True).encode("utf-8"),
        compresslevel=6,
    )
    serving_container.get_blob_client(AUX_HISTORY_BLOB).upload_blob(
        gz_bytes,
        overwrite=True,
        content_settings=ContentSettings(content_type="application/gzip"),
    )

    carparks_by_type: dict[str, dict[str, dict[str, Any]]] = {}
    counts_by_type: dict[str, dict[str, int]] = {}
    for lt in AUX_LOT_TYPES:
        feats = _compute_slot_features(latest_slot_dt, slots_by_type[lt])
        carparks_by_type[lt] = feats
        counts_by_type[lt] = {
            "observed": len(feats),
            "eligible": sum(1 for f in feats.values() if f.get("is_eligible")),
            "window_hours": len(slots_by_type[lt]),
        }

    latest_doc = {
        "schema_version": 1,
        "updated_at_utc": now_iso,
        "input_slot_sgt": latest_slot_sgt_str,
        "input_slot_utc": latest_slot_dt.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "target_slot_sgt": target_slot_dt.isoformat(timespec="seconds"),
        "target_slot_utc": target_slot_dt.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "lot_types": list(AUX_LOT_TYPES),
        "counts_by_type": counts_by_type,
        "carparks_by_type": carparks_by_type,
    }
    serving_container.get_blob_client(AUX_LATEST_FEATURES_BLOB).upload_blob(
        json.dumps(latest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8"),
        overwrite=True,
        content_settings=ContentSettings(content_type="application/json"),
    )
    return {
        "status": "seeded",
        "latest_slot_sgt": latest_slot_sgt_str,
        "history_gz_bytes": len(gz_bytes),
        "counts_by_type": counts_by_type,
    }
