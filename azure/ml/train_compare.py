"""Azure ML v2 training: full-cohort (~1,999 carparks), cross-domain enrichment
(HDB metadata + Singapore MOM public holidays + NEA hourly rainfall),
multi-horizon (+1h / +2h / +3h), LightGBM quantile confidence bands (P10-P90),
static-sensor exclusion, incremental live Silver compaction, and winner promotion.

Runs on scale-to-zero Azure ML CPU Compute Cluster (`cpu-cluster`, Standard_DS2_v2)
with Managed Identity and MLflow tracking.
"""

from __future__ import annotations

import argparse
import gc
import io
import json
import os
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from typing import Any

import joblib
import lightgbm as lgb
import mlflow
import numpy as np
import pandas as pd
import pyarrow.parquet as pq
from azure.core.exceptions import ResourceNotFoundError
from azure.identity import DefaultAzureCredential
from azure.storage.blob import ContainerClient, ContentSettings
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

from compact_live_silver import compact_live_silver_to_parquet
from enrichment import (
    BASE_TEMPORAL_FEATURES,
    FEATURES_V3,
    SG_PUBLIC_HOLIDAYS,
    build_carpark_neighbor_map,
    encode_carpark_metadata,
)

SGT = timezone(timedelta(hours=8))
DRIFT_MONITORED_FEATURES = [
    "occupancy_rate",
    "occupancy_change_1h",
    "rolling_std_24h",
    "lag_24h",
    "total_lots",
]
LABEL = "target_occupancy_1h"
PLAIN_JSON = ContentSettings(content_type="application/json")
PLAIN_TEXT = ContentSettings(content_type="text/plain; charset=utf-8")
OCTET_STREAM = ContentSettings(content_type="application/octet-stream")


def _download_gold_parquet_to_df(gold_container: ContainerClient, parquet_prefix: str) -> pd.DataFrame:
    cols = ["hour_slot", "carpark_number", "lots_available", LABEL, *BASE_TEMPORAL_FEATURES]
    frames: list[pd.DataFrame] = []
    prefix = parquet_prefix.rstrip("/") + "/"
    for blob in gold_container.list_blobs(name_starts_with=prefix):
        if not blob.name.endswith(".parquet"):
            continue
        raw = gold_container.get_blob_client(blob.name).download_blob().readall()
        table = pq.read_table(io.BytesIO(raw), columns=cols)
        frames.append(table.to_pandas())
    if not frames:
        raise RuntimeError(f"No parquet files found under gold/{prefix}")
    return pd.concat(frames, ignore_index=True)


def _load_catalog(serving_container: ContainerClient) -> dict[str, dict[str, Any]]:
    try:
        raw = serving_container.get_blob_client("metadata/carparks_catalog.json").download_blob().readall()
        doc = json.loads(raw)
        return doc.get("carparks", {}) if isinstance(doc, dict) else {}
    except Exception as exc:
        print(f"Warning: could not load serving catalog ({exc}); using default metadata fallback.")
        return {}


def _load_nea_rainfall_doc(gold_container: ContainerClient, blob_name: str) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, float]]]:
    try:
        raw = gold_container.get_blob_client(blob_name).download_blob().readall()
        doc = json.loads(raw)
        if not isinstance(doc, dict):
            return {}, {}
        return doc.get("hourly") or {}, doc.get("stations") or {}
    except Exception as exc:
        print(f"Warning: could not load NEA rainfall cache ({exc}); defaulting rainfall to 0.0.")
        return {}, {}


