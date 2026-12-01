"""Dual-format inference engine supporting LightGBM (model.txt) and scikit-learn HGB (model.joblib).

Loads the active promoted model and optional v2 auxiliary models (multi-horizon +2h/+3h
point forecasts and P10/P90 quantile confidence bands) from ADLS Gen2 `models/active/`
with verified SHA-256 and ETag-based hot-reload. Enriches feature vectors with HDB
metadata, Singapore MOM public holidays, and live NEA rainfall when required by the
active model schema, computes LightGBM TreeSHAP (`pred_contrib=True`) explanations,
and persists immutable hourly forecast snapshots for prospective drift monitoring.
"""

from __future__ import annotations

import io
import gzip
import json
import threading
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from typing import TYPE_CHECKING, Any

import numpy as np

from enrichment import (
    ENRICHMENT_FEATURES,
    SGT,
    SPATIAL_V3_FEATURES,
    build_carpark_neighbor_map,
    compute_spatial_spillover_for_slot,
    enrich_feature_row,
    format_prediction_explanation,
)

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

ACTIVE_MANIFEST_BLOB = "active/manifest.json"
ACTIVE_SCHEMA_BLOB = "active/feature_schema.json"
FALLBACK_CANDIDATE_MANIFEST = (
    "registry/hdb-hourly-hgb/candidates/5837c9ec-2434-4c03-bdc0-1a8a74a5f163/manifest.json"
)
FORECAST_LATEST_BLOB = "forecasts/latest.json"
AUX_FORECAST_LATEST_BLOB = "forecasts/aux_latest.json"
AUX_ACTIVE_PREFIX = "active_aux"
AUX_SUMMARY_BLOB = "active_aux/summary.json"
AUX_LOT_TYPES = ("Y", "H")

_ENRICHMENT_SET = set(ENRICHMENT_FEATURES) | set(SPATIAL_V3_FEATURES)
_SPATIAL_SET = set(SPATIAL_V3_FEATURES)
_LOCK = threading.Lock()
_CACHED_MODEL: dict[str, Any] = {}
_CACHED_AUX_MODELS: dict[str, dict[str, Any]] = {}


def _strip_models_prefix(path: str) -> str:
    """Convert abfss://models@.../<blob> or relative models/<blob> to container blob name."""
    if path.startswith("abfss://"):
        parts = path.split(".dfs.core.windows.net/", 1)
        if len(parts) == 2:
            return parts[1].lstrip("/")
    if path.startswith("models/"):
        return path[len("models/"):]
    return path.lstrip("/")


def _load_estimator(model_bytes: bytes, model_format: str, model_blob: str):
    fmt = (model_format or "").lower()
    if fmt == "lightgbm_txt" or model_blob.endswith(".txt"):
        import lightgbm as lgb

        booster = lgb.Booster(model_str=model_bytes.decode("utf-8"))
        return "lightgbm_txt", booster

    import joblib

    loaded = joblib.load(io.BytesIO(model_bytes))
    if isinstance(loaded, dict):
        estimator = loaded.get("estimator") or loaded.get("model") or loaded
    else:
        estimator = loaded
    return "sklearn_joblib", estimator


