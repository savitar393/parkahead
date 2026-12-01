"""Read-only HTTP API handlers backed by ADLS Gen2 serving snapshots & Gold analytics.

Designed to stay sub-second and never wake Synapse Spark on interactive dashboard requests.
"""

from __future__ import annotations

import gzip
import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

try:
    from azure.core.exceptions import ResourceNotFoundError
except ImportError:  # Allows running pure-Python unit tests without Azure SDK installed
    class ResourceNotFoundError(Exception):  # type: ignore[no-redef]
        pass

from drift_monitor import DRIFT_REPORT_BLOB, compute_drift_report
from enrichment import WEATHER_LATEST_BLOB, fetch_live_rainfall
from feature_cache import (
    AUX_HISTORY_BLOB,
    AUX_LATEST_FEATURES_BLOB,
    HISTORY_BLOB,
    LATEST_FEATURES_BLOB,
    detect_sensor_anomalies,
    load_hourly_window,
    slot_floor_sgt,
)
from geo import haversine_meters
from inference_engine import (
    AUX_FORECAST_LATEST_BLOB,
    AUX_SUMMARY_BLOB,
    FORECAST_LATEST_BLOB,
    load_active_aux_models,
    load_active_model,
    publish_aux_forecast_snapshot,
    publish_hourly_forecast_snapshot,
    score_aux_feature_cache,
    score_feature_cache,
)

CATALOG_BLOB = "metadata/carparks_catalog.json"
CURRENT_POINTER_BLOB = "current_availability/latest.json"
LOT_TYPES_BLOB = "current_availability/lot_types_latest.json"
GOLD_ANALYTICS_SUMMARY_BLOB = "analytics/gold_analytics_summary.json"
FORECAST_SLOTS_PREFIX = "forecasts/slots/slot="
RECENT_FORECASTS_COMPACT_BLOB = "forecasts/recent_48h_compact.json.gz"
WEATHER_STALE_SECONDS = 900.0

_MEM_CACHE: dict[str, tuple[float, Any]] = {}
_RESP_CACHE: dict[str, tuple[float, Any]] = {}
_FORECAST_SLOT_CACHE: dict[str, dict[str, tuple[float, int]]] = {}
_MAX_RESP_CACHE_ENTRIES = 32
_MAX_FORECAST_SLOT_CACHE = 72


def clear_caches() -> None:
    """Clear in-memory blob and response caches (used by ops endpoints and unit tests)."""
    _MEM_CACHE.clear()
    _RESP_CACHE.clear()
    _FORECAST_SLOT_CACHE.clear()


def _cached_response(cache_key: str, ttl_seconds: float, builder) -> Any:
    now = time.monotonic()
    hit = _RESP_CACHE.get(cache_key)
    if hit is not None and (now - hit[0]) < ttl_seconds:
        return hit[1]
    result = builder()
    if len(_RESP_CACHE) >= _MAX_RESP_CACHE_ENTRIES:
        oldest_key = min(_RESP_CACHE.items(), key=lambda item: item[1][0])[0]
        _RESP_CACHE.pop(oldest_key, None)
    _RESP_CACHE[cache_key] = (now, result)
    return result


def _cached_json(
    container: ContainerClient,
    blob_name: str,
    ttl_seconds: float = 30.0,
    *,
    cache_missing: bool = False,
) -> Any | None:
    cache_key = f"{container.container_name}:{blob_name}"
    now = time.monotonic()
    hit = _MEM_CACHE.get(cache_key)
    if hit is not None and (now - hit[0]) < ttl_seconds:
        return hit[1]
    try:
        raw = container.get_blob_client(blob_name).download_blob().readall()
    except ResourceNotFoundError:
        if cache_missing:
            _MEM_CACHE[cache_key] = (now, None)
        return None
    if blob_name.endswith(".gz"):
        try:
            raw = gzip.decompress(raw)
        except OSError:
            pass
    data = json.loads(raw)
    _MEM_CACHE[cache_key] = (now, data)
    return data


def _load_current_state(serving: ContainerClient) -> tuple[dict[str, Any] | None, dict[str, dict[str, Any]]]:
    pointer = _cached_json(serving, CURRENT_POINTER_BLOB, ttl_seconds=15.0)
    if not pointer:
        return None, {}
    version_blob = pointer.get("version_blob")
    if not version_blob:
        return pointer, {}
    state = _cached_json(serving, version_blob, ttl_seconds=30.0)
    return pointer, (state.get("carparks", {}) if state else {})


def _load_catalog(serving: ContainerClient) -> dict[str, dict[str, Any]]:
    doc = _cached_json(serving, CATALOG_BLOB, ttl_seconds=300.0)
    return doc.get("carparks", {}) if isinstance(doc, dict) else {}


def _load_lot_types(serving: ContainerClient) -> dict[str, dict[str, Any]]:
    doc = _cached_json(serving, LOT_TYPES_BLOB, ttl_seconds=30.0, cache_missing=True)
    return doc.get("carparks", {}) if isinstance(doc, dict) else {}


def _load_latest_forecast(serving: ContainerClient) -> dict[str, Any] | None:
    doc = _cached_json(serving, FORECAST_LATEST_BLOB, ttl_seconds=20.0)
    if not doc:
        return None
    target_utc = doc.get("target_slot_utc")
    if target_utc:
        try:
            doc = dict(doc)
            doc["is_expired"] = datetime.now(timezone.utc) >= datetime.fromisoformat(target_utc)
        except ValueError:
            pass
    return doc


def _load_latest_aux_forecast(serving: ContainerClient) -> dict[str, Any] | None:
    return _cached_json(serving, AUX_FORECAST_LATEST_BLOB, ttl_seconds=20.0, cache_missing=True)


