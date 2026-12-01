"""Azure ML training & evaluation for Motorcycle ('Y') and Heavy Vehicle ('H') parking lots.

Runs cleanly on `cpu-cluster` (Standard_DS2_v2) with Managed Identity and MLflow logging:
1. Compacts 7 weeks (1,176 consecutive hours) of raw Bronze snapshots into
   `gold/aux_lots/lot_type={Y,H}/hourly.parquet` (cached after first run).
2. Seeds `serving/feature_cache/aux_hourly_window_169h.json.gz` + `aux_latest.json`
   from the last 9 days of live Bronze snapshots so Day-1 inference has exact `lag_168h`.
3. Builds leak-free exact-time temporal + HDB metadata + SG MOM holiday + NEA rainfall
   features (ablation comparing 27-feature v2 vs 29-feature v2+local_rain and LightGBM vs HGB).
4. Trains full multi-horizon (+1h / +2h / +3h) point and P10/P90 quantile LightGBM bundles
   for each lot type and publishes them under isolated `models/active_aux/{Y,H}/` paths
   without touching the Car ('C') incumbent under `models/active/`.
"""

from __future__ import annotations

import argparse
import gc
import io
import json
import uuid
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from typing import Any

import lightgbm as lgb
import mlflow
import numpy as np
import pandas as pd
import pyarrow.parquet as pq
from azure.identity import DefaultAzureCredential
from azure.storage.blob import ContainerClient, ContentSettings
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

from compact_aux_lots import (
    AUX_LOT_TYPES,
    GOLD_AUX_PREFIX,
    compact_aux_lots_from_bronze,
    seed_aux_feature_cache_from_bronze,
)
from enrichment import (
    BASE_TEMPORAL_FEATURES,
    FEATURES_V2,
    SG_PUBLIC_HOLIDAYS,
    encode_carpark_metadata,
)

SGT = timezone(timedelta(hours=8))
FEATURES_V2_LOCAL_RAIN = [*FEATURES_V2, "rainfall_local_mm", "is_local_raining"]
LOT_TYPE_LABELS = {
    "Y": "Motorcycle (Y)",
    "H": "Heavy Vehicle (H)",
}
PLAIN_JSON = ContentSettings(content_type="application/json")
PLAIN_TEXT = ContentSettings(content_type="text/plain; charset=utf-8")


def _load_catalog(serving_container: ContainerClient) -> dict[str, dict[str, Any]]:
    try:
        raw = serving_container.get_blob_client("metadata/carparks_catalog.json").download_blob().readall()
        doc = json.loads(raw)
        return doc.get("carparks", {}) if isinstance(doc, dict) else {}
    except Exception as exc:
        print(f"Warning: could not load catalog ({exc}); using defaults.")
        return {}


def _load_nea_rainfall(
    gold_container: ContainerClient,
    blob_name: str,
) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, float]]]:
    try:
        raw = gold_container.get_blob_client(blob_name).download_blob().readall()
        doc = json.loads(raw)
        if not isinstance(doc, dict):
            return {}, {}
        return doc.get("hourly") or {}, doc.get("stations") or {}
    except Exception as exc:
        print(f"Warning: could not load NEA rainfall ({exc}); defaulting to 0.0.")
        return {}, {}


def build_exact_hourly_features(raw_df: pd.DataFrame) -> pd.DataFrame:
    """Compute exact-time 14 base temporal features & +1h/+2h/+3h targets with ZERO gap bridging."""
    df = raw_df.copy()
    df["hour_slot"] = pd.to_datetime(df["hour_slot"], utc=True)
    df = df.sort_values(["carpark_number", "hour_slot"]).drop_duplicates(
        subset=["carpark_number", "hour_slot"], keep="last"
    )

    min_ts = df["hour_slot"].min()
    max_ts = df["hour_slot"].max()
    full_hours = pd.date_range(min_ts, max_ts, freq="1h", tz="UTC")
    carparks = sorted(df["carpark_number"].unique().tolist())

    grid_idx = pd.MultiIndex.from_product([carparks, full_hours], names=["carpark_number", "hour_slot"])
    indexed = df.set_index(["carpark_number", "hour_slot"])[["total_lots", "lots_available", "occupancy_rate"]]
    grid = indexed.reindex(grid_idx)
    grid["observed"] = grid["occupancy_rate"].notna()

    grp_occ = grid.groupby(level=0, sort=False)["occupancy_rate"]
    grp_avail = grid.groupby(level=0, sort=False)["lots_available"]

    for lag in (1, 2, 3, 24, 168):
        grid[f"lag_{lag}h"] = grp_occ.shift(lag)

    grid["rolling_mean_3h"] = grp_occ.transform(lambda s: s.rolling(3, min_periods=1).mean())
    grid["rolling_mean_6h"] = grp_occ.transform(lambda s: s.rolling(6, min_periods=1).mean())
    grid["rolling_std_24h"] = grp_occ.transform(lambda s: s.rolling(24, min_periods=2).std(ddof=1))
    grid["occupancy_change_1h"] = grid["occupancy_rate"] - grid["lag_1h"]
    grid["weekly_persistence"] = grp_occ.shift(167)

    for h in (1, 2, 3):
        grid[f"actual_occ_h{h}"] = grp_occ.shift(-h)
        grid[f"actual_avail_h{h}"] = grp_avail.shift(-h)

    out = grid.loc[grid["observed"]].drop(columns=["observed"]).reset_index()
    ts_sgt = out["hour_slot"].dt.tz_convert(SGT)
    out["hour"] = ts_sgt.dt.hour.astype(np.int32)
    out["day_of_week"] = ts_sgt.dt.weekday.astype(np.int32)
    out["is_weekend"] = (out["day_of_week"] >= 5).astype(np.int32)
    return out