def load_active_model(models_container: ContainerClient) -> dict[str, Any]:
    """Load (or return cached) active model bundle + optional v2 auxiliary models with ETag reload."""
    from azure.core.exceptions import ResourceNotFoundError

    manifest_blob_name = ACTIVE_MANIFEST_BLOB
    try:
        props = models_container.get_blob_client(manifest_blob_name).get_blob_properties()
    except ResourceNotFoundError:
        manifest_blob_name = FALLBACK_CANDIDATE_MANIFEST
        props = models_container.get_blob_client(manifest_blob_name).get_blob_properties()

    etag = props.etag
    with _LOCK:
        if _CACHED_MODEL.get("manifest_blob") == manifest_blob_name and _CACHED_MODEL.get("etag") == etag:
            return _CACHED_MODEL

    manifest_raw = models_container.get_blob_client(manifest_blob_name).download_blob().readall()
    manifest = json.loads(manifest_raw)

    # Load feature_schema.json if present alongside manifest
    schema = None
    schema_blob = manifest.get("feature_schema_blob") or (
        ACTIVE_SCHEMA_BLOB if manifest_blob_name == ACTIVE_MANIFEST_BLOB else None
    )
    if schema_blob:
        try:
            schema_raw = models_container.get_blob_client(_strip_models_prefix(schema_blob)).download_blob().readall()
            schema = json.loads(schema_raw)
        except ResourceNotFoundError:
            schema = None

    model_blob = _strip_models_prefix(manifest.get("model_blob") or manifest["model_path"])
    model_bytes = models_container.get_blob_client(model_blob).download_blob().readall()
    expected_sha = manifest.get("model_sha256")
    if expected_sha and sha256(model_bytes).hexdigest() != expected_sha:
        raise ValueError(f"Model artifact SHA-256 mismatch for {model_blob}")

    model_format, estimator = _load_estimator(model_bytes, manifest.get("model_format", ""), model_blob)
    features = (schema.get("features") if schema else None) or manifest["features"]
    cohort = set(manifest.get("cohort") or [])

    # Load optional v2 auxiliary LightGBM models (quantile bands + +2h/+3h horizons)
    aux_estimators: dict[str, Any] = {}
    for aux_key, aux_path in (manifest.get("auxiliary_models") or {}).items():
        if not aux_path:
            continue
        aux_blob = _strip_models_prefix(str(aux_path))
        try:
            aux_bytes = models_container.get_blob_client(aux_blob).download_blob().readall()
            _, aux_est = _load_estimator(aux_bytes, "lightgbm_txt", aux_blob)
            aux_estimators[aux_key] = aux_est
        except ResourceNotFoundError:
            continue

    supported_horizons = [1]
    if "h2_point" in aux_estimators:
        supported_horizons.append(2)
    if "h3_point" in aux_estimators:
        supported_horizons.append(3)

    bundle = {
        "manifest_blob": manifest_blob_name,
        "etag": etag,
        "manifest": manifest,
        "feature_schema": schema,
        "model_blob": model_blob,
        "model_format": model_format,
        "model_type": manifest.get("model_type", model_format),
        "model_version": str(manifest.get("model_version", "unknown")),
        "estimator": estimator,
        "auxiliary_estimators": aux_estimators,
        "supported_horizons_hours": supported_horizons,
        "features": list(features),
        "cohort": cohort,
        "loaded_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    with _LOCK:
        _CACHED_MODEL.clear()
        _CACHED_MODEL.update(bundle)
    return bundle


def _predict_estimator(estimator: Any, matrix: np.ndarray) -> np.ndarray:
    preds = estimator.predict(matrix)
    return np.clip(np.asarray(preds, dtype=np.float64), 0.0, 1.0)


def _predict_matrix(bundle: dict[str, Any], matrix: np.ndarray) -> np.ndarray:
    return _predict_estimator(bundle["estimator"], matrix)


def _build_confidence_band(
    point: float,
    est_avail: int,
    p10_raw: float | None,
    p90_raw: float | None,
    total: int,
) -> dict[str, Any] | None:
    """Enforce monotonic P10 <= point <= P90 occupancy band and matching available-lot bounds."""
    if p10_raw is None or p90_raw is None:
        return None
    lo = max(0.0, min(point, p10_raw, p90_raw))
    hi = min(1.0, max(point, p10_raw, p90_raw))
    # Higher occupancy -> fewer available lots; lower occupancy -> more available lots
    avail_low = max(0, min(est_avail, int(round(total * (1.0 - hi)))))
    avail_high = max(est_avail, min(total, int(round(total * (1.0 - lo)))))
    return {
        "occupancy_p10": round(lo, 6),
        "occupancy_p90": round(hi, 6),
        "available_lots_low": avail_low,
        "available_lots_high": avail_high,
        "interval_width_pp": round((hi - lo) * 100.0, 2),
    }


def _compute_treeshap_matrix(bundle: dict[str, Any], matrix: np.ndarray) -> np.ndarray | None:
    if bundle.get("model_format") != "lightgbm_txt":
        return None
    try:
        contribs = bundle["estimator"].predict(matrix, pred_contrib=True)
    except (TypeError, ValueError, AttributeError):
        return None
    arr = np.asarray(contribs, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[0] != matrix.shape[0]:
        return None
    return arr


def score_feature_cache(
    feature_cache_doc: dict[str, Any],
    bundle: dict[str, Any],
    *,
    catalog: dict[str, dict[str, Any]] | None = None,
    weather: dict[str, Any] | None = None,
    carpark_ids: list[str] | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Score carparks from `feature_cache/latest.json` using the active model (+ v2 horizons/quantiles/SHAP)."""
    now = now_utc or datetime.now(timezone.utc)
    features_order: list[str] = bundle["features"]
    cohort: set[str] = bundle["cohort"]
    aux: dict[str, Any] = bundle.get("auxiliary_estimators") or {}
    needs_enrichment = any(col in _ENRICHMENT_SET for col in features_order)
    needs_spatial = any(col in _SPATIAL_SET for col in features_order)

    all_carparks: dict[str, dict[str, Any]] = feature_cache_doc.get("carparks", {})
    target_ids = carpark_ids if carpark_ids is not None else sorted(all_carparks.keys())

    spillover_map: dict[str, tuple[float, float]] = {}
    if needs_spatial and catalog:
        neighbor_map = build_carpark_neighbor_map(catalog, k=3, max_distance_m=1500.0)
        spillover_map = compute_spatial_spillover_for_slot(all_carparks, neighbor_map)

    input_sgt_str = feature_cache_doc.get("input_slot_sgt")
    try:
        input_slot_dt = datetime.fromisoformat(input_sgt_str) if input_sgt_str else now.astimezone(SGT)
    except ValueError:
        input_slot_dt = now.astimezone(SGT)

    target_utc_str = feature_cache_doc.get("target_slot_utc")
    is_expired = False
    if target_utc_str:
        try:
            is_expired = now >= datetime.fromisoformat(target_utc_str)
        except ValueError:
            is_expired = False

    eligible_ids: list[str] = []
    matrix_rows: list[list[float]] = []
    results: dict[str, dict[str, Any]] = {}

    for cp in target_ids:
        feat = all_carparks.get(cp)
        if feat is None:
            continue
        row = (
            enrich_feature_row(
                feat,
                meta=(catalog or {}).get(cp),
                slot_dt=input_slot_dt,
                weather=weather,
                spillover=spillover_map.get(cp),
            )
            if needs_enrichment
            else feat
        )
        missing = [col for col in features_order if row.get(col) is None]
        if missing:
            results[cp] = {
                "carpark_number": cp,
                "eligibility": "insufficient_history",
                "in_trained_cohort": cp in cohort if cohort else True,
                "missing_features": missing,
                "current_occupancy_rate": feat.get("occupancy_rate"),
                "current_lots_available": feat.get("lots_available"),
                "total_lots": feat.get("total_lots"),
                "predicted_occupancy_rate": None,
                "estimated_available_lots": None,
            }
            continue
        eligible_ids.append(cp)
        matrix_rows.append([float(row[col]) for col in features_order])

    supported_horizons = [1]
    if "h2_point" in aux:
        supported_horizons.append(2)
    if "h3_point" in aux:
        supported_horizons.append(3)

    if matrix_rows:
        x = np.asarray(matrix_rows, dtype=np.float32)
        preds_h1 = _predict_matrix(bundle, x)
        h1_p10 = _predict_estimator(aux["h1_p10"], x) if "h1_p10" in aux else None
        h1_p90 = _predict_estimator(aux["h1_p90"], x) if "h1_p90" in aux else None

        horizon_arrays: dict[int, tuple[np.ndarray, np.ndarray | None, np.ndarray | None]] = {}
        for h in (2, 3):
            pt_key = f"h{h}_point"
            if pt_key in aux:
                horizon_arrays[h] = (
                    _predict_estimator(aux[pt_key], x),
                    _predict_estimator(aux[f"h{h}_p10"], x) if f"h{h}_p10" in aux else None,
                    _predict_estimator(aux[f"h{h}_p90"], x) if f"h{h}_p90" in aux else None,
                )

        contribs_matrix = _compute_treeshap_matrix(bundle, x)
        slot_targets = {
            h: (input_slot_dt + timedelta(hours=h)).isoformat(timespec="seconds")
            for h in (1, 2, 3)
        }

        for idx, cp in enumerate(eligible_ids):
            feat = all_carparks[cp]
            total = int(feat["total_lots"])
            curr_avail = int(feat["lots_available"])
            pred_occ = float(preds_h1[idx])
            est_avail = max(0, min(total, int(round(total * (1.0 - pred_occ)))))
            in_cohort = (cp in cohort) if cohort else True

            band_h1 = _build_confidence_band(
                pred_occ,
                est_avail,
                float(h1_p10[idx]) if h1_p10 is not None else None,
                float(h1_p90[idx]) if h1_p90 is not None else None,
                total,
            )

            horizons: dict[str, dict[str, Any]] | None = None
            if horizon_arrays or band_h1 is not None:
                horizons = {
                    "1h": {
                        "horizon_hours": 1,
                        "target_slot_sgt": slot_targets[1],
                        "predicted_occupancy_rate": round(pred_occ, 6),
                        "estimated_available_lots": est_avail,
                        "predicted_delta_lots": est_avail - curr_avail,
                        "confidence_band": band_h1,
                    }
                }
                for h, (pt_arr, p10_arr, p90_arr) in horizon_arrays.items():
                    ph = float(pt_arr[idx])
                    est_h = max(0, min(total, int(round(total * (1.0 - ph)))))
                    band_h = _build_confidence_band(
                        ph,
                        est_h,
                        float(p10_arr[idx]) if p10_arr is not None else None,
                        float(p90_arr[idx]) if p90_arr is not None else None,
                        total,
                    )
                    horizons[f"{h}h"] = {
                        "horizon_hours": h,
                        "target_slot_sgt": slot_targets[h],
                        "predicted_occupancy_rate": round(ph, 6),
                        "estimated_available_lots": est_h,
                        "predicted_delta_lots": est_h - curr_avail,
                        "confidence_band": band_h,
                    }

            explanation = (
                format_prediction_explanation(features_order, contribs_matrix[idx].tolist(), top_k=3)
                if contribs_matrix is not None
                else None
            )

            entry: dict[str, Any] = {
                "carpark_number": cp,
                "eligibility": "eligible" if in_cohort else "out_of_cohort_scored",
                "in_trained_cohort": in_cohort,
                "current_occupancy_rate": round(float(feat["occupancy_rate"]), 6),
                "current_lots_available": curr_avail,
                "total_lots": total,
                "predicted_occupancy_rate": round(pred_occ, 6),
                "estimated_available_lots": est_avail,
                "predicted_delta_lots": est_avail - curr_avail,
            }
            if band_h1 is not None:
                entry["confidence_band"] = band_h1
            if horizons is not None:
                entry["horizons"] = horizons
            if explanation is not None:
                entry["explanation"] = explanation
            results[cp] = entry

    weather_context = (
        {
            "timestamp_sgt": weather.get("timestamp_sgt"),
            "rainfall_island_mean_mm": weather.get("rainfall_island_mean_mm"),
            "is_raining": weather.get("is_raining"),
            "raining_stations": weather.get("raining_stations"),
            "station_count": weather.get("station_count"),
        }
        if weather
        else None
    )

    return {
        "schema_version": 2 if (aux or needs_enrichment) else 1,
        "issued_at_utc": now.isoformat(timespec="seconds"),
        "input_slot_sgt": input_sgt_str,
        "input_slot_utc": feature_cache_doc.get("input_slot_utc"),
        "target_slot_sgt": feature_cache_doc.get("target_slot_sgt"),
        "target_slot_utc": target_utc_str,
        "is_expired": is_expired,
        "model_version": bundle["model_version"],
        "model_type": bundle["model_type"],
        "model_format": bundle["model_format"],
        "supported_horizons_hours": supported_horizons,
        "has_confidence_bands": bool("h1_p10" in aux and "h1_p90" in aux),
        "weather_context": weather_context,
        "scored_count": len(eligible_ids),
        "total_carparks": len(results),
        "cohort_scored_count": sum(1 for r in results.values() if r["eligibility"] == "eligible"),
        "predictions": results,
    }


def publish_hourly_forecast_snapshot(
    serving_container: ContainerClient,
    forecast_doc: dict[str, Any],
) -> dict[str, Any]:
    """Persist the scored forecast snapshot for API serving and retrospective drift auditing."""
    from azure.storage.blob import ContentSettings

    plain_json = ContentSettings(content_type="application/json")
    input_slot_sgt = forecast_doc.get("input_slot_sgt")
    if not input_slot_sgt:
        return {"forecast_publish_status": "skipped_no_slot"}

    slot_tag = datetime.fromisoformat(input_slot_sgt).strftime("%Y%m%dT%H")
    slot_blob = f"forecasts/slots/slot={slot_tag}.json"
    payload = json.dumps(forecast_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    digest = sha256(payload).hexdigest()

    # Keep first issued forecast per exact hour immutable for honest prospective evaluation
    client = serving_container.get_blob_client(slot_blob)
    if not client.exists():
        client.upload_blob(
            payload,
            overwrite=False,
            content_settings=plain_json,
            metadata={"sha256": digest, "model_version": forecast_doc["model_version"]},
        )
        slot_status = "archived_new_hour"
    else:
        slot_status = "hour_already_issued"

    serving_container.get_blob_client(FORECAST_LATEST_BLOB).upload_blob(
        payload,
        overwrite=True,
        content_settings=plain_json,
        metadata={"sha256": digest, "input_slot_sgt": input_slot_sgt},
    )

    # Maintain a single rolling 48h compact prediction index (~180 KB gzipped) for sub-200ms /history cold reads
    try:
        compact_blob = "forecasts/recent_48h_compact.json.gz"
        compact_client = serving_container.get_blob_client(compact_blob)
        compact_slots: dict[str, dict[str, list[Any]]] = {}
        try:
            raw_gz = compact_client.download_blob().readall()
            existing = json.loads(gzip.decompress(raw_gz))
            if isinstance(existing, dict) and isinstance(existing.get("slots"), dict):
                compact_slots = existing["slots"]
        except Exception:
            compact_slots = {}

        if slot_tag not in compact_slots:
            slot_compact: dict[str, list[Any]] = {}
            for cp_id, pred in (forecast_doc.get("predictions") or {}).items():
                p_occ = pred.get("predicted_occupancy_rate")
                p_avail = pred.get("estimated_available_lots")
                if p_occ is not None and p_avail is not None:
                    slot_compact[cp_id] = [round(float(p_occ), 4), int(p_avail)]
            compact_slots[slot_tag] = slot_compact
            if len(compact_slots) > 48:
                keep_keys = sorted(compact_slots.keys())[-48:]
                compact_slots = {k: compact_slots[k] for k in keep_keys}
            gz_bytes = gzip.compress(
                json.dumps({"schema_version": 1, "slots": compact_slots}, separators=(",", ":")).encode("utf-8"),
                compresslevel=6,
            )
            compact_client.upload_blob(
                gz_bytes,
                overwrite=True,
                content_settings=ContentSettings(content_type="application/gzip"),
            )
    except Exception:
        pass

    return {
        "forecast_publish_status": slot_status,
        "slot_blob": slot_blob,
        "scored_count": forecast_doc["scored_count"],
        "model_version": forecast_doc["model_version"],
        "supported_horizons_hours": forecast_doc.get("supported_horizons_hours", [1]),
        "has_confidence_bands": forecast_doc.get("has_confidence_bands", False),
    }


def _normalize_aux_model_key(raw_key: str) -> str:
    if raw_key == "h2":
        return "h2_point"
    if raw_key == "h3":
        return "h3_point"
    return raw_key


def load_active_aux_models(models_container: ContainerClient) -> dict[str, dict[str, Any]]:
    """Load ETag-cached Motorcycle ('Y') and Heavy Vehicle ('H') model bundles from `models/active_aux/`."""
    from azure.core.exceptions import ResourceNotFoundError

    bundles: dict[str, dict[str, Any]] = {}
    for lt in AUX_LOT_TYPES:
        manifest_blob_name = f"{AUX_ACTIVE_PREFIX}/{lt}/manifest.json"
        try:
            props = models_container.get_blob_client(manifest_blob_name).get_blob_properties()
        except ResourceNotFoundError:
            continue

        etag = props.etag
        with _LOCK:
            cached = _CACHED_AUX_MODELS.get(lt)
            if cached and cached.get("etag") == etag:
                bundles[lt] = cached
                continue

        manifest_raw = models_container.get_blob_client(manifest_blob_name).download_blob().readall()
        manifest = json.loads(manifest_raw)
        model_blob = _strip_models_prefix(manifest.get("model_blob") or f"{AUX_ACTIVE_PREFIX}/{lt}/model.txt")
        model_bytes = models_container.get_blob_client(model_blob).download_blob().readall()
        expected_sha = manifest.get("model_sha256")
        if expected_sha and sha256(model_bytes).hexdigest() != expected_sha:
            raise ValueError(f"Auxiliary model SHA-256 mismatch for {model_blob}")

        model_format, estimator = _load_estimator(model_bytes, manifest.get("model_format", "lightgbm_txt"), model_blob)
        aux_estimators: dict[str, Any] = {}
        for raw_key, aux_meta in (manifest.get("auxiliary_models") or {}).items():
            aux_path = aux_meta.get("blob") if isinstance(aux_meta, dict) else aux_meta
            if not aux_path:
                continue
            aux_blob = _strip_models_prefix(str(aux_path))
            try:
                aux_bytes = models_container.get_blob_client(aux_blob).download_blob().readall()
                _, aux_est = _load_estimator(aux_bytes, "lightgbm_txt", aux_blob)
                aux_estimators[_normalize_aux_model_key(raw_key)] = aux_est
            except ResourceNotFoundError:
                continue

        supported_horizons = [1]
        if "h2_point" in aux_estimators:
            supported_horizons.append(2)
        if "h3_point" in aux_estimators:
            supported_horizons.append(3)

        bundle = {
            "lot_type": lt,
            "manifest_blob": manifest_blob_name,
            "etag": etag,
            "manifest": manifest,
            "model_blob": model_blob,
            "model_format": model_format,
            "model_type": manifest.get("model_type", "LightGBM"),
            "model_version": str(manifest.get("model_version", f"aux-{lt.lower()}")),
            "estimator": estimator,
            "auxiliary_estimators": aux_estimators,
            "supported_horizons_hours": supported_horizons,
            "features": list(manifest.get("features") or []),
            "cohort": set(manifest.get("cohort") or []),
            "loaded_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        with _LOCK:
            _CACHED_AUX_MODELS[lt] = bundle
        bundles[lt] = bundle
    return bundles


def score_aux_feature_cache(
    aux_fc_doc: dict[str, Any],
    aux_bundles: dict[str, dict[str, Any]],
    *,
    catalog: dict[str, dict[str, Any]] | None = None,
    weather: dict[str, Any] | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Score Motorcycle ('Y') and Heavy Vehicle ('H') carparks from `feature_cache/aux_latest.json`."""
    now = now_utc or datetime.now(timezone.utc)
    carparks_by_type = aux_fc_doc.get("carparks_by_type") or {}
    predictions_by_type: dict[str, dict[str, Any]] = {}
    meta_by_type: dict[str, dict[str, Any]] = {}

    for lt, bundle in aux_bundles.items():
        cp_feats = carparks_by_type.get(lt) or {}
        if not cp_feats:
            continue
        cohort = set(bundle.get("cohort") or ())
        dynamic_feats: dict[str, dict[str, Any]] = {}
        static_entries: dict[str, dict[str, Any]] = {}
        for cp, feat in cp_feats.items():
            std24 = feat.get("rolling_std_24h")
            is_dynamic_live = std24 is not None and float(std24) >= 0.005
            if cp in cohort or is_dynamic_live or not cohort:
                dynamic_feats[cp] = feat
            else:
                static_entries[cp] = {
                    "carpark_number": cp,
                    "eligibility": "static_season_counter",
                    "in_trained_cohort": False,
                    "current_occupancy_rate": feat.get("occupancy_rate"),
                    "current_lots_available": feat.get("lots_available"),
                    "total_lots": feat.get("total_lots"),
                    "predicted_occupancy_rate": None,
                    "estimated_available_lots": None,
                }

        single_fc = {
            "input_slot_sgt": aux_fc_doc.get("input_slot_sgt"),
            "input_slot_utc": aux_fc_doc.get("input_slot_utc"),
            "target_slot_sgt": aux_fc_doc.get("target_slot_sgt"),
            "target_slot_utc": aux_fc_doc.get("target_slot_utc"),
            "carparks": dynamic_feats,
        }
        scored = score_feature_cache(
            single_fc,
            bundle,
            catalog=catalog,
            weather=weather,
            now_utc=now,
        )
        merged_preds = {**static_entries, **(scored.get("predictions") or {})}
        predictions_by_type[lt] = merged_preds
        meta_by_type[lt] = {
            "model_version": scored.get("model_version"),
            "model_type": scored.get("model_type"),
            "scored_count": scored.get("scored_count", 0),
            "cohort_scored_count": scored.get("cohort_scored_count", 0),
            "static_season_count": len(static_entries),
            "total_carparks": len(merged_preds),
            "supported_horizons_hours": scored.get("supported_horizons_hours", [1]),
            "has_confidence_bands": scored.get("has_confidence_bands", False),
        }

    return {
        "schema_version": 1,
        "issued_at_utc": now.isoformat(timespec="seconds"),
        "input_slot_sgt": aux_fc_doc.get("input_slot_sgt"),
        "input_slot_utc": aux_fc_doc.get("input_slot_utc"),
        "target_slot_sgt": aux_fc_doc.get("target_slot_sgt"),
        "target_slot_utc": aux_fc_doc.get("target_slot_utc"),
        "meta_by_type": meta_by_type,
        "predictions_by_type": predictions_by_type,
    }


def publish_aux_forecast_snapshot(
    serving_container: ContainerClient,
    aux_forecast_doc: dict[str, Any],
) -> dict[str, Any]:
    """Persist scored Motorcycle ('Y') and Heavy ('H') forecasts to `serving/forecasts/aux_latest.json`."""
    from azure.storage.blob import ContentSettings

    payload = json.dumps(aux_forecast_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    serving_container.get_blob_client(AUX_FORECAST_LATEST_BLOB).upload_blob(
        payload,
        overwrite=True,
        content_settings=ContentSettings(content_type="application/json"),
        metadata={"sha256": sha256(payload).hexdigest()},
    )
    return {
        "aux_forecast_publish_status": "published",
        "aux_meta_by_type": aux_forecast_doc.get("meta_by_type", {}),
    }