def _load_live_weather(serving: ContainerClient, *, refresh: bool = False) -> dict[str, Any] | None:
    """Load cached NEA rainfall snapshot; refresh from NEA only on ops/batch inference."""
    cached = _cached_json(serving, WEATHER_LATEST_BLOB, ttl_seconds=120.0)
    if not refresh:
        return cached

    needs_fetch = cached is None
    if cached and cached.get("fetched_at_utc"):
        try:
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(cached["fetched_at_utc"])).total_seconds()
            needs_fetch = age >= WEATHER_STALE_SECONDS
        except ValueError:
            needs_fetch = True

    if not needs_fetch:
        return cached

    try:
        fresh = fetch_live_rainfall(timeout=10)
    except Exception:
        return cached

    try:
        from azure.storage.blob import ContentSettings

        payload = json.dumps(fresh, separators=(",", ":"), sort_keys=True).encode("utf-8")
        serving.get_blob_client(WEATHER_LATEST_BLOB).upload_blob(
            payload,
            overwrite=True,
            content_settings=ContentSettings(content_type="application/json"),
        )
    except Exception:
        pass

    _MEM_CACHE[f"{serving.container_name}:{WEATHER_LATEST_BLOB}"] = (time.monotonic(), fresh)
    return fresh


def _load_sensor_anomalies(serving: ContainerClient) -> dict[str, dict[str, Any]]:
    """Compute (and cache for 60s) constant-full / constant-empty sensor flags from the 169h window."""
    cache_key = f"{serving.container_name}:__sensor_anomalies__"
    now = time.monotonic()
    hit = _MEM_CACHE.get(cache_key)
    if hit is not None and (now - hit[0]) < 60.0:
        return hit[1]
    history_doc = _cached_json(serving, HISTORY_BLOB, ttl_seconds=60.0)
    if not history_doc or not history_doc.get("slots") or not history_doc.get("latest_slot_sgt"):
        return {}
    try:
        latest_dt = datetime.fromisoformat(history_doc["latest_slot_sgt"])
    except ValueError:
        return {}
    anomalies = detect_sensor_anomalies(history_doc["slots"], latest_dt)
    _MEM_CACHE[cache_key] = (now, anomalies)
    return anomalies


def _format_forecast_fields(
    pred: dict[str, Any] | None,
    *,
    include_explanation: bool = False,
) -> dict[str, Any] | None:
    if not pred:
        return None
    forecast_obj: dict[str, Any] = {
        "eligibility": pred.get("eligibility"),
        "in_trained_cohort": pred.get("in_trained_cohort"),
        "predicted_occupancy_rate": pred.get("predicted_occupancy_rate"),
        "estimated_available_lots": pred.get("estimated_available_lots"),
        "predicted_delta_lots": pred.get("predicted_delta_lots"),
    }
    if pred.get("confidence_band") is not None:
        forecast_obj["confidence_band"] = pred["confidence_band"]
    if pred.get("horizons") is not None:
        forecast_obj["horizons"] = pred["horizons"]
    if include_explanation and pred.get("explanation") is not None:
        forecast_obj["explanation"] = pred["explanation"]
    return forecast_obj


def _build_carpark_item(
    cp_id: str,
    obs: dict[str, Any] | None,
    meta: dict[str, Any] | None,
    pred: dict[str, Any] | None,
    anomaly: dict[str, Any] | None = None,
    aux_lots: dict[str, Any] | None = None,
    aux_preds: dict[str, dict[str, Any]] | None = None,
    *,
    include_explanation: bool = False,
) -> dict[str, Any]:
    total = int(obs["total_lots"]) if obs else (pred.get("total_lots") if pred else None)
    avail = int(obs["lots_available"]) if obs else (pred.get("current_lots_available") if pred else None)
    occ = round(1.0 - (avail / total), 6) if (total and total > 0 and avail is not None) else None

    forecast_obj = _format_forecast_fields(pred, include_explanation=include_explanation)

    item: dict[str, Any] = {
        "carpark_number": cp_id,
        "address": meta.get("address") if meta else None,
        "lat": meta.get("lat") if meta else None,
        "lon": meta.get("lon") if meta else None,
        "car_park_type": meta.get("car_park_type") if meta else None,
        "type_of_parking_system": meta.get("type_of_parking_system") if meta else None,
        "short_term_parking": meta.get("short_term_parking") if meta else None,
        "free_parking": meta.get("free_parking") if meta else None,
        "night_parking": meta.get("night_parking") if meta else None,
        "car_park_decks": meta.get("car_park_decks") if meta else None,
        "gantry_height": meta.get("gantry_height") if meta else None,
        "total_lots": total,
        "lots_available": avail,
        "occupancy_rate": occ,
        "event_time_utc": obs.get("event_time_utc") if obs else None,
        "data_quality_flag": anomaly["flag"] if anomaly else "ok",
        "forecast": forecast_obj,
    }
    if aux_lots:
        lots_map: dict[str, Any] = {}
        for lt in ("Y", "H"):
            entry = aux_lots.get(lt)
            if isinstance(entry, dict) and entry.get("total_lots") is not None:
                lt_obj: dict[str, Any] = {
                    "total_lots": int(entry["total_lots"]),
                    "lots_available": int(entry["lots_available"]),
                    "occupancy_rate": entry.get("occupancy_rate"),
                }
                lt_pred = aux_preds.get(lt) if aux_preds else None
                lt_fc = _format_forecast_fields(lt_pred, include_explanation=include_explanation)
                if lt_fc is not None:
                    lt_obj["forecast"] = lt_fc
                lots_map[lt] = lt_obj
        if lots_map:
            item["lots_by_type"] = lots_map
    return item