def _attach_enrichment(
    df: pd.DataFrame,
    catalog: dict[str, dict[str, Any]],
    rainfall_hourly: dict[str, dict[str, Any]],
    rainfall_stations: dict[str, dict[str, float]],
) -> pd.DataFrame:
    out = df.copy()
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

    ts_sgt = pd.to_datetime(out["hour_slot"], utc=True).dt.tz_convert(SGT)
    day_str = ts_sgt.dt.strftime("%Y-%m-%d")
    next_day_str = (ts_sgt + pd.Timedelta(days=1)).dt.strftime("%Y-%m-%d")
    out["is_public_holiday"] = day_str.isin(SG_PUBLIC_HOLIDAYS).astype(np.float32)
    out["is_holiday_eve"] = next_day_str.isin(SG_PUBLIC_HOLIDAYS).astype(np.float32)

    if rainfall_hourly:
        slot_iso = ts_sgt.dt.strftime("%Y-%m-%dT%H:00:00+08:00")
        rain_mean_map = {k: float(v.get("rainfall_island_mean_mm") or 0.0) for k, v in rainfall_hourly.items()}
        rain_flag_map = {k: float(1 if v.get("is_raining") else 0) for k, v in rainfall_hourly.items()}
        out["rainfall_island_mean_mm"] = slot_iso.map(rain_mean_map).fillna(0.0).astype(np.float32)
        out["is_raining"] = slot_iso.map(rain_flag_map).fillna(0.0).astype(np.float32)

        if rainfall_stations:
            st_ids = sorted(rainfall_stations.keys())
            st_lat = np.array([float(rainfall_stations[s]["lat"]) for s in st_ids], dtype=np.float64)
            st_lon = np.array([float(rainfall_stations[s]["lon"]) for s in st_ids], dtype=np.float64)
            cp_to_sid: dict[str, str] = {}
            for _, mrow in meta_df.iterrows():
                clat = float(mrow["lat"])
                clon = float(mrow["lon"])
                dlat = (st_lat - clat) * 111_320.0
                dlon = (st_lon - clon) * 111_320.0 * np.cos(np.radians((st_lat + clat) * 0.5))
                cp_to_sid[str(mrow["carpark_number"])] = st_ids[int(np.argmin(dlat * dlat + dlon * dlon))]

            st_rain_lookup: dict[tuple[str, str], float] = {}
            valid_slots = set(rainfall_hourly.keys())
            for skey, sdoc in rainfall_hourly.items():
                st_mm = sdoc.get("station_mm")
                if isinstance(st_mm, dict):
                    for sid, mm_val in st_mm.items():
                        st_rain_lookup[(skey, str(sid))] = float(mm_val)

            nearest_sid = out["carpark_number"].astype(str).map(cp_to_sid).to_numpy()
            slot_arr = slot_iso.to_numpy()
            island_arr = out["rainfall_island_mean_mm"].to_numpy()
            local_vals = np.empty(len(out), dtype=np.float32)
            for idx in range(len(out)):
                sk = slot_arr[idx]
                if sk in valid_slots:
                    local_vals[idx] = st_rain_lookup.get((sk, nearest_sid[idx]), 0.0)
                else:
                    local_vals[idx] = island_arr[idx]
            out["rainfall_local_mm"] = local_vals
            out["is_local_raining"] = (local_vals >= 0.4).astype(np.float32)
        else:
            out["rainfall_local_mm"] = out["rainfall_island_mean_mm"]
            out["is_local_raining"] = out["is_raining"]
    else:
        for col in ("rainfall_island_mean_mm", "is_raining", "rainfall_local_mm", "is_local_raining"):
            out[col] = np.float32(0.0)

    return out