def _attach_enrichment_features(
    df: pd.DataFrame,
    catalog: dict[str, dict[str, Any]],
    rainfall_hourly: dict[str, dict[str, Any]],
    rainfall_stations: dict[str, dict[str, float]] | None = None,
) -> pd.DataFrame:
    """Attach HDB metadata, SG MOM holidays, nearest-station NEA rainfall, and spatial spillover (zero leakage)."""
    out = df.copy()

    # 1. HDB facility & spatial metadata keyed by carpark_number
    unique_cps = out["carpark_number"].unique()
    meta_rows = []
    for cp in unique_cps:
        enc = encode_carpark_metadata(catalog.get(str(cp)))
        enc["carpark_number"] = cp
        meta_rows.append(enc)
    meta_df = pd.DataFrame(meta_rows)
    for col in meta_df.columns:
        if col != "carpark_number":
            meta_df[col] = meta_df[col].astype(np.float32)
    out = out.merge(meta_df, on="carpark_number", how="left")

    # 2. Singapore public holiday & holiday eve flags in SGT
    ts_sgt = pd.to_datetime(out["hour_slot"], utc=True).dt.tz_convert(SGT)
    day_str = ts_sgt.dt.strftime("%Y-%m-%d")
    next_day_str = (ts_sgt + pd.Timedelta(days=1)).dt.strftime("%Y-%m-%d")
    out["is_public_holiday"] = day_str.isin(SG_PUBLIC_HOLIDAYS).astype(np.float32)
    out["is_holiday_eve"] = next_day_str.isin(SG_PUBLIC_HOLIDAYS).astype(np.float32)

    # 3. NEA hourly island-wide AND nearest-station local rainfall aligned on exact SGT hour slot
    if rainfall_hourly:
        slot_iso = ts_sgt.dt.strftime("%Y-%m-%dT%H:00:00+08:00")
        rain_mean_map = {k: float(v.get("rainfall_island_mean_mm") or 0.0) for k, v in rainfall_hourly.items()}
        rain_flag_map = {k: float(1 if v.get("is_raining") else 0) for k, v in rainfall_hourly.items()}
        out["rainfall_island_mean_mm"] = slot_iso.map(rain_mean_map).fillna(0.0).astype(np.float32)
        out["is_raining"] = slot_iso.map(rain_flag_map).fillna(0.0).astype(np.float32)

        if rainfall_stations:
            # Assign each carpark its nearest NEA rainfall station once (vectorized over ~65 stations)
            st_ids = sorted(rainfall_stations.keys())
            st_lat = np.array([float(rainfall_stations[s]["lat"]) for s in st_ids], dtype=np.float64)
            st_lon = np.array([float(rainfall_stations[s]["lon"]) for s in st_ids], dtype=np.float64)
            cp_to_sid: dict[str, str] = {}
            for _, mrow in meta_df.iterrows():
                clat = float(mrow["lat"])
                clon = float(mrow["lon"])
                dlat = (st_lat - clat) * 111_320.0
                dlon = (st_lon - clon) * 111_320.0 * np.cos(np.radians((st_lat + clat) * 0.5))
                nearest_idx = int(np.argmin(dlat * dlat + dlon * dlon))
                cp_to_sid[str(mrow["carpark_number"])] = st_ids[nearest_idx]

            # Build sparse lookup (slot_iso, station_id) -> nonzero hourly mm
            st_rain_lookup: dict[tuple[str, str], float] = {}
            valid_slots = set(rainfall_hourly.keys())
            for skey, sdoc in rainfall_hourly.items():
                st_mm = sdoc.get("station_mm")
                if isinstance(st_mm, dict):
                    for sid, mm_val in st_mm.items():
                        st_rain_lookup[(skey, str(sid))] = float(mm_val)

            nearest_sid_series = out["carpark_number"].astype(str).map(cp_to_sid)
            local_vals = np.empty(len(out), dtype=np.float32)
            slot_arr = slot_iso.to_numpy()
            sid_arr = nearest_sid_series.to_numpy()
            island_arr = out["rainfall_island_mean_mm"].to_numpy()
            for i in range(len(out)):
                sk = slot_arr[i]
                if sk in valid_slots:
                    local_vals[i] = st_rain_lookup.get((sk, sid_arr[i]), 0.0)
                else:
                    local_vals[i] = island_arr[i]
            out["rainfall_local_mm"] = local_vals
            out["is_local_raining"] = (local_vals >= 0.4).astype(np.float32)
        else:
            out["rainfall_local_mm"] = out["rainfall_island_mean_mm"].copy()
            out["is_local_raining"] = out["is_raining"].copy()
    else:
        out["rainfall_island_mean_mm"] = np.float32(0.0)
        out["is_raining"] = np.float32(0.0)
        out["rainfall_local_mm"] = np.float32(0.0)
        out["is_local_raining"] = np.float32(0.0)

    # 4. Contemporaneous spatial spillover (inverse-distance weighted nearest-3 neighbors at exact hour t)
    neighbor_map = build_carpark_neighbor_map(catalog, k=3, max_distance_m=1500.0)
    cp_list = sorted(str(c) for c in unique_cps)
    cp_idx = {c: idx for idx, c in enumerate(cp_list)}
    n_cp = len(cp_list)

    # Dense (n_slots x n_cp) matrix ops take <0.4s for 1.8M rows and match serving compute_spatial_spillover_for_slot identically
    w_mat = np.zeros((n_cp, n_cp), dtype=np.float32)
    for cp_id, nbrs in neighbor_map.items():
        i = cp_idx.get(cp_id)
        if i is None:
            continue
        for nid, weight in nbrs:
            j = cp_idx.get(nid)
            if j is not None:
                w_mat[i, j] = np.float32(weight)

    slot_codes, _ = pd.factorize(out["hour_slot"], sort=False)
    n_slots = int(slot_codes.max()) + 1 if len(slot_codes) else 0
    col_codes = out["carpark_number"].astype(str).map(cp_idx).to_numpy(dtype=np.int32)

    occ_grid = np.full((n_slots, n_cp), np.nan, dtype=np.float32)
    chg_grid = np.full((n_slots, n_cp), np.nan, dtype=np.float32)
    occ_grid[slot_codes, col_codes] = out["occupancy_rate"].to_numpy(dtype=np.float32)
    chg_grid[slot_codes, col_codes] = out["occupancy_change_1h"].to_numpy(dtype=np.float32)

    occ_valid = np.isfinite(occ_grid).astype(np.float32)
    occ_zeroed = np.where(np.isfinite(occ_grid), occ_grid, 0.0).astype(np.float32)
    occ_num = occ_zeroed @ w_mat.T
    occ_den = occ_valid @ w_mat.T
    nb_occ_grid = np.where(occ_den > 0.0, occ_num / np.where(occ_den > 0.0, occ_den, 1.0), occ_grid)

    chg_valid = np.isfinite(chg_grid).astype(np.float32)
    chg_zeroed = np.where(np.isfinite(chg_grid), chg_grid, 0.0).astype(np.float32)
    chg_num = chg_zeroed @ w_mat.T
    chg_den = chg_valid @ w_mat.T
    nb_chg_grid = np.where(chg_den > 0.0, chg_num / np.where(chg_den > 0.0, chg_den, 1.0), chg_grid)

    out["neighbor_occ_mean"] = np.round(nb_occ_grid[slot_codes, col_codes], 6).astype(np.float32)
    out["neighbor_occ_change_1h"] = np.round(nb_chg_grid[slot_codes, col_codes], 6).astype(np.float32)

    return out


def _compute_metrics(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    total_lots: np.ndarray,
    actual_avail: np.ndarray,
) -> dict[str, float | int]:
    pred = np.clip(np.asarray(y_pred, dtype=np.float64), 0.0, 1.0)
    y = np.asarray(y_true, dtype=np.float64)
    est_avail = np.clip(np.rint(total_lots * (1.0 - pred)), 0.0, total_lots)
    mae = float(mean_absolute_error(y, pred))
    rmse = float(np.sqrt(mean_squared_error(y, pred)))
    r2 = float(r2_score(y, pred)) if len(y) > 1 else 0.0
    lots_mae = float(mean_absolute_error(actual_avail, est_avail))
    return {
        "rows": int(len(y)),
        "occupancy_mae": round(mae, 6),
        "occupancy_mae_pp": round(mae * 100.0, 4),
        "occupancy_rmse": round(rmse, 6),
        "occupancy_rmse_pp": round(rmse * 100.0, 4),
        "r2": round(r2, 6),
        "available_lots_mae": round(lots_mae, 4),
    }