def handle_health(serving: ContainerClient, models: ContainerClient) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    pointer = _cached_json(serving, CURRENT_POINTER_BLOB, ttl_seconds=15.0)
    forecast = _load_latest_forecast(serving)
    weather = _load_live_weather(serving, refresh=False)
    source_time = pointer.get("source_time_utc") if pointer else None
    age_seconds = None
    if source_time:
        try:
            age_seconds = round((now - datetime.fromisoformat(source_time)).total_seconds(), 1)
        except ValueError:
            age_seconds = None

    model_info = None
    try:
        bundle = load_active_model(models)
        model_info = {
            "model_version": bundle["model_version"],
            "model_type": bundle["model_type"],
            "model_format": bundle["model_format"],
            "feature_count": len(bundle["features"]),
            "supported_horizons_hours": bundle.get("supported_horizons_hours", [1]),
            "has_confidence_bands": bool(
                "h1_p10" in (bundle.get("auxiliary_estimators") or {})
                and "h1_p90" in (bundle.get("auxiliary_estimators") or {})
            ),
        }
    except Exception as exc:
        model_info = {"error": str(exc)}

    return {
        "status": "ok",
        "server_time_utc": now.isoformat(timespec="seconds"),
        "live_data": {
            "available": pointer is not None,
            "source_time_utc": source_time,
            "age_seconds": age_seconds,
            "carparks_observed": pointer.get("carparks") if pointer else 0,
        },
        "forecast": {
            "available": forecast is not None,
            "input_slot_sgt": forecast.get("input_slot_sgt") if forecast else None,
            "target_slot_sgt": forecast.get("target_slot_sgt") if forecast else None,
            "is_expired": forecast.get("is_expired") if forecast else None,
            "scored_count": forecast.get("scored_count") if forecast else 0,
            "supported_horizons_hours": forecast.get("supported_horizons_hours", [1]) if forecast else [],
            "has_confidence_bands": forecast.get("has_confidence_bands", False) if forecast else False,
        },
        "weather": weather,
        "active_model": model_info,
    }


def handle_list_carparks(serving: ContainerClient, params: dict[str, str]) -> dict[str, Any]:
    pointer, current_map = _load_current_state(serving)
    forecast_doc = _load_latest_forecast(serving)
    aux_forecast_doc = _load_latest_aux_forecast(serving)

    version_sig = (
        pointer.get("source_time_utc") if pointer else None,
        forecast_doc.get("issued_at_utc") if forecast_doc else None,
        forecast_doc.get("is_expired") if forecast_doc else None,
        forecast_doc.get("model_version") if forecast_doc else None,
        aux_forecast_doc.get("issued_at_utc") if aux_forecast_doc else None,
    )
    canonical_params = tuple(sorted((k, v) for k, v in params.items() if v != ""))
    resp_key = f"carparks:{serving.container_name}:{version_sig}:{canonical_params}"

    def _build() -> dict[str, Any]:
        catalog = _load_catalog(serving)
        anomalies = _load_sensor_anomalies(serving)
        lot_types_map = _load_lot_types(serving)
        preds = forecast_doc.get("predictions", {}) if forecast_doc else {}
        aux_preds_by_type = aux_forecast_doc.get("predictions_by_type", {}) if aux_forecast_doc else {}

        query = (params.get("q") or "").strip().lower()
        cp_type = (params.get("car_park_type") or "").strip().upper()
        lot_type_filter = (params.get("lot_type") or "").strip().upper()
        cohort_only = (params.get("cohort_only") or "").lower() in ("1", "true", "yes")
        exclude_constant_full = (params.get("exclude_constant_full") or "").lower() in ("1", "true", "yes")
        free_parking_only = (params.get("free_parking_only") or "").lower() in ("1", "true", "yes")
        night_parking_only = (params.get("night_parking_only") or "").lower() in ("1", "true", "yes")
        sheltered_only = (params.get("sheltered_only") or "").lower() in ("1", "true", "yes")
        quality_filter = (params.get("data_quality") or "").strip().lower()
        sort_by = (params.get("sort") or "available_desc").lower()

        def _float_param(name: str) -> float | None:
            raw = params.get(name)
            if raw is None or raw == "":
                return None
            return float(raw)

        min_gantry_height = _float_param("min_gantry_height")
        min_lat, max_lat = _float_param("min_lat"), _float_param("max_lat")
        min_lon, max_lon = _float_param("min_lon"), _float_param("max_lon")
        limit = max(1, min(2500, int(params.get("limit") or 200)))
        offset = max(0, int(params.get("offset") or 0))

        items: list[dict[str, Any]] = []
        for cp_id, obs in current_map.items():
            meta = catalog.get(cp_id)
            pred = preds.get(cp_id)
            anom = anomalies.get(cp_id)
            aux_lots = lot_types_map.get(cp_id)
            flag = anom["flag"] if anom else "ok"

            if lot_type_filter in ("Y", "H") and not (aux_lots and lot_type_filter in aux_lots):
                continue

            if cohort_only and not (pred and pred.get("in_trained_cohort")):
                continue
            if exclude_constant_full and flag == "constant_full":
                continue
            if quality_filter and flag != quality_filter:
                continue
            if cp_type and (not meta or (meta.get("car_park_type") or "").upper() != cp_type):
                continue
            if free_parking_only:
                fp = (meta.get("free_parking") or "").strip().upper() if meta else ""
                if not fp or fp == "NO":
                    continue
            if night_parking_only:
                np_val = (meta.get("night_parking") or "").strip().upper() if meta else ""
                if np_val != "YES":
                    continue
            if sheltered_only:
                ct = (meta.get("car_park_type") or "").upper() if meta else ""
                if not any(tok in ct for tok in ("COVERED", "BASEMENT", "MULTI-STOREY")):
                    continue
            if min_gantry_height is not None:
                if not meta or meta.get("gantry_height") is None:
                    continue
                try:
                    gh = float(meta["gantry_height"])
                except (TypeError, ValueError):
                    continue
                # In HDB catalog, gantry_height == 0 denotes open-air surface lots without overhead clearance limit
                if gh > 0.0 and gh < min_gantry_height:
                    continue
            if query:
                addr = (meta.get("address") or "").lower() if meta else ""
                if query not in cp_id.lower() and query not in addr:
                    continue
            if min_lat is not None or max_lat is not None or min_lon is not None or max_lon is not None:
                if not meta or meta.get("lat") is None or meta.get("lon") is None:
                    continue
                lat, lon = float(meta["lat"]), float(meta["lon"])
                if min_lat is not None and lat < min_lat:
                    continue
                if max_lat is not None and lat > max_lat:
                    continue
                if min_lon is not None and lon < min_lon:
                    continue
                if max_lon is not None and lon > max_lon:
                    continue

            aux_cp_preds = (
                {
                    lt: aux_preds_by_type[lt][cp_id]
                    for lt in ("Y", "H")
                    if lt in aux_preds_by_type and cp_id in aux_preds_by_type[lt]
                }
                if aux_lots and aux_preds_by_type
                else None
            )
            items.append(
                _build_carpark_item(
                    cp_id, obs, meta, pred, anom, aux_lots, aux_cp_preds, include_explanation=False
                )
            )

        if sort_by == "occupancy_asc":
            items.sort(key=lambda r: (r["occupancy_rate"] is None, r["occupancy_rate"] or 0.0, r["carpark_number"]))
        elif sort_by == "occupancy_desc":
            items.sort(key=lambda r: (r["occupancy_rate"] is None, -(r["occupancy_rate"] or 0.0), r["carpark_number"]))
        elif sort_by == "name":
            items.sort(key=lambda r: r["carpark_number"])
        else:
            items.sort(key=lambda r: (r["lots_available"] is None, -(r["lots_available"] or 0), r["carpark_number"]))

        total = len(items)
        page = items[offset : offset + limit]
        return {
            "source_time_utc": pointer.get("source_time_utc") if pointer else None,
            "forecast_meta": {
                "input_slot_sgt": forecast_doc.get("input_slot_sgt"),
                "target_slot_sgt": forecast_doc.get("target_slot_sgt"),
                "issued_at_utc": forecast_doc.get("issued_at_utc"),
                "is_expired": forecast_doc.get("is_expired"),
                "model_version": forecast_doc.get("model_version"),
                "model_type": forecast_doc.get("model_type"),
                "supported_horizons_hours": forecast_doc.get("supported_horizons_hours", [1]),
                "has_confidence_bands": forecast_doc.get("has_confidence_bands", False),
            }
            if forecast_doc
            else None,
            "total": total,
            "offset": offset,
            "limit": limit,
            "items": page,
        }

    return _cached_response(resp_key, ttl_seconds=20.0, builder=_build)