def _compute_metrics(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    total_lots: np.ndarray,
    actual_avail: np.ndarray,
) -> dict[str, float | int]:
    y = np.asarray(y_true, dtype=np.float64)
    pred = np.clip(np.asarray(y_pred, dtype=np.float64), 0.0, 1.0)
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


def _detect_static_carparks(
    train_frame: pd.DataFrame,
    min_rows: int = 48,
) -> tuple[set[str], set[str], set[str]]:
    """Identify static / quasi-static sensors strictly on training data (zero val/test leakage).

    Returns `(constant_full, constant_empty, static_season_or_quasistatic)`.
    Crucial for HDB Motorcycle ('Y') & Heavy ('H') lots where ~97% report frozen monthly
    season-parking remainders (e.g. constant 81.2% or 42.7%) rather than live gantry counters.
    """
    ordered = train_frame.sort_values(["carpark_number", "hour_slot"])
    grp = ordered.groupby("carpark_number")["occupancy_rate"].agg(["count", "min", "max", "std"])
    diffs = (
        ordered.groupby("carpark_number")["occupancy_rate"]
        .diff()
        .abs()
        .groupby(ordered["carpark_number"])
        .apply(lambda s: float((s.dropna() > 1e-4).mean()) if len(s.dropna()) > 0 else 0.0)
    )
    grp["active_change_ratio"] = diffs
    eligible = grp[grp["count"] >= min_rows]

    zero_var = eligible[(eligible["max"] - eligible["min"]) <= 1e-4]
    const_full = set(zero_var[zero_var["min"] >= 0.995].index.tolist())
    const_empty = set(zero_var[zero_var["max"] <= 0.005].index.tolist())
    const_mid = set(zero_var.index.tolist()) - const_full - const_empty

    # Quasi-static counters (e.g. manual monthly season updates changing <2% of hours or std <0.5 pp)
    quasi_static = set(
        eligible[
            (eligible["std"].fillna(0.0) < 0.005) | (eligible["active_change_ratio"].fillna(0.0) < 0.02)
        ].index.tolist()
    ) - const_full - const_empty

    return const_full, const_empty, (const_mid | quasi_static)