def _compute_quantile_metrics(
    y_true: np.ndarray,
    y_p10: np.ndarray,
    y_p90: np.ndarray,
) -> dict[str, float | int]:
    lo = np.clip(np.minimum(y_p10, y_p90), 0.0, 1.0)
    hi = np.clip(np.maximum(y_p10, y_p90), 0.0, 1.0)
    y = np.asarray(y_true, dtype=np.float64)
    covered = (y >= lo) & (y <= hi)
    return {
        "rows": int(len(y)),
        "empirical_coverage_80_pct": round(float(covered.mean()) * 100.0, 2),
        "mean_interval_width_pp": round(float((hi - lo).mean()) * 100.0, 4),
    }


def _histogram_reference(values: np.ndarray, n_bins: int = 10) -> dict[str, list[float]]:
    clean = values[np.isfinite(values)]
    quantiles = np.linspace(0.0, 1.0, n_bins + 1)
    edges = np.unique(np.quantile(clean, quantiles))
    if len(edges) < 3:
        edges = np.linspace(float(clean.min()), float(clean.max()) + 1e-6, 5)
    counts, bin_edges = np.histogram(clean, bins=edges)
    probs = (counts / max(1, counts.sum())).tolist()
    return {
        "bin_edges": [round(float(x), 6) for x in bin_edges],
        "probs": [round(float(p), 6) for p in probs],
        "mean": round(float(clean.mean()), 6),
        "std": round(float(clean.std()), 6),
    }


def _detect_static_carparks(train_frame: pd.DataFrame, min_rows: int = 48) -> tuple[set[str], set[str]]:
    """Identify constant-full (>=99.5%) and constant-empty (<=0.5%) sensors strictly on training data."""
    grp = train_frame.groupby("carpark_number")["occupancy_rate"].agg(["count", "min", "max"])
    eligible = grp[grp["count"] >= min_rows]
    zero_var = eligible[(eligible["max"] - eligible["min"]) <= 1e-4]
    const_full = set(zero_var[zero_var["min"] >= 0.995].index.tolist())
    const_empty = set(zero_var[zero_var["max"] <= 0.005].index.tolist())
    return const_full, const_empty