def handle_carpark_detail(serving: ContainerClient, carpark_id: str) -> tuple[int, dict[str, Any]]:
    cp_id = carpark_id.strip().upper()
    pointer, current_map = _load_current_state(serving)
    catalog = _load_catalog(serving)
    forecast_doc = _load_latest_forecast(serving)
    aux_forecast_doc = _load_latest_aux_forecast(serving)
    anomalies = _load_sensor_anomalies(serving)
    lot_types_map = _load_lot_types(serving)
    obs = current_map.get(cp_id)
    meta = catalog.get(cp_id)
    pred = (forecast_doc.get("predictions", {}) if forecast_doc else {}).get(cp_id)
    anom = anomalies.get(cp_id)
    aux_lots = lot_types_map.get(cp_id)
    aux_preds_by_type = aux_forecast_doc.get("predictions_by_type", {}) if aux_forecast_doc else {}
    aux_cp_preds = (
        {
            lt: aux_preds_by_type[lt][cp_id]
            for lt in ("Y", "H")
            if lt in aux_preds_by_type and cp_id in aux_preds_by_type[lt]
        }
        if aux_lots and aux_preds_by_type
        else None
    )
    if obs is None and meta is None:
        return 404, {"error": "carpark_not_found", "carpark_number": cp_id}
    item = _build_carpark_item(
        cp_id, obs, meta, pred, anom, aux_lots, aux_cp_preds, include_explanation=True
    )
    if anom:
        item["data_quality_detail"] = anom
    item["source_time_utc"] = pointer.get("source_time_utc") if pointer else None
    item["forecast_meta"] = (
        {
            "input_slot_sgt": forecast_doc.get("input_slot_sgt"),
            "target_slot_sgt": forecast_doc.get("target_slot_sgt"),
            "issued_at_utc": forecast_doc.get("issued_at_utc"),
            "is_expired": forecast_doc.get("is_expired"),
            "model_version": forecast_doc.get("model_version"),
            "model_type": forecast_doc.get("model_type"),
            "supported_horizons_hours": forecast_doc.get("supported_horizons_hours", [1]),
            "has_confidence_bands": forecast_doc.get("has_confidence_bands", False),
        }
        if forecast_doc
        else None
    )
    return 200, item


def _list_forecast_slot_tags(serving: ContainerClient) -> set[str]:
    """List archived hourly forecast slot tags (cached 5 min) to avoid 404 probes."""
    if not hasattr(serving, "list_blobs"):
        return set()
    cache_key = f"{serving.container_name}:__forecast_slot_tags__"
    now = time.monotonic()
    hit = _MEM_CACHE.get(cache_key)
    if hit is not None and (now - hit[0]) < 300.0:
        return hit[1]
    tags: set[str] = set()
    try:
        for blob in serving.list_blobs(name_starts_with=FORECAST_SLOTS_PREFIX):
            name = getattr(blob, "name", "")
            if name.startswith(FORECAST_SLOTS_PREFIX) and name.endswith(".json"):
                tag = name[len(FORECAST_SLOTS_PREFIX) : -len(".json")]
                if len(tag) == 11:
                    tags.add(tag)
    except Exception:
        return set()
    _MEM_CACHE[cache_key] = (now, tags)
    return tags


