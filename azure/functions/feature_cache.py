"""Rolling exact-time hourly feature cache for real-time HDB occupancy inference.

Maintains up to 169 exact SGT hourly slots per carpark in ADLS Gen2 (`serving/`)
and computes the exact 14 forecasting features without gap bridging or Spark wakeups.
"""

from __future__ import annotations

import gzip
import json
import math
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

SGT = timezone(timedelta(hours=8))
HISTORY_WINDOW_HOURS = 169  # Current hour + 168h exact weekly lag
HISTORY_BLOB = "feature_cache/hourly_window_169h.json.gz"
LATEST_FEATURES_BLOB = "feature_cache/latest.json"
AUX_LOT_TYPES = ("Y", "H")
AUX_HISTORY_BLOB = "feature_cache/aux_hourly_window_169h.json.gz"
AUX_LATEST_FEATURES_BLOB = "feature_cache/aux_latest.json"

DEFAULT_FEATURES = [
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
]


def slot_floor_sgt(dt: datetime) -> datetime:
    """Floor an aware datetime to its exact Singapore hour."""
    sgt_dt = dt.astimezone(SGT)
    return sgt_dt.replace(minute=0, second=0, microsecond=0)


def slot_key(slot_dt: datetime) -> str:
    return slot_floor_sgt(slot_dt).isoformat(timespec="seconds")


def _sample_std(values: list[float]) -> float | None:
    n = len(values)
    if n < 2:
        return None
    mean = sum(values) / n
    variance = sum((v - mean) ** 2 for v in values) / (n - 1)
    return math.sqrt(max(0.0, variance))


def compute_features_for_slot(
    target_slot_sgt: datetime,
    slots_by_key: dict[str, dict[str, list[Any]]],
) -> dict[str, dict[str, Any]]:
    """Compute exact-time 14 features for every carpark present at `target_slot_sgt`.

    `slots_by_key` maps ISO SGT hour string -> {carpark_number: [total_lots, lots_available, event_time_utc]}.
    Missing predecessor hours yield None (strictly no gap bridging).
    """
    current_slot = slot_floor_sgt(target_slot_sgt)
    current_key = current_slot.isoformat(timespec="seconds")
    current_obs = slots_by_key.get(current_key, {})
    if not current_obs:
        return {}

    # Pre-resolve slot maps for exact offsets 1..24 and 168
    offset_maps: dict[int, dict[str, list[Any]]] = {}
    for offset in (*range(1, 25), 168):
        key = (current_slot - timedelta(hours=offset)).isoformat(timespec="seconds")
        offset_maps[offset] = slots_by_key.get(key, {})

    hour_val = current_slot.hour
    dow_val = current_slot.weekday()  # 0=Monday .. 6=Sunday (matches Gold Spark)
    is_weekend_val = 1 if dow_val >= 5 else 0

    def _occ(obs_map: dict[str, list[Any]], cp: str) -> float | None:
        entry = obs_map.get(cp)
        if not entry:
            return None
        total, avail = int(entry[0]), int(entry[1])
        if total <= 0 or not (0 <= avail <= total):
            return None
        return 1.0 - (avail / total)

    features_by_cp: dict[str, dict[str, Any]] = {}
    for cp, entry in current_obs.items():
        total = int(entry[0])
        avail = int(entry[1])
        if total <= 0 or not (0 <= avail <= total):
            continue
        occ = 1.0 - (avail / total)

        lag_1h = _occ(offset_maps[1], cp)
        lag_2h = _occ(offset_maps[2], cp)
        lag_3h = _occ(offset_maps[3], cp)
        lag_24h = _occ(offset_maps[24], cp)
        lag_168h = _occ(offset_maps[168], cp)

        prev_3 = [_occ(offset_maps[h], cp) for h in range(1, 4)]
        rolling_mean_3h = (sum(prev_3) / 3.0) if all(v is not None for v in prev_3) else None

        prev_6 = [_occ(offset_maps[h], cp) for h in range(1, 7)]
        rolling_mean_6h = (sum(prev_6) / 6.0) if all(v is not None for v in prev_6) else None

        prev_24 = [_occ(offset_maps[h], cp) for h in range(1, 25)]
        rolling_std_24h = _sample_std(prev_24) if all(v is not None for v in prev_24) else None

        occ_change_1h = (occ - lag_1h) if lag_1h is not None else None

        feat = {
            "occupancy_rate": round(occ, 6),
            "total_lots": total,
            "lots_available": avail,
            "event_time_utc": entry[2] if len(entry) > 2 else None,
            "lag_1h": round(lag_1h, 6) if lag_1h is not None else None,
            "lag_2h": round(lag_2h, 6) if lag_2h is not None else None,
            "lag_3h": round(lag_3h, 6) if lag_3h is not None else None,
            "lag_24h": round(lag_24h, 6) if lag_24h is not None else None,
            "lag_168h": round(lag_168h, 6) if lag_168h is not None else None,
            "rolling_mean_3h": round(rolling_mean_3h, 6) if rolling_mean_3h is not None else None,
            "rolling_mean_6h": round(rolling_mean_6h, 6) if rolling_mean_6h is not None else None,
            "rolling_std_24h": round(rolling_std_24h, 6) if rolling_std_24h is not None else None,
            "occupancy_change_1h": round(occ_change_1h, 6) if occ_change_1h is not None else None,
            "hour": hour_val,
            "day_of_week": dow_val,
            "is_weekend": is_weekend_val,
        }
        missing = [k for k in DEFAULT_FEATURES if feat.get(k) is None]
        feat["feature_complete"] = len(missing) == 0
        if missing:
            feat["missing_features"] = missing
        features_by_cp[cp] = feat

    return features_by_cp