def _prepare_splits(
    df: pd.DataFrame,
    *,
    features: list[str],
    cohort_size: int = 0,
    exclude_static: bool = True,
) -> dict[str, Any]:
    """Create chronological 4w train / 1w val / 1w test splits with purged boundaries and +1h/+2h/+3h targets."""
    ts = pd.to_datetime(df["hour_slot"], utc=True)
    df = df.copy()
    df["input_epoch"] = ((ts - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta("1s")).astype("int64")

    min_ep = int(df["input_epoch"].min())
    max_ep = int(df["input_epoch"].max())
    archive_end_ep = max_ep + 3600
    hour = 3600
    week = 7 * 24 * hour

    if archive_end_ep - min_ep >= 6 * week:
        test_end = archive_end_ep
        test_start = test_end - week
        val_end = test_start
        val_start = val_end - week
        train_end = val_start
        train_start = max(min_ep + week, train_end - 4 * week)
    else:
        raise ValueError(f"Gold dataset spans {(archive_end_ep - min_ep) / week:.2f} weeks; need at least 6 weeks.")

    def _mask(frame: pd.DataFrame, start_ep: int, end_ep: int, horizon_h: int = 1) -> pd.Series:
        return (frame["input_epoch"] >= start_ep) & (frame["input_epoch"] + horizon_h * hour < end_ep)

    # Identify static sensors & cohort strictly on training split (zero val/test leakage)
    train_raw = df.loc[_mask(df, train_start, train_end, 1)].dropna(subset=[*features, LABEL])
    const_full, const_empty = _detect_static_carparks(train_raw) if exclude_static else (set(), set())
    static_excluded = const_full | const_empty

    if static_excluded:
        train_dynamic = train_raw.loc[~train_raw["carpark_number"].isin(static_excluded)]
    else:
        train_dynamic = train_raw

    cohort_counts = (
        train_dynamic.groupby("carpark_number")
        .size()
        .reset_index(name="cnt")
        .sort_values(["cnt", "carpark_number"], ascending=[False, True])
    )
    legacy_200_cohort = cohort_counts.head(200)["carpark_number"].tolist()
    if cohort_size and cohort_size > 0:
        cohort = cohort_counts.head(cohort_size)["carpark_number"].tolist()
    else:
        # Full-island dynamic cohort (require >= 48 complete training hours)
        cohort = cohort_counts.loc[cohort_counts["cnt"] >= 48, "carpark_number"].tolist()

    sub = df.loc[df["carpark_number"].isin(cohort)].copy()

    # Exact next-hour targets (+1h, +2h, +3h) and weekly persistence for +1h (t+1 - 168h = t - 167h)
    base_lookup = sub[["carpark_number", "input_epoch", "occupancy_rate", "lots_available"]].copy()

    merged = sub
    for h in (1, 2, 3):
        nxt = base_lookup.copy()
        nxt["input_epoch"] = nxt["input_epoch"] - h * hour
        nxt = nxt.rename(
            columns={
                "occupancy_rate": f"actual_occ_h{h}",
                "lots_available": f"actual_avail_h{h}",
            }
        )
        merged = merged.merge(nxt, on=["carpark_number", "input_epoch"], how="left")

    weekly_ref = sub[["carpark_number", "input_epoch", "occupancy_rate"]].copy()
    weekly_ref["input_epoch"] = weekly_ref["input_epoch"] + 167 * hour
    weekly_ref = weekly_ref.rename(columns={"occupancy_rate": "weekly_persistence"})
    merged = merged.merge(weekly_ref, on=["carpark_number", "input_epoch"], how="left")

    req_h1 = [*features, "actual_occ_h1", "actual_avail_h1", "weekly_persistence"]
    train_df = merged.loc[_mask(merged, train_start, train_end, 1)].dropna(subset=[*features, "actual_occ_h1"]).copy()
    val_df = merged.loc[_mask(merged, val_start, val_end, 1)].dropna(subset=req_h1).copy()
    test_df = merged.loc[_mask(merged, test_start, test_end, 1)].dropna(subset=req_h1).copy()

    def _iso_sgt(ep: int) -> str:
        return datetime.fromtimestamp(ep, tz=SGT).isoformat()

    return {
        "cohort": cohort,
        "legacy_200_cohort": legacy_200_cohort,
        "excluded_constant_full": sorted(const_full),
        "excluded_constant_empty": sorted(const_empty),
        "merged": merged,
        "train": train_df,
        "validation": val_df,
        "test": test_df,
        "bounds_ep": {
            "train": (train_start, train_end),
            "val": (val_start, val_end),
            "test": (test_start, test_end),
        },
        "split_bounds_sgt": {
            "training": [_iso_sgt(train_start), _iso_sgt(train_end)],
            "validation": [_iso_sgt(val_start), _iso_sgt(val_end)],
            "test": [_iso_sgt(test_start), _iso_sgt(test_end)],
        },
    }


def _evaluate_incumbent_if_present(
    models_container: ContainerClient,
    val_df: pd.DataFrame,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    try:
        manifest = json.loads(models_container.get_blob_client("active/manifest.json").download_blob().readall())
    except ResourceNotFoundError:
        return None, None

    inc_features = manifest.get("features") or []
    if not inc_features or any(f not in val_df.columns for f in inc_features):
        return manifest, None

    blob_name = manifest.get("model_blob") or ""
    if not blob_name:
        return manifest, None
    try:
        raw = models_container.get_blob_client(blob_name).download_blob().readall()
    except ResourceNotFoundError:
        return manifest, None

    x_val = val_df[inc_features].astype(np.float32).to_numpy()
    if manifest.get("model_format") == "lightgbm_txt" or blob_name.endswith(".txt"):
        booster = lgb.Booster(model_str=raw.decode("utf-8"))
        preds = booster.predict(x_val)
    else:
        loaded = joblib.load(io.BytesIO(raw))
        est = (loaded.get("estimator") or loaded.get("model") or loaded) if isinstance(loaded, dict) else loaded
        preds = est.predict(x_val)

    m = _compute_metrics(
        val_df["actual_occ_h1"].to_numpy(),
        preds,
        val_df["total_lots"].to_numpy(),
        val_df["actual_avail_h1"].to_numpy(),
    )
    return manifest, m


def _train_quantile_pair(
    x_train: np.ndarray,
    y_train: np.ndarray,
    x_val: np.ndarray,
    y_val: np.ndarray,
) -> tuple[lgb.LGBMRegressor, lgb.LGBMRegressor]:
    common = {
        "objective": "quantile",
        "learning_rate": 0.06,
        "num_leaves": 31,
        "min_child_samples": 60,
        "subsample": 0.8,
        "colsample_bytree": 0.85,
        "reg_lambda": 1.0,
        "n_estimators": 180,
        "max_bin": 127,
        "random_state": 42,
        "n_jobs": -1,
        "verbose": -1,
    }
    m_p10 = lgb.LGBMRegressor(alpha=0.10, **common)
    m_p10.fit(x_train, y_train, eval_set=[(x_val, y_val)], callbacks=[lgb.early_stopping(20, verbose=False)])
    m_p90 = lgb.LGBMRegressor(alpha=0.90, **common)
    m_p90.fit(x_train, y_train, eval_set=[(x_val, y_val)], callbacks=[lgb.early_stopping(20, verbose=False)])
    return m_p10, m_p90


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--storage-account-url", default="https://sthdbparking.blob.core.windows.net")
    parser.add_argument(
        "--gold-parquet-prefix",
        default="history/20260921T0000_20261109T0000/159abf0e-02a2-4bd1-bb2d-0b308ebabc9b/carpark_features_parquet",
    )
    parser.add_argument("--rainfall-blob", default="external/nea_rainfall_hourly.json")
    parser.add_argument("--cohort-size", type=int, default=0, help="0 = full island dynamic cohort (~1,950 carparks)")
    parser.add_argument("--min-relative-mae-gain", type=float, default=0.005)
    parser.add_argument("--max-rmse-regression", type=float, default=0.02)
    parser.add_argument("--force-promote", action="store_true")
    parser.add_argument("--skip-compact-live", action="store_true")
    parser.add_argument("--experiment-name", default="hdb-parking-forecast-compare")
    args = parser.parse_args()

    cred = DefaultAzureCredential()
    silver_container = ContainerClient(account_url=args.storage_account_url, container_name="silver", credential=cred)
    gold_container = ContainerClient(account_url=args.storage_account_url, container_name="gold", credential=cred)
    models_container = ContainerClient(account_url=args.storage_account_url, container_name="models", credential=cred)
    serving_container = ContainerClient(account_url=args.storage_account_url, container_name="serving", credential=cred)

    run_uuid = str(uuid.uuid4())
    now_utc = datetime.now(timezone.utc).isoformat(timespec="seconds")

    # 0. Optional lightweight daily compaction of live Silver JSON -> Gold live_incremental Parquet
    live_compaction: dict[str, Any] = {"status": "skipped"}
    if not args.skip_compact_live:
        try:
            print(f"[{run_uuid}] Running incremental live Silver -> Gold Parquet compaction...")
            live_compaction = compact_live_silver_to_parquet(silver_container, gold_container)
            print(f"Live compaction result: {json.dumps(live_compaction)}")
        except Exception as exc:
            print(f"Live compaction warning (non-fatal): {exc}")
            live_compaction = {"status": "warning", "error": str(exc)}

    # 1. Load Gold Parquet + HDB Metadata Catalog + NEA Historical Hourly Rainfall (with station coords)
    print(f"[{run_uuid}] Loading Gold Parquet from {args.gold_parquet_prefix}...")
    raw_df = _download_gold_parquet_to_df(gold_container, args.gold_parquet_prefix)
    catalog = _load_catalog(serving_container)
    rainfall_hourly, rainfall_stations = _load_nea_rainfall_doc(gold_container, args.rainfall_blob)
    print(
        f"Loaded {len(raw_df):,} Gold rows | catalog={len(catalog)} carparks | "
        f"NEA rainfall={len(rainfall_hourly)} hours ({len(rainfall_stations)} stations)"
    )

    df = _attach_enrichment_features(raw_df, catalog, rainfall_hourly, rainfall_stations)
    del raw_df
    gc.collect()

    features = list(FEATURES_V3)
    splits = _prepare_splits(df, features=features, cohort_size=args.cohort_size, exclude_static=True)
    del df
    gc.collect()

    train_df, val_df, test_df = splits["train"], splits["validation"], splits["test"]
    cohort = splits["cohort"]
    legacy_200 = set(splits["legacy_200_cohort"])
    print(
        f"Full-island dynamic splits -> train={len(train_df):,}, val={len(val_df):,}, "
        f"test={len(test_df):,}, cohort={len(cohort)} | "
        f"excluded static: full={len(splits['excluded_constant_full'])}, empty={len(splits['excluded_constant_empty'])}"
    )

    x_train = train_df[features].astype(np.float32).to_numpy()
    y_train = train_df["actual_occ_h1"].to_numpy(dtype=np.float64)
    x_val = val_df[features].astype(np.float32).to_numpy()
    y_val = val_df["actual_occ_h1"].to_numpy(dtype=np.float64)
    x_test = test_df[features].astype(np.float32).to_numpy()
    y_test = test_df["actual_occ_h1"].to_numpy(dtype=np.float64)

    # 2. Baselines on paired full-island validation & test rows (+1h)
    val_pers = _compute_metrics(y_val, val_df["occupancy_rate"].to_numpy(), val_df["total_lots"].to_numpy(), val_df["actual_avail_h1"].to_numpy())
    val_weekly = _compute_metrics(y_val, val_df["weekly_persistence"].to_numpy(), val_df["total_lots"].to_numpy(), val_df["actual_avail_h1"].to_numpy())
    test_pers = _compute_metrics(y_test, test_df["occupancy_rate"].to_numpy(), test_df["total_lots"].to_numpy(), test_df["actual_avail_h1"].to_numpy())
    test_weekly = _compute_metrics(y_test, test_df["weekly_persistence"].to_numpy(), test_df["total_lots"].to_numpy(), test_df["actual_avail_h1"].to_numpy())

    # 3. Candidate A: LightGBM (+1h)
    lgb_params = {
        "objective": "regression",
        "metric": "l1",
        "learning_rate": 0.05,
        "num_leaves": 63,
        "min_child_samples": 40,
        "subsample": 0.85,
        "colsample_bytree": 0.85,
        "reg_lambda": 1.0,
        "n_estimators": 400,
        "random_state": 42,
        "n_jobs": -1,
        "verbose": -1,
    }
    print("Training LightGBM (+1h full-cohort)...")
    lgb_model = lgb.LGBMRegressor(**lgb_params)
    lgb_model.fit(
        x_train,
        y_train,
        eval_set=[(x_val, y_val)],
        callbacks=[lgb.early_stopping(stopping_rounds=25, verbose=False)],
    )
    lgb_val_preds = np.clip(lgb_model.predict(x_val), 0.0, 1.0)
    lgb_test_preds = np.clip(lgb_model.predict(x_test), 0.0, 1.0)
    val_lgb = _compute_metrics(y_val, lgb_val_preds, val_df["total_lots"].to_numpy(), val_df["actual_avail_h1"].to_numpy())
    test_lgb = _compute_metrics(y_test, lgb_test_preds, test_df["total_lots"].to_numpy(), test_df["actual_avail_h1"].to_numpy())

    # 4. Candidate B: HistGradientBoostingRegressor (+1h)
    hgb_params = {
        "max_iter": 160,
        "learning_rate": 0.07,
        "max_leaf_nodes": 31,
        "l2_regularization": 1.0,
        "random_state": 42,
        "early_stopping": False,
    }
    print("Training HistGradientBoostingRegressor (+1h full-cohort)...")
    hgb_model = HistGradientBoostingRegressor(**hgb_params)
    hgb_model.fit(x_train, y_train)
    hgb_val_preds = np.clip(hgb_model.predict(x_val), 0.0, 1.0)
    hgb_test_preds = np.clip(hgb_model.predict(x_test), 0.0, 1.0)
    val_hgb = _compute_metrics(y_val, hgb_val_preds, val_df["total_lots"].to_numpy(), val_df["actual_avail_h1"].to_numpy())
    test_hgb = _compute_metrics(y_test, hgb_test_preds, test_df["total_lots"].to_numpy(), test_df["actual_avail_h1"].to_numpy())

    # Legacy 200-carpark benchmark slice for apples-to-apples comparison with v1
    val_leg_mask = val_df["carpark_number"].isin(legacy_200).to_numpy()
    test_leg_mask = test_df["carpark_number"].isin(legacy_200).to_numpy()
    legacy_200_benchmark = {
        "val_lightgbm": _compute_metrics(
            y_val[val_leg_mask],
            lgb_val_preds[val_leg_mask],
            val_df["total_lots"].to_numpy()[val_leg_mask],
            val_df["actual_avail_h1"].to_numpy()[val_leg_mask],
        ),
        "test_lightgbm": _compute_metrics(
            y_test[test_leg_mask],
            lgb_test_preds[test_leg_mask],
            test_df["total_lots"].to_numpy()[test_leg_mask],
            test_df["actual_avail_h1"].to_numpy()[test_leg_mask],
        ),
        "test_hgb": _compute_metrics(
            y_test[test_leg_mask],
            hgb_test_preds[test_leg_mask],
            test_df["total_lots"].to_numpy()[test_leg_mask],
            test_df["actual_avail_h1"].to_numpy()[test_leg_mask],
        ),
    }

    # 5. Select +1h winner strictly by full-cohort validation MAE (tie-break by RMSE)
    if (val_lgb["occupancy_mae"], val_lgb["occupancy_rmse"]) <= (val_hgb["occupancy_mae"], val_hgb["occupancy_rmse"]):
        winner_key = "lightgbm"
        winner_type = "LightGBM"
        winner_format = "lightgbm_txt"
        winner_filename = "model.txt"
        winner_val = val_lgb
        winner_test = test_lgb
        winner_val_preds = lgb_val_preds
        winner_params = {**lgb_params, "best_iteration": int(lgb_model.best_iteration_ or lgb_params["n_estimators"])}
        winner_bytes = lgb_model.booster_.model_to_string().encode("utf-8")
        winner_ct = PLAIN_TEXT
    else:
        winner_key = "hist_gradient_boosting"
        winner_type = "HistGradientBoostingRegressor"
        winner_format = "sklearn_joblib"
        winner_filename = "model.joblib"
        winner_val = val_hgb
        winner_test = test_hgb
        winner_val_preds = hgb_val_preds
        winner_params = hgb_params
        buf = io.BytesIO()
        joblib.dump({"estimator": hgb_model, "features": features, "cohort": cohort, "target_horizon_hours": 1}, buf)
        winner_bytes = buf.getvalue()
        winner_ct = OCTET_STREAM

    # 6. Train +1h Quantile Pair (P10 / P90) + Multi-Horizon (+2h, +3h) Point & Quantile Models
    print("Training +1h LightGBM quantile confidence models (P10 / P90)...")
    aux_blobs: dict[str, bytes] = {}
    h1_p10, h1_p90 = _train_quantile_pair(x_train, y_train, x_val, y_val)
    aux_blobs["model_h1_p10.txt"] = h1_p10.booster_.model_to_string().encode("utf-8")
    aux_blobs["model_h1_p90.txt"] = h1_p90.booster_.model_to_string().encode("utf-8")

    multi_horizon_metrics: dict[str, Any] = {
        "1h": {
            "val": val_lgb,
            "test": test_lgb,
            "val_quantiles": _compute_quantile_metrics(y_val, h1_p10.predict(x_val), h1_p90.predict(x_val)),
            "test_quantiles": _compute_quantile_metrics(y_test, h1_p10.predict(x_test), h1_p90.predict(x_test)),
        }
    }

    merged = splits["merged"]
    bounds_ep = splits["bounds_ep"]
    hour = 3600
    for h in (2, 3):
        print(f"Training +{h}h LightGBM point + P10/P90 quantile models...")
        t_start, t_end = bounds_ep["train"]
        v_start, v_end = bounds_ep["val"]
        te_start, te_end = bounds_ep["test"]
        occ_col = f"actual_occ_h{h}"
        avail_col = f"actual_avail_h{h}"

        tr_h = merged.loc[
            (merged["input_epoch"] >= t_start) & (merged["input_epoch"] + h * hour < t_end)
        ].dropna(subset=[*features, occ_col])
        va_h = merged.loc[
            (merged["input_epoch"] >= v_start) & (merged["input_epoch"] + h * hour < v_end)
        ].dropna(subset=[*features, occ_col, avail_col])
        te_h = merged.loc[
            (merged["input_epoch"] >= te_start) & (merged["input_epoch"] + h * hour < te_end)
        ].dropna(subset=[*features, occ_col, avail_col])

        xh_tr = tr_h[features].astype(np.float32).to_numpy()
        yh_tr = tr_h[occ_col].to_numpy(dtype=np.float64)
        xh_va = va_h[features].astype(np.float32).to_numpy()
        yh_va = va_h[occ_col].to_numpy(dtype=np.float64)
        xh_te = te_h[features].astype(np.float32).to_numpy()
        yh_te = te_h[occ_col].to_numpy(dtype=np.float64)

        mh_point = lgb.LGBMRegressor(**{**lgb_params, "n_estimators": 280})
        mh_point.fit(xh_tr, yh_tr, eval_set=[(xh_va, yh_va)], callbacks=[lgb.early_stopping(20, verbose=False)])
        mh_va_p = np.clip(mh_point.predict(xh_va), 0.0, 1.0)
        mh_te_p = np.clip(mh_point.predict(xh_te), 0.0, 1.0)

        mh_p10, mh_p90 = _train_quantile_pair(xh_tr, yh_tr, xh_va, yh_va)

        aux_blobs[f"model_h{h}.txt"] = mh_point.booster_.model_to_string().encode("utf-8")
        aux_blobs[f"model_h{h}_p10.txt"] = mh_p10.booster_.model_to_string().encode("utf-8")
        aux_blobs[f"model_h{h}_p90.txt"] = mh_p90.booster_.model_to_string().encode("utf-8")

        pers_h_te = _compute_metrics(yh_te, te_h["occupancy_rate"].to_numpy(), te_h["total_lots"].to_numpy(), te_h[avail_col].to_numpy())
        multi_horizon_metrics[f"{h}h"] = {
            "val": _compute_metrics(yh_va, mh_va_p, va_h["total_lots"].to_numpy(), va_h[avail_col].to_numpy()),
            "test": _compute_metrics(yh_te, mh_te_p, te_h["total_lots"].to_numpy(), te_h[avail_col].to_numpy()),
            "test_persistence": pers_h_te,
            "val_quantiles": _compute_quantile_metrics(yh_va, mh_p10.predict(xh_va), mh_p90.predict(xh_va)),
            "test_quantiles": _compute_quantile_metrics(yh_te, mh_p10.predict(xh_te), mh_p90.predict(xh_te)),
        }
        del tr_h, va_h, te_h, xh_tr, yh_tr, xh_va, yh_va, xh_te, yh_te, mh_point, mh_p10, mh_p90
        gc.collect()

    # Global gain feature importances (normalized %)
    gains = lgb_model.booster_.feature_importance(importance_type="gain").astype(np.float64)
    gain_sum = float(gains.sum()) or 1.0
    feature_importance_gain = {
        fname: round(float(g / gain_sum) * 100.0, 3)
        for fname, g in sorted(zip(features, gains), key=lambda kv: kv[1], reverse=True)
    }

    # 7. Promotion gate vs incumbent & baselines on paired full-island validation rows
    incumbent_manifest, incumbent_val = _evaluate_incumbent_if_present(models_container, val_df)
    beats_persistence = winner_val["occupancy_mae"] < val_pers["occupancy_mae"]
    beats_weekly = winner_val["occupancy_mae"] < val_weekly["occupancy_mae"]
    if incumbent_val is None or args.force_promote:
        promote = bool(beats_persistence and winner_val["occupancy_rmse"] <= val_pers["occupancy_rmse"])
        promo_reason = (
            "promoted: full-cohort multi-horizon model beat persistence on MAE and RMSE"
            if promote
            else "rejected: failed to beat persistence baseline"
        )
    else:
        mae_ok = winner_val["occupancy_mae"] < incumbent_val["occupancy_mae"] * (1.0 - args.min_relative_mae_gain)
        rmse_ok = winner_val["occupancy_rmse"] <= incumbent_val["occupancy_rmse"] * (1.0 + args.max_rmse_regression)
        promote = bool(beats_persistence and mae_ok and rmse_ok)
        promo_reason = (
            f"promoted: improved paired full-island validation MAE ({winner_val['occupancy_mae_pp']:.4f}pp vs incumbent {incumbent_val['occupancy_mae_pp']:.4f}pp)"
            if promote
            else f"rejected: did not beat incumbent ({incumbent_val['occupancy_mae_pp']:.4f}pp) by required gain or RMSE guard"
        )

    # 8. Build feature_schema.json (with reference histograms for rolling-24h PSI)
    ref_distributions: dict[str, Any] = {}
    for fname in DRIFT_MONITORED_FEATURES:
        ref_distributions[fname] = _histogram_reference(train_df[fname].to_numpy(dtype=np.float64))
    ref_distributions["__prediction__"] = _histogram_reference(winner_val_preds)

    feature_schema = {
        "schema_version": 2,
        "model_version": run_uuid,
        "target": LABEL,
        "target_horizon_hours": 1,
        "supported_horizons_hours": [1, 2, 3],
        "features": features,
        "dtypes": {f: "float32" for f in features},
        "feature_importance_gain_pct": feature_importance_gain,
        "reference_distributions": ref_distributions,
        "generated_at_utc": now_utc,
    }
    schema_bytes = json.dumps(feature_schema, indent=2, sort_keys=True).encode("utf-8")
    winner_sha = sha256(winner_bytes).hexdigest()
    schema_sha = sha256(schema_bytes).hexdigest()

    # 9. Log comparison to MLflow
    if os.environ.get("MLFLOW_TRACKING_URI"):
        try:
            with mlflow.start_run():
                mlflow.log_params({
                    "winner_model": winner_type,
                    "cohort_size": len(cohort),
                    "feature_count": len(features),
                    "excluded_static_count": len(splits["excluded_constant_full"]) + len(splits["excluded_constant_empty"]),
                    "train_rows": len(train_df),
                    "val_rows": len(val_df),
                    "test_rows": len(test_df),
                    "horizons": "1h,2h,3h",
                    "promoted": promote,
                })
                mlflow.log_metrics({
                    "val_persistence_mae_pp": val_pers["occupancy_mae_pp"],
                    "val_weekly_mae_pp": val_weekly["occupancy_mae_pp"],
                    "val_lightgbm_mae_pp": val_lgb["occupancy_mae_pp"],
                    "val_lightgbm_rmse_pp": val_lgb["occupancy_rmse_pp"],
                    "val_hgb_mae_pp": val_hgb["occupancy_mae_pp"],
                    "test_persistence_mae_pp": test_pers["occupancy_mae_pp"],
                    "test_lightgbm_mae_pp": test_lgb["occupancy_mae_pp"],
                    "test_hgb_mae_pp": test_hgb["occupancy_mae_pp"],
                    "test_h2_mae_pp": multi_horizon_metrics["2h"]["test"]["occupancy_mae_pp"],
                    "test_h3_mae_pp": multi_horizon_metrics["3h"]["test"]["occupancy_mae_pp"],
                    "test_h1_p10_p90_coverage_pct": multi_horizon_metrics["1h"]["test_quantiles"]["empirical_coverage_80_pct"],
                    "legacy200_test_lightgbm_mae_pp": legacy_200_benchmark["test_lightgbm"]["occupancy_mae_pp"],
                    "incumbent_full_val_mae_pp": incumbent_val["occupancy_mae_pp"] if incumbent_val else -1.0,
                })
                with tempfile.TemporaryDirectory() as tmp:
                    tmp_path = Path(tmp)
                    (tmp_path / winner_filename).write_bytes(winner_bytes)
                    (tmp_path / "feature_schema.json").write_bytes(schema_bytes)
                    mlflow.log_artifacts(str(tmp_path), artifact_path="winner_model")
        except Exception as exc:
            print(f"MLflow logging warning (non-fatal): {exc}")

    # 10. Publish immutable run archive + active model bundle to ADLS Gen2 `models/`
    run_prefix = f"registry/runs/{run_uuid}"
    active_prefix = "active" if promote else run_prefix
    auxiliary_models_manifest = {
        "h1_p10": f"{active_prefix}/model_h1_p10.txt",
        "h1_p90": f"{active_prefix}/model_h1_p90.txt",
        "h2_point": f"{active_prefix}/model_h2.txt",
        "h2_p10": f"{active_prefix}/model_h2_p10.txt",
        "h2_p90": f"{active_prefix}/model_h2_p90.txt",
        "h3_point": f"{active_prefix}/model_h3.txt",
        "h3_p10": f"{active_prefix}/model_h3_p10.txt",
        "h3_p90": f"{active_prefix}/model_h3_p90.txt",
    }

    manifest = {
        "schema_version": 3,
        "status": "promoted" if promote else "candidate_rejected",
        "model_version": run_uuid,
        "model_type": winner_type,
        "model_format": winner_format,
        "winner_metric_key": winner_key,
        "model_blob": f"{active_prefix}/{winner_filename}",
        "model_sha256": winner_sha,
        "model_bytes": len(winner_bytes),
        "auxiliary_models": auxiliary_models_manifest,
        "feature_schema_blob": f"{active_prefix}/feature_schema.json",
        "feature_schema_sha256": schema_sha,
        "registered_at_utc": now_utc,
        "promoted_at_utc": now_utc if promote else None,
        "gold_parquet_prefix": args.gold_parquet_prefix,
        "enrichment_sources": {
            "hdb_catalog_carparks": len(catalog),
            "sg_public_holidays_enabled": True,
            "nea_rainfall_hours_loaded": len(rainfall_hourly),
            "nea_rainfall_stations_count": len(rainfall_stations),
            "spatial_spillover_enabled": True,
        },
        "live_compaction": live_compaction,
        "split_bounds_sgt": splits["split_bounds_sgt"],
        "cohort": cohort,
        "cohort_scope": "full_island_dynamic" if args.cohort_size == 0 else f"top_{args.cohort_size}",
        "excluded_static_carparks": {
            "constant_full_count": len(splits["excluded_constant_full"]),
            "constant_empty_count": len(splits["excluded_constant_empty"]),
            "sample_constant_full": splits["excluded_constant_full"][:15],
        },
        "features": features,
        "feature_importance_gain_pct": feature_importance_gain,
        "target_horizon_hours": 1,
        "supported_horizons_hours": [1, 2, 3],
        "model_parameters": winner_params,
        "validation": {
            "models": {
                "persistence": val_pers,
                "weekly_persistence": val_weekly,
                "lightgbm": val_lgb,
                "hist_gradient_boosting": val_hgb,
            },
            "winner_mae_improvement_vs_persistence_pct": round(
                100.0 * (val_pers["occupancy_mae"] - winner_val["occupancy_mae"]) / val_pers["occupancy_mae"], 2
            ),
            "winner_mae_improvement_vs_weekly_pct": round(
                100.0 * (val_weekly["occupancy_mae"] - winner_val["occupancy_mae"]) / val_weekly["occupancy_mae"], 2
            ),
        },
        "test": {
            "models": {
                "persistence": test_pers,
                "weekly_persistence": test_weekly,
                "lightgbm": test_lgb,
                "hist_gradient_boosting": test_hgb,
            },
        },
        "multi_horizon": multi_horizon_metrics,
        "legacy_200_benchmark": legacy_200_benchmark,
        "model_comparison": {
            "lightgbm_val_mae_pp": val_lgb["occupancy_mae_pp"],
            "lightgbm_test_mae_pp": test_lgb["occupancy_mae_pp"],
            "hgb_val_mae_pp": val_hgb["occupancy_mae_pp"],
            "hgb_test_mae_pp": test_hgb["occupancy_mae_pp"],
            "persistence_val_mae_pp": val_pers["occupancy_mae_pp"],
            "persistence_test_mae_pp": test_pers["occupancy_mae_pp"],
            "weekly_val_mae_pp": val_weekly["occupancy_mae_pp"],
            "weekly_test_mae_pp": test_weekly["occupancy_mae_pp"],
            "selected_winner": winner_type,
        },
        "promotion_decision": {
            "promoted": promote,
            "reason": promo_reason,
            "beats_persistence": beats_persistence,
            "beats_weekly": beats_weekly,
            "previous_active_version": incumbent_manifest.get("model_version") if incumbent_manifest else None,
            "incumbent_val_mae_pp": incumbent_val["occupancy_mae_pp"] if incumbent_val else None,
        },
    }
    manifest_bytes = json.dumps(manifest, indent=2, sort_keys=True).encode("utf-8")

    # Archive all artifacts under immutable run prefix
    lgb_txt_bytes = lgb_model.booster_.model_to_string().encode("utf-8")
    models_container.get_blob_client(f"{run_prefix}/lightgbm_model.txt").upload_blob(
        lgb_txt_bytes, overwrite=True, content_settings=PLAIN_TEXT
    )
    hgb_buf = io.BytesIO()
    joblib.dump({"estimator": hgb_model, "features": features, "cohort": cohort, "target_horizon_hours": 1}, hgb_buf)
    models_container.get_blob_client(f"{run_prefix}/hgb_model.joblib").upload_blob(
        hgb_buf.getvalue(), overwrite=True, content_settings=OCTET_STREAM
    )
    for fname, raw_bytes in aux_blobs.items():
        models_container.get_blob_client(f"{run_prefix}/{fname}").upload_blob(
            raw_bytes, overwrite=True, content_settings=PLAIN_TEXT
        )
    models_container.get_blob_client(f"{run_prefix}/feature_schema.json").upload_blob(
        schema_bytes, overwrite=True, content_settings=PLAIN_JSON
    )
    models_container.get_blob_client(f"{run_prefix}/manifest.json").upload_blob(
        manifest_bytes, overwrite=True, content_settings=PLAIN_JSON
    )

    if promote:
        models_container.get_blob_client(f"active/{winner_filename}").upload_blob(
            winner_bytes, overwrite=True, content_settings=winner_ct
        )
        for fname, raw_bytes in aux_blobs.items():
            models_container.get_blob_client(f"active/{fname}").upload_blob(
                raw_bytes, overwrite=True, content_settings=PLAIN_TEXT
            )
        models_container.get_blob_client("active/feature_schema.json").upload_blob(
            schema_bytes, overwrite=True, content_settings=PLAIN_JSON
        )
        models_container.get_blob_client("active/manifest.json").upload_blob(
            manifest_bytes, overwrite=True, content_settings=PLAIN_JSON
        )

    retrain_state = {
        "last_attempt_utc": now_utc,
        "last_run_id": run_uuid,
        "outcome": "promoted" if promote else "rejected",
        "winner_model_type": winner_type,
        "winner_val_mae_pp": winner_val["occupancy_mae_pp"],
        "winner_test_mae_pp": winner_test["occupancy_mae_pp"],
        "cohort_size": len(cohort),
        "feature_count": len(features),
    }
    serving_container.get_blob_client("ops/retrain_state.json").upload_blob(
        json.dumps(retrain_state, indent=2, sort_keys=True).encode("utf-8"),
        overwrite=True,
        content_settings=PLAIN_JSON,
    )

    print("=== MODEL COMPARISON SUMMARY (FULL ISLAND) ===")
    print(json.dumps(manifest["model_comparison"], indent=2))
    print("=== MULTI-HORIZON & QUANTILE SUMMARY ===")
    print(json.dumps(multi_horizon_metrics, indent=2))
    print("=== LEGACY 200-COHORT BENCHMARK ===")
    print(json.dumps(legacy_200_benchmark, indent=2))
    print("=== TOP 10 FEATURES BY GAIN (%) ===")
    print(json.dumps(dict(list(feature_importance_gain.items())[:10]), indent=2))
    print("=== PROMOTION DECISION ===")
    print(json.dumps(manifest["promotion_decision"], indent=2))


if __name__ == "__main__":
    main()