def _download_compact_forecast_slot(
    serving: ContainerClient, slot_tag: str
) -> dict[str, tuple[float, int]] | None:
    """Download one archived hourly forecast snapshot and shrink it to {cp: (pred_occ, est_avail)}."""
    blob_name = f"{FORECAST_SLOTS_PREFIX}{slot_tag}.json"
    try:
        raw = serving.get_blob_client(blob_name).download_blob().readall()
        doc = json.loads(raw)
    except (ResourceNotFoundError, ValueError, OSError):
        return None
    preds = doc.get("predictions") if isinstance(doc, dict) else None
    if not isinstance(preds, dict):
        return None
    compact: dict[str, tuple[float, int]] = {}
    for cp_id, pred in preds.items():
        if not isinstance(pred, dict):
            continue
        p_occ = pred.get("predicted_occupancy_rate")
        p_avail = pred.get("estimated_available_lots")
        if p_occ is not None and p_avail is not None:
            compact[cp_id] = (round(float(p_occ), 4), int(p_avail))
    return compact


def _prefetch_forecast_slots(serving: ContainerClient, slot_tags: list[str]) -> None:
    """Populate bounded _FORECAST_SLOT_CACHE for missing immutable hourly forecast snapshots."""
    missing = [
        tag for tag in slot_tags if f"{serving.container_name}:{tag}" not in _FORECAST_SLOT_CACHE
    ]
    if not missing:
        return

    loaded: list[tuple[str, dict[str, tuple[float, int]] | None]]
    if len(missing) == 1:
        loaded = [(missing[0], _download_compact_forecast_slot(serving, missing[0]))]
    else:
        with ThreadPoolExecutor(max_workers=min(6, len(missing))) as pool:
            results = list(pool.map(lambda t: _download_compact_forecast_slot(serving, t), missing))
        loaded = list(zip(missing, results))

    for tag, compact in loaded:
        if compact is None:
            continue
        cache_key = f"{serving.container_name}:{tag}"
        if len(_FORECAST_SLOT_CACHE) >= _MAX_FORECAST_SLOT_CACHE and cache_key not in _FORECAST_SLOT_CACHE:
            oldest_key = next(iter(_FORECAST_SLOT_CACHE))
            _FORECAST_SLOT_CACHE.pop(oldest_key, None)
        _FORECAST_SLOT_CACHE[cache_key] = compact


def handle_carpark_history(
    serving: ContainerClient,
    carpark_id: str,
    hours: int = 48,
    lot_type: str = "C",
) -> tuple[int, dict[str, Any]]:
    cp_id = carpark_id.strip().upper()
    lt = (lot_type or "C").strip().upper()
    if lt not in ("C", "Y", "H"):
        lt = "C"
    hours = max(1, min(168, hours))

    if lt in ("Y", "H"):
        aux_hist = _cached_json(serving, AUX_HISTORY_BLOB, ttl_seconds=60.0, cache_missing=True)
        if not aux_hist or not isinstance(aux_hist.get("slots_by_type"), dict):
            return 404, {"error": "aux_history_unavailable", "lot_type": lt}
        slots = aux_hist["slots_by_type"].get(lt) or {}
        latest_str = aux_hist.get("latest_slot_sgt")
        if not latest_str or not slots:
            return 404, {"error": "aux_history_empty", "lot_type": lt}
        latest_dt = slot_floor_sgt(datetime.fromisoformat(latest_str))
        series_aux: list[dict[str, Any]] = []
        obs_pts = 0
        for offset in range(hours - 1, -1, -1):
            slot_dt = latest_dt - timedelta(hours=offset)
            key = slot_dt.isoformat(timespec="seconds")
            entry = slots.get(key, {}).get(cp_id)
            if entry:
                total, avail = int(entry[0]), int(entry[1])
                occ = round(1.0 - (avail / total), 6) if total > 0 else None
                obs_pts += 1
                series_aux.append({
                    "hour_slot_sgt": key,
                    "total_lots": total,
                    "lots_available": avail,
                    "occupancy_rate": occ,
                    "missing": False,
                    "predicted_occupancy_rate": None,
                    "predicted_available_lots": None,
                })
            else:
                series_aux.append({
                    "hour_slot_sgt": key,
                    "total_lots": None,
                    "lots_available": None,
                    "occupancy_rate": None,
                    "missing": True,
                    "predicted_occupancy_rate": None,
                    "predicted_available_lots": None,
                })
        if obs_pts == 0:
            return 404, {"error": "carpark_history_not_found", "carpark_number": cp_id, "lot_type": lt}
        return 200, {
            "carpark_number": cp_id,
            "lot_type": lt,
            "hours_requested": hours,
            "observed_hours": obs_pts,
            "missing_hours": hours - obs_pts,
            "latest_slot_sgt": latest_str,
            "forecast_accuracy": {"paired_hours": 0, "mae_lots": None, "mae_pp": None},
            "series": series_aux,
        }

    history_doc = _cached_json(serving, HISTORY_BLOB, ttl_seconds=60.0)
    if not history_doc:
        return 404, {"error": "history_unavailable"}
    slots = history_doc.get("slots", {})
    latest_str = history_doc.get("latest_slot_sgt")
    if not latest_str:
        return 404, {"error": "history_empty"}

    latest_dt = slot_floor_sgt(datetime.fromisoformat(latest_str))
    compact_doc = _cached_json(
        serving, RECENT_FORECASTS_COMPACT_BLOB, ttl_seconds=60.0, cache_missing=True
    )
    compact_slots = compact_doc.get("slots", {}) if isinstance(compact_doc, dict) else {}

    # Prefer the single 180 KB gzipped compact index; fall back to per-hour blobs only if any slot is missing
    slot_schedule: list[tuple[datetime, str, str | None]] = []
    missing_from_compact: list[str] = []
    for offset in range(hours - 1, -1, -1):
        slot_dt = latest_dt - timedelta(hours=offset)
        key = slot_dt.isoformat(timespec="seconds")
        issue_tag: str | None = None
        if offset < 48:
            cand = (slot_dt - timedelta(hours=1)).strftime("%Y%m%dT%H")
            if cand in compact_slots:
                issue_tag = cand
            else:
                missing_from_compact.append(cand)
                issue_tag = cand
        slot_schedule.append((slot_dt, key, issue_tag))

    if missing_from_compact:
        available_slot_tags = _list_forecast_slot_tags(serving)
        tags_to_load = [t for t in missing_from_compact if t in available_slot_tags]
        if tags_to_load:
            _prefetch_forecast_slots(serving, tags_to_load)

    series: list[dict[str, Any]] = []
    observed_points = 0
    abs_lot_errs: list[float] = []
    abs_pp_errs: list[float] = []

    for _, key, issue_tag in slot_schedule:
        pred_occ: float | None = None
        pred_avail: int | None = None
        if issue_tag is not None:
            compact_entry = compact_slots.get(issue_tag, {}).get(cp_id)
            if isinstance(compact_entry, (list, tuple)) and len(compact_entry) >= 2:
                pred_occ, pred_avail = float(compact_entry[0]), int(compact_entry[1])
            else:
                compact_slot = _FORECAST_SLOT_CACHE.get(f"{serving.container_name}:{issue_tag}")
                if compact_slot is not None and cp_id in compact_slot:
                    pred_occ, pred_avail = compact_slot[cp_id]

        entry = slots.get(key, {}).get(cp_id)
        if entry:
            total, avail = int(entry[0]), int(entry[1])
            occ = round(1.0 - (avail / total), 6) if total > 0 else None
            observed_points += 1
            if occ is not None and pred_occ is not None and pred_avail is not None:
                abs_lot_errs.append(abs(pred_avail - avail))
                abs_pp_errs.append(abs(pred_occ - occ) * 100.0)
            series.append({
                "hour_slot_sgt": key,
                "total_lots": total,
                "lots_available": avail,
                "occupancy_rate": occ,
                "missing": False,
                "predicted_occupancy_rate": pred_occ,
                "predicted_available_lots": pred_avail,
            })
        else:
            series.append({
                "hour_slot_sgt": key,
                "total_lots": None,
                "lots_available": None,
                "occupancy_rate": None,
                "missing": True,
                "predicted_occupancy_rate": pred_occ,
                "predicted_available_lots": pred_avail,
            })

    if observed_points == 0:
        return 404, {"error": "carpark_history_not_found", "carpark_number": cp_id}

    paired_hours = len(abs_lot_errs)
    return 200, {
        "carpark_number": cp_id,
        "hours_requested": hours,
        "observed_hours": observed_points,
        "missing_hours": hours - observed_points,
        "latest_slot_sgt": latest_str,
        "forecast_accuracy": {
            "paired_hours": paired_hours,
            "mae_lots": round(sum(abs_lot_errs) / paired_hours, 1) if paired_hours else None,
            "mae_pp": round(sum(abs_pp_errs) / paired_hours, 2) if paired_hours else None,
        },
        "series": series,
    }