def _train_quantile_pair(
    x_train: np.ndarray,
    y_train: np.ndarray,
    x_val: np.ndarray,
    y_val: np.ndarray,
) -> tuple[lgb.LGBMRegressor, lgb.LGBMRegressor]:
    common = {
        "objective": "quantile",
        "learning_rate": 0.05,
        "num_leaves": 31,
        "min_child_samples": 30,
        "subsample": 0.85,
        "colsample_bytree": 0.85,
        "reg_lambda": 1.0,
        "n_estimators": 220,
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


def train_and_promote_lot_type(
    lot_type: str,
    *,
    gold_container: ContainerClient,
    models_container: ContainerClient,
    catalog: dict[str, dict[str, Any]],
    rainfall_hourly: dict[str, dict[str, Any]],
    rainfall_stations: dict[str, dict[str, float]],
    run_uuid: str,
) -> dict[str, Any]:
    """Train, benchmark, and promote a multi-horizon + quantile LightGBM bundle for one lot type."""
    parquet_blob = f"{GOLD_AUX_PREFIX}/lot_type={lot_type}/hourly.parquet"
    raw_bytes = gold_container.get_blob_client(parquet_blob).download_blob().readall()
    raw_df = pq.read_table(io.BytesIO(raw_bytes)).to_pandas()
    print(f"\n=== [{lot_type} · {LOT_TYPE_LABELS[lot_type]}] Loaded {len(raw_df):,} hourly rows ({raw_df['carpark_number'].nunique()} carparks) ===")

    feat_df = build_exact_hourly_features(raw_df)
    enriched = _attach_enrichment(feat_df, catalog, rainfall_hourly, rainfall_stations)

    ts = pd.to_datetime(enriched["hour_slot"], utc=True)
    enriched["input_epoch"] = ((ts - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta("1s")).astype("int64")
    min_ep = int(enriched["input_epoch"].min())
    max_ep = int(enriched["input_epoch"].max())
    archive_end_ep = max_ep + 3600
    hour = 3600
    week = 7 * 24 * hour

    if archive_end_ep - min_ep < 6 * week:
        raise ValueError(f"Lot type {lot_type} spans only {(archive_end_ep - min_ep) / week:.2f} weeks; need >= 6.")

    test_end = archive_end_ep
    test_start = test_end - week
    val_end = test_start
    val_start = val_end - week
    train_end = val_start
    train_start = max(min_ep + week, train_end - 4 * week)

    def _mask(frame: pd.DataFrame, start_ep: int, end_ep: int, horizon_h: int = 1) -> pd.Series:
        return (frame["input_epoch"] >= start_ep) & (frame["input_epoch"] + horizon_h * hour < end_ep)

    # Static-sensor exclusion strictly on training window (zero val/test leakage)
    train_raw = enriched.loc[_mask(enriched, train_start, train_end, 1)].dropna(
        subset=[*FEATURES_V2_LOCAL_RAIN, "actual_occ_h1"]
    )
    const_full, const_empty, static_season = _detect_static_carparks(train_raw)
    static_excluded = const_full | const_empty | static_season
    train_dyn = train_raw.loc[~train_raw["carpark_number"].isin(static_excluded)] if static_excluded else train_raw

    cohort_counts = (
        train_dyn.groupby("carpark_number")
        .size()
        .reset_index(name="cnt")
        .sort_values(["cnt", "carpark_number"], ascending=[False, True])
    )
    cohort = cohort_counts.loc[cohort_counts["cnt"] >= 48, "carpark_number"].tolist()
    total_observed_cps = int(raw_df["carpark_number"].nunique())
    sub = enriched.loc[enriched["carpark_number"].isin(cohort)].copy()

    req_h1 = [*FEATURES_V2_LOCAL_RAIN, "actual_occ_h1", "actual_avail_h1", "weekly_persistence"]
    train_df = sub.loc[_mask(sub, train_start, train_end, 1)].dropna(subset=[*FEATURES_V2_LOCAL_RAIN, "actual_occ_h1"]).copy()
    val_df = sub.loc[_mask(sub, val_start, val_end, 1)].dropna(subset=req_h1).copy()
    test_df = sub.loc[_mask(sub, test_start, test_end, 1)].dropna(subset=req_h1).copy()

    print(
        f"[{lot_type}] Dynamic EPS cohort={len(cohort)}/{total_observed_cps} "
        f"(excluded: full={len(const_full)}, empty={len(const_empty)}, static_season={len(static_season)}) | "
        f"train={len(train_df):,}, val={len(val_df):,}, test={len(test_df):,}"
    )

    y_train = train_df["actual_occ_h1"].to_numpy(dtype=np.float64)
    y_val = val_df["actual_occ_h1"].to_numpy(dtype=np.float64)
    y_test = test_df["actual_occ_h1"].to_numpy(dtype=np.float64)
    val_tot = val_df["total_lots"].to_numpy(dtype=np.float64)
    val_avail = val_df["actual_avail_h1"].to_numpy(dtype=np.float64)
    test_tot = test_df["total_lots"].to_numpy(dtype=np.float64)
    test_avail = test_df["actual_avail_h1"].to_numpy(dtype=np.float64)

    # 1. Honest baselines
    val_pers = _compute_metrics(y_val, val_df["occupancy_rate"].to_numpy(), val_tot, val_avail)
    test_pers = _compute_metrics(y_test, test_df["occupancy_rate"].to_numpy(), test_tot, test_avail)
    val_weekly = _compute_metrics(y_val, val_df["weekly_persistence"].to_numpy(), val_tot, val_avail)
    test_weekly = _compute_metrics(y_test, test_df["weekly_persistence"].to_numpy(), test_tot, test_avail)

    # 2. Candidate models: LightGBM (27f v2), LightGBM (29f v2+local_rain), and HGB (27f v2)
    adaptive_min_child = max(10, min(30, len(train_df) // 80))
    adaptive_leaves = 15 if len(train_df) < 3000 else 31
    lgb_params = {
        "objective": "regression_l1",
        "metric": "l1",
        "learning_rate": 0.05,
        "num_leaves": adaptive_leaves,
        "min_child_samples": adaptive_min_child,
        "subsample": 0.85,
        "colsample_bytree": 0.85,
        "reg_lambda": 1.0,
        "n_estimators": 450,
        "random_state": 42,
        "n_jobs": -1,
        "verbose": -1,
    }

    candidates: dict[str, dict[str, Any]] = {}
    for cand_name, feat_list in (
        ("lgbm_v2_27f", FEATURES_V2),
        ("lgbm_v2_local_rain_29f", FEATURES_V2_LOCAL_RAIN),
    ):
        x_tr = train_df[feat_list].astype(np.float32).to_numpy()
        x_va = val_df[feat_list].astype(np.float32).to_numpy()
        x_te = test_df[feat_list].astype(np.float32).to_numpy()
        mdl = lgb.LGBMRegressor(**lgb_params)
        mdl.fit(x_tr, y_train, eval_set=[(x_va, y_val)], callbacks=[lgb.early_stopping(25, verbose=False)])
        va_p = np.clip(mdl.predict(x_va), 0.0, 1.0)
        te_p = np.clip(mdl.predict(x_te), 0.0, 1.0)
        candidates[cand_name] = {
            "model": mdl,
            "features": feat_list,
            "val": _compute_metrics(y_val, va_p, val_tot, val_avail),
            "test": _compute_metrics(y_test, te_p, test_tot, test_avail),
            "best_iteration": int(mdl.best_iteration_ or lgb_params["n_estimators"]),
        }

    # Candidate C: HistGradientBoostingRegressor (27f v2)
    x_tr_27 = train_df[FEATURES_V2].astype(np.float32).to_numpy()
    x_va_27 = val_df[FEATURES_V2].astype(np.float32).to_numpy()
    x_te_27 = test_df[FEATURES_V2].astype(np.float32).to_numpy()
    hgb = HistGradientBoostingRegressor(
        max_iter=160, learning_rate=0.07, max_leaf_nodes=31, l2_regularization=1.0, random_state=42, early_stopping=False
    )
    hgb.fit(x_tr_27, y_train)
    val_hgb = _compute_metrics(y_val, hgb.predict(x_va_27), val_tot, val_avail)
    test_hgb = _compute_metrics(y_test, hgb.predict(x_te_27), test_tot, test_avail)

    # Pick winning LightGBM feature set strictly by Validation MAE (tie-break RMSE, prefer simpler 27f on tie)
    c27 = candidates["lgbm_v2_27f"]
    c29 = candidates["lgbm_v2_local_rain_29f"]
    if (c29["val"]["occupancy_mae"], c29["val"]["occupancy_rmse"]) < (
        c27["val"]["occupancy_mae"],
        c27["val"]["occupancy_rmse"],
    ):
        win_key = "lgbm_v2_local_rain_29f"
    else:
        win_key = "lgbm_v2_27f"
    winner = candidates[win_key]
    win_features: list[str] = winner["features"]
    win_model: lgb.LGBMRegressor = winner["model"]

    print(
        f"[{lot_type}] Val MAE (pp): pers={val_pers['occupancy_mae_pp']:.4f} | weekly={val_weekly['occupancy_mae_pp']:.4f} | "
        f"HGB={val_hgb['occupancy_mae_pp']:.4f} | LGBM-27f={c27['val']['occupancy_mae_pp']:.4f} | "
        f"LGBM-29f(+local_rain)={c29['val']['occupancy_mae_pp']:.4f} -> winner={win_key}"
    )
    print(
        f"[{lot_type}] Test MAE (pp): pers={test_pers['occupancy_mae_pp']:.4f} | weekly={test_weekly['occupancy_mae_pp']:.4f} | "
        f"HGB={test_hgb['occupancy_mae_pp']:.4f} | LGBM-27f={c27['test']['occupancy_mae_pp']:.4f} | "
        f"LGBM-29f(+local_rain)={c29['test']['occupancy_mae_pp']:.4f} | Winner Test R2={winner['test']['r2']:.4f} | "
        f"Lots MAE={winner['test']['available_lots_mae']:.2f}"
    )

    # 3. Train +1h P10/P90 quantiles + (+2h, +3h) point & quantile models on winning feature set
    x_tr_w = train_df[win_features].astype(np.float32).to_numpy()
    x_va_w = val_df[win_features].astype(np.float32).to_numpy()
    x_te_w = test_df[win_features].astype(np.float32).to_numpy()
    h1_p10, h1_p90 = _train_quantile_pair(x_tr_w, y_train, x_va_w, y_val)

    aux_blobs: dict[str, bytes] = {
        "model_h1_p10.txt": h1_p10.booster_.model_to_string().encode("utf-8"),
        "model_h1_p90.txt": h1_p90.booster_.model_to_string().encode("utf-8"),
    }
    multi_horizon_metrics: dict[str, Any] = {
        "1h": {
            "val": winner["val"],
            "test": winner["test"],
            "test_persistence": test_pers,
            "val_quantiles": _compute_quantile_metrics(y_val, h1_p10.predict(x_va_w), h1_p90.predict(x_va_w)),
            "test_quantiles": _compute_quantile_metrics(y_test, h1_p10.predict(x_te_w), h1_p90.predict(x_te_w)),
        }
    }

    for h in (2, 3):
        occ_col = f"actual_occ_h{h}"
        avail_col = f"actual_avail_h{h}"
        tr_h = sub.loc[_mask(sub, train_start, train_end, h)].dropna(subset=[*win_features, occ_col])
        va_h = sub.loc[_mask(sub, val_start, val_end, h)].dropna(subset=[*win_features, occ_col, avail_col])
        te_h = sub.loc[_mask(sub, test_start, test_end, h)].dropna(subset=[*win_features, occ_col, avail_col])

        xh_tr = tr_h[win_features].astype(np.float32).to_numpy()
        yh_tr = tr_h[occ_col].to_numpy(dtype=np.float64)
        xh_va = va_h[win_features].astype(np.float32).to_numpy()
        yh_va = va_h[occ_col].to_numpy(dtype=np.float64)
        xh_te = te_h[win_features].astype(np.float32).to_numpy()
        yh_te = te_h[occ_col].to_numpy(dtype=np.float64)

        mh_pt = lgb.LGBMRegressor(**{**lgb_params, "n_estimators": 300})
        mh_pt.fit(xh_tr, yh_tr, eval_set=[(xh_va, yh_va)], callbacks=[lgb.early_stopping(20, verbose=False)])
        mh_p10, mh_p90 = _train_quantile_pair(xh_tr, yh_tr, xh_va, yh_va)

        aux_blobs[f"model_h{h}.txt"] = mh_pt.booster_.model_to_string().encode("utf-8")
        aux_blobs[f"model_h{h}_p10.txt"] = mh_p10.booster_.model_to_string().encode("utf-8")
        aux_blobs[f"model_h{h}_p90.txt"] = mh_p90.booster_.model_to_string().encode("utf-8")

        multi_horizon_metrics[f"{h}h"] = {
            "val": _compute_metrics(yh_va, mh_pt.predict(xh_va), va_h["total_lots"].to_numpy(), va_h[avail_col].to_numpy()),
            "test": _compute_metrics(yh_te, mh_pt.predict(xh_te), te_h["total_lots"].to_numpy(), te_h[avail_col].to_numpy()),
            "test_persistence": _compute_metrics(yh_te, te_h["occupancy_rate"].to_numpy(), te_h["total_lots"].to_numpy(), te_h[avail_col].to_numpy()),
            "val_quantiles": _compute_quantile_metrics(yh_va, mh_p10.predict(xh_va), mh_p90.predict(xh_va)),
            "test_quantiles": _compute_quantile_metrics(yh_te, mh_p10.predict(xh_te), mh_p90.predict(xh_te)),
        }

    # Global gain feature importance + total rainfall sensitivity (%)
    gains = win_model.booster_.feature_importance(importance_type="gain").astype(np.float64)
    gain_sum = float(gains.sum()) or 1.0
    feat_importance = {
        fname: round(float(g / gain_sum) * 100.0, 3)
        for fname, g in sorted(zip(win_features, gains), key=lambda kv: kv[1], reverse=True)
    }
    rain_cols = {"rainfall_island_mean_mm", "is_raining", "rainfall_local_mm", "is_local_raining"}
    rain_gain_pct = round(sum(v for k, v in feat_importance.items() if k in rain_cols), 3)

    beats_persistence = (
        winner["val"]["occupancy_mae"] < val_pers["occupancy_mae"]
        and winner["val"]["occupancy_rmse"] <= val_pers["occupancy_rmse"]
    )
    now_utc = datetime.now(timezone.utc).isoformat(timespec="seconds")

    def _iso_sgt(ep: int) -> str:
        return datetime.fromtimestamp(ep, tz=SGT).isoformat()

    model_bytes = win_model.booster_.model_to_string().encode("utf-8")
    model_sha = sha256(model_bytes).hexdigest()

    active_prefix = f"active_aux/{lot_type}"
    run_prefix = f"registry/aux_runs/{lot_type}/{run_uuid}"

    aux_manifest_entries: dict[str, dict[str, str]] = {}
    for fname, raw_b in aux_blobs.items():
        key = fname.removeprefix("model_").removesuffix(".txt")
        aux_manifest_entries[key] = {
            "blob": f"{active_prefix}/{fname}",
            "format": "lightgbm_txt",
            "sha256": sha256(raw_b).hexdigest(),
        }

    manifest = {
        "schema_version": 2,
        "lot_type": lot_type,
        "lot_type_label": LOT_TYPE_LABELS[lot_type],
        "model_version": f"aux-{lot_type.lower()}-{run_uuid[:8]}",
        "run_uuid": run_uuid,
        "trained_at_utc": now_utc,
        "model_type": "LightGBM",
        "model_format": "lightgbm_txt",
        "winning_candidate": win_key,
        "promoted": bool(beats_persistence),
        "model_blob": f"{active_prefix}/model.txt",
        "model_sha256": model_sha,
        "feature_schema_blob": f"{active_prefix}/feature_schema.json",
        "features": win_features,
        "base_temporal_features": BASE_TEMPORAL_FEATURES,
        "supported_horizons_hours": [1, 2, 3],
        "has_confidence_bands": True,
        "auxiliary_models": aux_manifest_entries,
        "cohort_size": len(cohort),
        "total_observed_carparks": total_observed_cps,
        "dynamic_sensor_share_pct": round((len(cohort) / max(1, total_observed_cps)) * 100.0, 2),
        "cohort": cohort,
        "excluded_static_sensors": {
            "constant_full_count": len(const_full),
            "constant_empty_count": len(const_empty),
            "static_season_count": len(static_season),
        },
        "split_bounds_sgt": {
            "training": [_iso_sgt(train_start), _iso_sgt(train_end)],
            "validation": [_iso_sgt(val_start), _iso_sgt(val_end)],
            "test": [_iso_sgt(test_start), _iso_sgt(test_end)],
        },
        "metrics": {
            "val_winner": winner["val"],
            "test_winner": winner["test"],
            "val_persistence": val_pers,
            "test_persistence": test_pers,
            "val_weekly_persistence": val_weekly,
            "test_weekly_persistence": test_weekly,
            "val_hgb_27f": val_hgb,
            "test_hgb_27f": test_hgb,
            "ablation": {
                "lgbm_v2_27f": {"val": c27["val"], "test": c27["test"]},
                "lgbm_v2_local_rain_29f": {"val": c29["val"], "test": c29["test"]},
            },
            "multi_horizon": multi_horizon_metrics,
        },
        "rainfall_gain_share_pct": rain_gain_pct,
        "feature_importance_gain_pct": feat_importance,
    }
    schema_doc = {
        "schema_version": 2,
        "lot_type": lot_type,
        "features": win_features,
        "cohort": cohort,
        "target_horizon_hours": 1,
        "supported_horizons_hours": [1, 2, 3],
    }

    # Archive under registry/aux_runs/{lt}/{run_uuid}/ AND promote to active_aux/{lt}/ if beats persistence
    targets = [run_prefix]
    if beats_persistence:
        targets.append(active_prefix)

    manifest_bytes = json.dumps(manifest, indent=2, sort_keys=True).encode("utf-8")
    schema_bytes = json.dumps(schema_doc, indent=2, sort_keys=True).encode("utf-8")
    for prefix in targets:
        models_container.get_blob_client(f"{prefix}/model.txt").upload_blob(
            model_bytes, overwrite=True, content_settings=PLAIN_TEXT
        )
        for fname, raw_b in aux_blobs.items():
            models_container.get_blob_client(f"{prefix}/{fname}").upload_blob(
                raw_b, overwrite=True, content_settings=PLAIN_TEXT
            )
        models_container.get_blob_client(f"{prefix}/feature_schema.json").upload_blob(
            schema_bytes, overwrite=True, content_settings=PLAIN_JSON
        )
        models_container.get_blob_client(f"{prefix}/manifest.json").upload_blob(
            manifest_bytes, overwrite=True, content_settings=PLAIN_JSON
        )

    # Log to MLflow cleanly
    mlflow.log_metrics(
        {
            f"{lot_type}_val_mae_pp": float(winner["val"]["occupancy_mae_pp"]),
            f"{lot_type}_test_mae_pp": float(winner["test"]["occupancy_mae_pp"]),
            f"{lot_type}_test_r2": float(winner["test"]["r2"]),
            f"{lot_type}_test_lots_mae": float(winner["test"]["available_lots_mae"]),
            f"{lot_type}_test_pers_mae_pp": float(test_pers["occupancy_mae_pp"]),
            f"{lot_type}_val_27f_mae_pp": float(c27["val"]["occupancy_mae_pp"]),
            f"{lot_type}_val_29f_local_rain_mae_pp": float(c29["val"]["occupancy_mae_pp"]),
            f"{lot_type}_rain_gain_pct": float(rain_gain_pct),
            f"{lot_type}_cohort_size": float(len(cohort)),
        }
    )

    gc.collect()
    return {
        "lot_type": lot_type,
        "lot_type_label": LOT_TYPE_LABELS[lot_type],
        "promoted": bool(beats_persistence),
        "model_version": manifest["model_version"],
        "winning_candidate": win_key,
        "feature_count": len(win_features),
        "cohort_size": len(cohort),
        "total_observed_carparks": total_observed_cps,
        "dynamic_sensor_share_pct": round((len(cohort) / max(1, total_observed_cps)) * 100.0, 2),
        "cohort_sample": cohort[:15],
        "excluded_static_sensors": manifest["excluded_static_sensors"],
        "val_mae_pp": winner["val"]["occupancy_mae_pp"],
        "test_mae_pp": winner["test"]["occupancy_mae_pp"],
        "test_r2": winner["test"]["r2"],
        "test_available_lots_mae": winner["test"]["available_lots_mae"],
        "test_persistence_mae_pp": test_pers["occupancy_mae_pp"],
        "test_mae_gain_vs_persistence_pct": round(
            (1.0 - winner["test"]["occupancy_mae"] / max(test_pers["occupancy_mae"], 1e-9)) * 100.0, 2
        ),
        "ablation_val_27f_mae_pp": c27["val"]["occupancy_mae_pp"],
        "ablation_val_29f_local_rain_mae_pp": c29["val"]["occupancy_mae_pp"],
        "rainfall_gain_share_pct": rain_gain_pct,
        "multi_horizon_test_mae_pp": {
            h: multi_horizon_metrics[h]["test"]["occupancy_mae_pp"] for h in ("1h", "2h", "3h")
        },
        "coverage_80_test_pct": {
            h: multi_horizon_metrics[h]["test_quantiles"]["empirical_coverage_80_pct"] for h in ("1h", "2h", "3h")
        },
        "top_features": list(feat_importance.items())[:8],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--storage-account-url", default="https://sthdbparking.blob.core.windows.net")
    parser.add_argument("--history-prefix", default="history/eval-20260921_20261108")
    parser.add_argument("--rainfall-blob", default="external/nea_rainfall_hourly.json")
    parser.add_argument("--force-compact", action="store_true")
    parser.add_argument("--skip-seed-cache", action="store_true")
    parser.add_argument("--experiment-name", default="hdb-parking-aux-lots-forecast")
    args = parser.parse_args()

    cred = DefaultAzureCredential()
    bronze_container = ContainerClient(account_url=args.storage_account_url, container_name="bronze", credential=cred)
    gold_container = ContainerClient(account_url=args.storage_account_url, container_name="gold", credential=cred)
    models_container = ContainerClient(account_url=args.storage_account_url, container_name="models", credential=cred)
    serving_container = ContainerClient(account_url=args.storage_account_url, container_name="serving", credential=cred)

    run_uuid = str(uuid.uuid4())
    print(f"=== ParkAhead Multi-Vehicle ML Training (Motorcycle Y & Heavy H) | run={run_uuid} ===")

    compaction = compact_aux_lots_from_bronze(
        bronze_container,
        gold_container,
        history_prefix=args.history_prefix,
        force=args.force_compact,
    )
    print("Bronze -> Gold aux compaction:", json.dumps(compaction, indent=2))

    seed_res: dict[str, Any] = {"status": "skipped"}
    if not args.skip_seed_cache:
        seed_res = seed_aux_feature_cache_from_bronze(bronze_container, serving_container, lookback_days=9)
        print("Live Bronze -> 169h aux feature cache seed:", json.dumps(seed_res, indent=2))

    catalog = _load_catalog(serving_container)
    rainfall_hourly, rainfall_stations = _load_nea_rainfall(gold_container, args.rainfall_blob)
    print(f"Loaded catalog={len(catalog)} carparks, NEA rainfall={len(rainfall_hourly)} hours / {len(rainfall_stations)} stations")

    mlflow.set_experiment(args.experiment_name)
    summaries: dict[str, Any] = {}
    with mlflow.start_run(run_name=f"aux-lots-{run_uuid[:8]}"):
        mlflow.log_params({"run_uuid": run_uuid, "history_prefix": args.history_prefix})
        for lt in AUX_LOT_TYPES:
            summaries[lt] = train_and_promote_lot_type(
                lt,
                gold_container=gold_container,
                models_container=models_container,
                catalog=catalog,
                rainfall_hourly=rainfall_hourly,
                rainfall_stations=rainfall_stations,
                run_uuid=run_uuid,
            )

    summary_doc = {
        "schema_version": 1,
        "run_uuid": run_uuid,
        "updated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "compaction": compaction,
        "feature_cache_seed": seed_res,
        "lot_types": summaries,
    }
    models_container.get_blob_client("active_aux/summary.json").upload_blob(
        json.dumps(summary_doc, indent=2, sort_keys=True).encode("utf-8"),
        overwrite=True,
        content_settings=PLAIN_JSON,
    )
    print("\n=== MULTI-VEHICLE AUX TRAINING SUMMARY ===")
    print(json.dumps(summary_doc["lot_types"], indent=2))


if __name__ == "__main__":
    main()