def prune_window(
    slots_by_key: dict[str, dict[str, list[Any]]],
    latest_slot_sgt: datetime,
    window_hours: int = HISTORY_WINDOW_HOURS,
) -> dict[str, dict[str, list[Any]]]:
    """Keep only slots within [latest_slot_sgt - (window_hours - 1)h, latest_slot_sgt]."""
    cutoff = slot_floor_sgt(latest_slot_sgt) - timedelta(hours=window_hours - 1)
    kept: dict[str, dict[str, list[Any]]] = {}
    for key, obs in slots_by_key.items():
        try:
            dt = datetime.fromisoformat(key).astimezone(SGT)
        except ValueError:
            continue
        if dt >= cutoff:
            kept[key] = obs
    return kept


def detect_sensor_anomalies(
    slots_by_key: dict[str, dict[str, list[Any]]],
    latest_slot_sgt: datetime,
    *,
    window_hours: int = 72,
    min_observed_hours: int = 48,
    full_threshold: float = 0.995,
    empty_threshold: float = 0.005,
    max_range: float = 1e-4,
) -> dict[str, dict[str, Any]]:
    """Flag carparks reporting constant 100% full or 0% empty occupancy across >= min_observed_hours.

    Constant-full carparks are typically season-parking-only allocations or static sensors and should
    be distinguished from genuine real-time demand spikes in recommendations and retraining.
    """
    latest_floor = slot_floor_sgt(latest_slot_sgt)
    cutoff = latest_floor - timedelta(hours=window_hours - 1)

    stats: dict[str, list[float | int]] = {}  # cp -> [count, min_occ, max_occ]
    for key, obs_map in slots_by_key.items():
        try:
            dt = slot_floor_sgt(datetime.fromisoformat(key))
        except ValueError:
            continue
        if dt < cutoff or dt > latest_floor:
            continue
        for cp, entry in obs_map.items():
            total, avail = int(entry[0]), int(entry[1])
            if total <= 0 or not (0 <= avail <= total):
                continue
            occ = 1.0 - (avail / total)
            rec = stats.get(cp)
            if rec is None:
                stats[cp] = [1, occ, occ]
            else:
                rec[0] = int(rec[0]) + 1
                if occ < float(rec[1]):
                    rec[1] = occ
                if occ > float(rec[2]):
                    rec[2] = occ

    anomalies: dict[str, dict[str, Any]] = {}
    for cp, (count, min_occ, max_occ) in stats.items():
        if int(count) < min_observed_hours:
            continue
        occ_range = float(max_occ) - float(min_occ)
        if occ_range > max_range:
            continue
        if float(min_occ) >= full_threshold:
            anomalies[cp] = {
                "flag": "constant_full",
                "observed_hours_checked": int(count),
                "window_hours": window_hours,
                "min_occupancy_rate": round(float(min_occ), 6),
                "max_occupancy_rate": round(float(max_occ), 6),
                "reason": (
                    f"Reported >=99.5% occupancy continuously across {int(count)}h "
                    "(likely season-parking-only allocation or static sensor)."
                ),
            }
        elif float(max_occ) <= empty_threshold:
            anomalies[cp] = {
                "flag": "constant_empty",
                "observed_hours_checked": int(count),
                "window_hours": window_hours,
                "min_occupancy_rate": round(float(min_occ), 6),
                "max_occupancy_rate": round(float(max_occ), 6),
                "reason": (
                    f"Reported <=0.5% occupancy continuously across {int(count)}h "
                    "(likely inactive counter or static sensor)."
                ),
            }
    return anomalies