def handle_carpark_forecast(
    serving: ContainerClient,
    models: ContainerClient,
    carpark_id: str,
) -> tuple[int, dict[str, Any]]:
    cp_id = carpark_id.strip().upper()
    forecast_doc = _load_latest_forecast(serving)
    if forecast_doc and cp_id in forecast_doc.get("predictions", {}):
        pred = forecast_doc["predictions"][cp_id]
        return 200, {
            **pred,
            "input_slot_sgt": forecast_doc.get("input_slot_sgt"),
            "target_slot_sgt": forecast_doc.get("target_slot_sgt"),
            "issued_at_utc": forecast_doc.get("issued_at_utc"),
            "is_expired": forecast_doc.get("is_expired"),
            "model_version": forecast_doc.get("model_version"),
            "model_type": forecast_doc.get("model_type"),
            "model_format": forecast_doc.get("model_format"),
            "supported_horizons_hours": forecast_doc.get("supported_horizons_hours", [1]),
            "has_confidence_bands": forecast_doc.get("has_confidence_bands", False),
            "weather_context": forecast_doc.get("weather_context"),
        }

    # On-demand single-carpark fallback scoring from feature_cache/latest.json
    fc = _cached_json(serving, LATEST_FEATURES_BLOB, ttl_seconds=30.0)
    if not fc or cp_id not in fc.get("carparks", {}):
        return 404, {"error": "carpark_not_found_in_feature_cache", "carpark_number": cp_id}
    bundle = load_active_model(models)
    catalog = _load_catalog(serving)
    weather = _load_live_weather(serving, refresh=False)
    scored = score_feature_cache(fc, bundle, catalog=catalog, weather=weather, carpark_ids=[cp_id])
    pred = scored["predictions"].get(cp_id)
    if not pred:
        return 404, {"error": "forecast_unavailable", "carpark_number": cp_id}
    return 200, {
        **pred,
        "input_slot_sgt": scored.get("input_slot_sgt"),
        "target_slot_sgt": scored.get("target_slot_sgt"),
        "issued_at_utc": scored.get("issued_at_utc"),
        "is_expired": scored.get("is_expired"),
        "model_version": scored.get("model_version"),
        "model_type": scored.get("model_type"),
        "model_format": scored.get("model_format"),
        "supported_horizons_hours": scored.get("supported_horizons_hours", [1]),
        "has_confidence_bands": scored.get("has_confidence_bands", False),
        "weather_context": scored.get("weather_context"),
    }


def handle_alternatives(serving: ContainerClient, params: dict[str, str]) -> tuple[int, dict[str, Any]]:
    pointer, current_map = _load_current_state(serving)
    catalog = _load_catalog(serving)
    forecast_doc = _load_latest_forecast(serving)
    anomalies = _load_sensor_anomalies(serving)
    preds = forecast_doc.get("predictions", {}) if forecast_doc else {}

    cp_id = (params.get("carpark_id") or "").strip().upper()
    radius_m = max(200.0, min(5000.0, float(params.get("radius_m") or 1000.0)))
    limit = max(1, min(10, int(params.get("limit") or 5)))
    include_constant_full = (params.get("include_constant_full") or "").lower() in ("1", "true", "yes")

    if cp_id:
        origin_meta = catalog.get(cp_id)
        if not origin_meta or origin_meta.get("lat") is None:
            return 404, {"error": "origin_carpark_coordinates_unavailable", "carpark_number": cp_id}
        origin_lat, origin_lon = float(origin_meta["lat"]), float(origin_meta["lon"])
    else:
        try:
            origin_lat = float(params["lat"])
            origin_lon = float(params["lon"])
        except (KeyError, ValueError):
            return 400, {"error": "provide_carpark_id_or_lat_lon"}

    candidates: list[dict[str, Any]] = []
    excluded_constant_full = 0
    for other_id, obs in current_map.items():
        if other_id == cp_id:
            continue
        meta = catalog.get(other_id)
        if not meta or meta.get("lat") is None or meta.get("lon") is None:
            continue
        dist = haversine_meters(origin_lat, origin_lon, float(meta["lat"]), float(meta["lon"]))
        if dist > radius_m:
            continue
        anom = anomalies.get(other_id)
        if not include_constant_full and anom and anom.get("flag") == "constant_full":
            excluded_constant_full += 1
            continue
        pred = preds.get(other_id)
        item = _build_carpark_item(other_id, obs, meta, pred, anom, include_explanation=False)
        est_lots = (
            pred.get("estimated_available_lots")
            if pred and pred.get("estimated_available_lots") is not None
            else item["lots_available"]
        )
        effective_occ = (
            pred.get("predicted_occupancy_rate")
            if pred and pred.get("predicted_occupancy_rate") is not None
            else item["occupancy_rate"]
        )
        # Rank higher availability + lower distance (explicit transparent score)
        avail_score = min(1.0, (est_lots or 0) / 100.0)
        dist_penalty = dist / radius_m
        score = round(avail_score * 0.7 + (1.0 - dist_penalty) * 0.3, 4)
        item["distance_m"] = round(dist, 1)
        item["ranking_score"] = score
        item["ranking_basis"] = "forecast_available_lots" if (pred and pred.get("estimated_available_lots") is not None) else "observed_available_lots"
        item["effective_occupancy_rate"] = effective_occ
        candidates.append(item)

    candidates.sort(key=lambda c: (-c["ranking_score"], c["distance_m"]))
    return 200, {
        "origin": {"carpark_number": cp_id or None, "lat": origin_lat, "lon": origin_lon},
        "radius_m": radius_m,
        "source_time_utc": pointer.get("source_time_utc") if pointer else None,
        "excluded_constant_full_count": excluded_constant_full,
        "note": "Distances are straight-line (Haversine); constant-full static sensors within radius are excluded by default.",
        "alternatives": candidates[:limit],
    }


def handle_summary(serving: ContainerClient, gold: ContainerClient) -> dict[str, Any]:
    pointer, current_map = _load_current_state(serving)
    forecast_doc = _load_latest_forecast(serving)
    weather = _load_live_weather(serving, refresh=False)
    version_sig = (
        pointer.get("source_time_utc") if pointer else None,
        forecast_doc.get("issued_at_utc") if forecast_doc else None,
        forecast_doc.get("is_expired") if forecast_doc else None,
        weather.get("timestamp_sgt") if weather else None,
    )
    resp_key = f"summary:{serving.container_name}:{version_sig}"

    def _build() -> dict[str, Any]:
        gold_analytics = _cached_json(gold, GOLD_ANALYTICS_SUMMARY_BLOB, ttl_seconds=300.0)
        anomalies = _load_sensor_anomalies(serving)
        constant_full_ids = sorted(cp for cp, info in anomalies.items() if info["flag"] == "constant_full")
        constant_empty_ids = sorted(cp for cp, info in anomalies.items() if info["flag"] == "constant_empty")

        total_lots_sum = 0
        avail_lots_sum = 0
        near_full = 0
        ample = 0
        for obs in current_map.values():
            t = int(obs["total_lots"])
            a = int(obs["lots_available"])
            total_lots_sum += t
            avail_lots_sum += a
            occ = 1.0 - (a / t) if t > 0 else 0.0
            if occ >= 0.90:
                near_full += 1
            elif occ <= 0.60:
                ample += 1

        cw_occ = (
            round((total_lots_sum - avail_lots_sum) / total_lots_sum, 6)
            if total_lots_sum > 0
            else None
        )

        # Also derive rolling 24h island-wide trend from the 169h window for live dashboard sparkline
        recent_trend: list[dict[str, Any]] = []
        history_doc = _cached_json(serving, HISTORY_BLOB, ttl_seconds=60.0)
        if history_doc and history_doc.get("slots"):
            slots = history_doc["slots"]
            for skey in sorted(slots.keys())[-24:]:
                obs_map = slots[skey]
                t_sum = sum(int(v[0]) for v in obs_map.values())
                a_sum = sum(int(v[1]) for v in obs_map.values())
                recent_trend.append({
                    "hour_slot_sgt": skey,
                    "carparks_observed": len(obs_map),
                    "total_lots": t_sum,
                    "lots_available": a_sum,
                    "occupancy_rate": round((t_sum - a_sum) / t_sum, 6) if t_sum > 0 else None,
                })

        return {
            "source_time_utc": pointer.get("source_time_utc") if pointer else None,
            "carparks_observed": len(current_map),
            "total_lots": total_lots_sum,
            "lots_available": avail_lots_sum,
            "capacity_weighted_occupancy": cw_occ,
            "near_full_carparks": near_full,
            "ample_availability_carparks": ample,
            "weather": weather,
            "data_quality": {
                "window_hours": 72,
                "min_observed_hours": 48,
                "constant_full_carparks": len(constant_full_ids),
                "constant_empty_carparks": len(constant_empty_ids),
                "sample_constant_full_ids": constant_full_ids[:10],
            },
            "forecast_summary": {
                "input_slot_sgt": forecast_doc.get("input_slot_sgt"),
                "target_slot_sgt": forecast_doc.get("target_slot_sgt"),
                "is_expired": forecast_doc.get("is_expired"),
                "scored_count": forecast_doc.get("scored_count"),
                "cohort_scored_count": forecast_doc.get("cohort_scored_count"),
                "model_version": forecast_doc.get("model_version"),
                "model_type": forecast_doc.get("model_type"),
                "supported_horizons_hours": forecast_doc.get("supported_horizons_hours", [1]),
                "has_confidence_bands": forecast_doc.get("has_confidence_bands", False),
            }
            if forecast_doc
            else None,
            "recent_24h_trend": recent_trend,
            "gold_analytics": gold_analytics,
        }

    return _cached_response(resp_key, ttl_seconds=30.0, builder=_build)