def load_hourly_window(serving: ContainerClient) -> tuple[dict[str, dict[str, list[Any]]], str | None]:
    """Load the compressed 169-hour rolling window and its ETag from `serving/`."""
    from azure.core.exceptions import ResourceNotFoundError

    blob = serving.get_blob_client(HISTORY_BLOB)
    try:
        download = blob.download_blob()
        raw = download.readall()
        etag = download.properties.etag
    except ResourceNotFoundError:
        return {}, None
    try:
        raw = gzip.decompress(raw)
    except OSError:
        pass
    doc = json.loads(raw)
    return doc.get("slots", {}), etag


def update_feature_cache(
    serving: ContainerClient,
    records: dict[str, dict[str, Any]],
    source_time_utc: str,
) -> dict[str, Any]:
    """Merge a live observation batch into the 169h window and refresh `feature_cache/latest.json`."""
    from azure.core import MatchConditions
    from azure.core.exceptions import ResourceExistsError, ResourceModifiedError
    from azure.storage.blob import ContentSettings

    gzip_json = ContentSettings(content_type="application/json", content_encoding="gzip")
    plain_json = ContentSettings(content_type="application/json")
    if not records:
        return {"feature_cache_status": "skipped_empty"}

    source_dt = datetime.fromisoformat(source_time_utc)
    slot_dt = slot_floor_sgt(source_dt)
    skey = slot_dt.isoformat(timespec="seconds")

    history_blob = serving.get_blob_client(HISTORY_BLOB)
    for _ in range(4):
        slots, etag = load_hourly_window(serving)
        slot_bucket = dict(slots.get(skey, {}))
        for cp, rec in records.items():
            prev = slot_bucket.get(cp)
            ev_time = rec["event_time_utc"]
            if prev is None or (len(prev) > 2 and ev_time >= prev[2]):
                slot_bucket[cp] = [int(rec["total_lots"]), int(rec["lots_available"]), ev_time]
        slots[skey] = slot_bucket

        all_slot_dts = [datetime.fromisoformat(k).astimezone(SGT) for k in slots]
        latest_dt = max(all_slot_dts)
        slots = prune_window(slots, latest_dt)

        history_payload = gzip.compress(
            json.dumps(
                {
                    "schema_version": 1,
                    "latest_slot_sgt": latest_dt.isoformat(timespec="seconds"),
                    "slot_count": len(slots),
                    "slots": slots,
                },
                separators=(",", ":"),
                sort_keys=True,
            ).encode("utf-8"),
            compresslevel=6,
        )
        try:
            if etag is None:
                history_blob.upload_blob(history_payload, overwrite=False, content_settings=gzip_json)
            else:
                history_blob.upload_blob(
                    history_payload,
                    overwrite=True,
                    etag=etag,
                    match_condition=MatchConditions.IfNotModified,
                    content_settings=gzip_json,
                )
        except (ResourceExistsError, ResourceModifiedError):
            continue

        features = compute_features_for_slot(latest_dt, slots)
        anomalies = detect_sensor_anomalies(slots, latest_dt)
        constant_full_count = 0
        constant_empty_count = 0
        for cp_id, feat in features.items():
            anom = anomalies.get(cp_id)
            flag = anom["flag"] if anom else "ok"
            feat["data_quality_flag"] = flag
            if flag == "constant_full":
                constant_full_count += 1
            elif flag == "constant_empty":
                constant_empty_count += 1
        complete_count = sum(1 for f in features.values() if f["feature_complete"])
        latest_doc = {
            "schema_version": 2,
            "input_slot_sgt": latest_dt.isoformat(timespec="seconds"),
            "input_slot_utc": latest_dt.astimezone(timezone.utc).isoformat(timespec="seconds"),
            "target_slot_sgt": (latest_dt + timedelta(hours=1)).isoformat(timespec="seconds"),
            "target_slot_utc": (latest_dt + timedelta(hours=1)).astimezone(timezone.utc).isoformat(timespec="seconds"),
            "source_time_utc": source_time_utc,
            "window_hours_available": len(slots),
            "carparks_total": len(features),
            "carparks_feature_complete": complete_count,
            "carparks_constant_full": constant_full_count,
            "carparks_constant_empty": constant_empty_count,
            "features_order": DEFAULT_FEATURES,
            "carparks": features,
        }
        latest_bytes = json.dumps(latest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
        latest_doc_sha = sha256(latest_bytes).hexdigest()
        serving.get_blob_client(LATEST_FEATURES_BLOB).upload_blob(
            latest_bytes,
            overwrite=True,
            content_settings=plain_json,
            metadata={"sha256": latest_doc_sha, "input_slot_sgt": latest_doc["input_slot_sgt"]},
        )
        return {
            "feature_cache_status": "updated",
            "input_slot_sgt": latest_doc["input_slot_sgt"],
            "window_hours_available": len(slots),
            "carparks_total": len(features),
            "carparks_feature_complete": complete_count,
        }

    raise RuntimeError("Feature cache hourly window changed repeatedly; retry queue message.")


def load_aux_hourly_window(
    serving: ContainerClient,
) -> tuple[dict[str, dict[str, dict[str, list[Any]]]], str | None]:
    """Load the compressed 169-hour rolling window for Motorcycle ('Y') and Heavy ('H') lots."""
    from azure.core.exceptions import ResourceNotFoundError

    blob = serving.get_blob_client(AUX_HISTORY_BLOB)
    try:
        download = blob.download_blob()
        raw = download.readall()
        etag = download.properties.etag
    except ResourceNotFoundError:
        return {lt: {} for lt in AUX_LOT_TYPES}, None
    try:
        raw = gzip.decompress(raw)
    except OSError:
        pass
    doc = json.loads(raw)
    slots_by_type = doc.get("slots_by_type") or {}
    return {lt: dict(slots_by_type.get(lt) or {}) for lt in AUX_LOT_TYPES}, etag


def update_aux_feature_cache(
    serving: ContainerClient,
    aux_lots: dict[str, dict[str, dict[str, Any]]],
    source_time_utc: str,
) -> dict[str, Any]:
    """Merge live Motorcycle ('Y') and Heavy ('H') lot observations into their 169h sidecar cache."""
    from azure.core import MatchConditions
    from azure.core.exceptions import ResourceExistsError, ResourceModifiedError
    from azure.storage.blob import ContentSettings

    gzip_ct = ContentSettings(content_type="application/gzip")
    plain_json = ContentSettings(content_type="application/json")
    if not aux_lots:
        return {"aux_feature_cache_status": "skipped_empty"}

    source_dt = datetime.fromisoformat(source_time_utc)
    slot_dt = slot_floor_sgt(source_dt)
    skey = slot_dt.isoformat(timespec="seconds")

    history_blob = serving.get_blob_client(AUX_HISTORY_BLOB)
    for _ in range(4):
        slots_by_type, etag = load_aux_hourly_window(serving)
        for cp, by_lt in aux_lots.items():
            for lt in AUX_LOT_TYPES:
                rec = by_lt.get(lt)
                if not rec:
                    continue
                slot_bucket = dict(slots_by_type[lt].get(skey, {}))
                ev_time = str(rec.get("event_time_utc") or source_time_utc)
                prev = slot_bucket.get(cp)
                if prev is None or (len(prev) > 2 and ev_time >= str(prev[2])):
                    slot_bucket[cp] = [int(rec["total_lots"]), int(rec["lots_available"]), ev_time]
                slots_by_type[lt][skey] = slot_bucket

        all_slot_dts = [
            datetime.fromisoformat(k).astimezone(SGT)
            for lt in AUX_LOT_TYPES
            for k in slots_by_type[lt]
        ]
        if not all_slot_dts:
            return {"aux_feature_cache_status": "skipped_empty"}
        latest_dt = max(all_slot_dts)
        for lt in AUX_LOT_TYPES:
            slots_by_type[lt] = prune_window(slots_by_type[lt], latest_dt)

        now_iso = datetime.now(timezone.utc).isoformat(timespec="seconds")
        history_payload = gzip.compress(
            json.dumps(
                {
                    "schema_version": 1,
                    "updated_at_utc": now_iso,
                    "latest_slot_sgt": latest_dt.isoformat(timespec="seconds"),
                    "lot_types": list(AUX_LOT_TYPES),
                    "slots_by_type": slots_by_type,
                },
                separators=(",", ":"),
                sort_keys=True,
            ).encode("utf-8"),
            compresslevel=6,
        )
        try:
            if etag is None:
                history_blob.upload_blob(history_payload, overwrite=False, content_settings=gzip_ct)
            else:
                history_blob.upload_blob(
                    history_payload,
                    overwrite=True,
                    etag=etag,
                    match_condition=MatchConditions.IfNotModified,
                    content_settings=gzip_ct,
                )
        except (ResourceExistsError, ResourceModifiedError):
            continue

        carparks_by_type: dict[str, dict[str, dict[str, Any]]] = {}
        counts_by_type: dict[str, dict[str, int]] = {}
        for lt in AUX_LOT_TYPES:
            feats = compute_features_for_slot(latest_dt, slots_by_type[lt])
            carparks_by_type[lt] = feats
            counts_by_type[lt] = {
                "observed": len(feats),
                "eligible": sum(1 for f in feats.values() if f.get("feature_complete")),
                "window_hours": len(slots_by_type[lt]),
            }

        latest_doc = {
            "schema_version": 1,
            "updated_at_utc": now_iso,
            "input_slot_sgt": latest_dt.isoformat(timespec="seconds"),
            "input_slot_utc": latest_dt.astimezone(timezone.utc).isoformat(timespec="seconds"),
            "target_slot_sgt": (latest_dt + timedelta(hours=1)).isoformat(timespec="seconds"),
            "target_slot_utc": (latest_dt + timedelta(hours=1)).astimezone(timezone.utc).isoformat(timespec="seconds"),
            "source_time_utc": source_time_utc,
            "lot_types": list(AUX_LOT_TYPES),
            "counts_by_type": counts_by_type,
            "carparks_by_type": carparks_by_type,
        }
        latest_bytes = json.dumps(latest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
        serving.get_blob_client(AUX_LATEST_FEATURES_BLOB).upload_blob(
            latest_bytes,
            overwrite=True,
            content_settings=plain_json,
            metadata={"sha256": sha256(latest_bytes).hexdigest(), "input_slot_sgt": latest_doc["input_slot_sgt"]},
        )
        return {
            "aux_feature_cache_status": "updated",
            "aux_counts_by_type": counts_by_type,
        }

    raise RuntimeError("Auxiliary feature cache window changed repeatedly; retry queue message.")