def handle_model_health(serving: ContainerClient, models: ContainerClient) -> dict[str, Any]:
    bundle = load_active_model(models)
    drift = _cached_json(serving, DRIFT_REPORT_BLOB, ttl_seconds=30.0)
    aux_summary = _cached_json(models, AUX_SUMMARY_BLOB, ttl_seconds=120.0, cache_missing=True)
    aux_forecast = _load_latest_aux_forecast(serving)
    manifest = bundle["manifest"]
    active_model: dict[str, Any] = {
        "model_version": bundle["model_version"],
        "model_type": bundle["model_type"],
        "model_format": bundle["model_format"],
        "model_blob": bundle["model_blob"],
        "registered_at_utc": manifest.get("registered_at_utc") or manifest.get("promoted_at_utc"),
        "features": bundle["features"],
        "cohort_size": len(bundle["cohort"]),
        "cohort_scope": manifest.get("cohort_scope"),
        "supported_horizons_hours": bundle.get("supported_horizons_hours", [1]),
        "enrichment_sources": manifest.get("enrichment_sources"),
        "live_compaction": manifest.get("live_compaction"),
        "excluded_static_carparks": manifest.get("excluded_static_carparks"),
        "feature_importance_gain_pct": manifest.get("feature_importance_gain_pct"),
        "validation": manifest.get("validation"),
        "test": manifest.get("test"),
        "multi_horizon": manifest.get("multi_horizon"),
        "legacy_200_benchmark": manifest.get("legacy_200_benchmark"),
        "model_comparison": manifest.get("model_comparison"),
        "promotion_decision": manifest.get("promotion_decision"),
    }
    aux_models_out: dict[str, Any] | None = None
    if isinstance(aux_summary, dict) and isinstance(aux_summary.get("lot_types"), dict):
        live_meta = (aux_forecast.get("meta_by_type") or {}) if isinstance(aux_forecast, dict) else {}
        aux_models_out = {
            "updated_at_utc": aux_summary.get("updated_at_utc"),
            "run_uuid": aux_summary.get("run_uuid"),
            "live_input_slot_sgt": aux_forecast.get("input_slot_sgt") if isinstance(aux_forecast, dict) else None,
            "lot_types": {
                lt: {
                    **info,
                    "live_scored_count": (live_meta.get(lt) or {}).get("scored_count"),
                    "live_total_carparks": (live_meta.get(lt) or {}).get("total_carparks"),
                }
                for lt, info in aux_summary["lot_types"].items()
            },
        }
    return {
        "active_model": active_model,
        "aux_models": aux_models_out,
        "drift_report": drift,
    }


def handle_run_inference_batch(serving: ContainerClient, models: ContainerClient) -> dict[str, Any]:
    fc_raw = serving.get_blob_client(LATEST_FEATURES_BLOB).download_blob().readall()
    fc = json.loads(fc_raw)
    bundle = load_active_model(models)
    catalog = _load_catalog(serving)
    weather = _load_live_weather(serving, refresh=True)
    forecast_doc = score_feature_cache(fc, bundle, catalog=catalog, weather=weather)
    pub = publish_hourly_forecast_snapshot(serving, forecast_doc)

    # Also score & publish Motorcycle ('Y') and Heavy Vehicle ('H') multi-horizon forecasts when available
    aux_pub: dict[str, Any] = {"aux_forecast_publish_status": "skipped_unavailable"}
    try:
        aux_bundles = load_active_aux_models(models)
        if aux_bundles:
            aux_fc_raw = serving.get_blob_client(AUX_LATEST_FEATURES_BLOB).download_blob().readall()
            aux_fc = json.loads(aux_fc_raw)
            aux_forecast_doc = score_aux_feature_cache(
                aux_fc, aux_bundles, catalog=catalog, weather=weather
            )
            aux_pub = publish_aux_forecast_snapshot(serving, aux_forecast_doc)
    except Exception as exc:
        aux_pub = {"aux_forecast_publish_status": f"skipped:{type(exc).__name__}"}

    _MEM_CACHE.pop(f"{serving.container_name}:{FORECAST_LATEST_BLOB}", None)
    _MEM_CACHE.pop(f"{serving.container_name}:{AUX_FORECAST_LATEST_BLOB}", None)
    _RESP_CACHE.clear()
    return {
        **pub,
        **aux_pub,
        "input_slot_sgt": forecast_doc.get("input_slot_sgt"),
        "target_slot_sgt": forecast_doc.get("target_slot_sgt"),
        "weather_context": forecast_doc.get("weather_context"),
    }


def handle_run_drift_check(serving: ContainerClient, models: ContainerClient) -> dict[str, Any]:
    fc_raw = serving.get_blob_client(LATEST_FEATURES_BLOB).download_blob().readall()
    fc = json.loads(fc_raw)
    slots, _ = load_hourly_window(serving)
    bundle = load_active_model(models)
    report = compute_drift_report(
        serving=serving,
        active_bundle=bundle,
        feature_cache_doc=fc,
        hourly_slots=slots,
    )
    _MEM_CACHE.pop(f"{serving.container_name}:{DRIFT_REPORT_BLOB}", None)
    _RESP_CACHE.clear()
    return report
