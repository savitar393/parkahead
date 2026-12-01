from __future__ import annotations

import gzip
import json
import math
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np

try:
    import pytest
    _approx = pytest.approx
except ImportError:
    class _Approx:
        def __init__(self, expected: float, abs: float = 1e-6):
            self.expected = expected
            self.abs = abs

        def __eq__(self, other: object) -> bool:
            return isinstance(other, (int, float)) and math.isclose(other, self.expected, abs_tol=self.abs)

    _approx = _Approx  # type: ignore[assignment]

FUNCTIONS_DIR = Path(__file__).resolve().parents[1] / "azure" / "functions"
if str(FUNCTIONS_DIR) not in sys.path:
    sys.path.insert(0, str(FUNCTIONS_DIR))

from api_handlers import (  # noqa: E402
    CATALOG_BLOB,
    CURRENT_POINTER_BLOB,
    GOLD_ANALYTICS_SUMMARY_BLOB,
    LOT_TYPES_BLOB,
    RECENT_FORECASTS_COMPACT_BLOB,
    ResourceNotFoundError,
    clear_caches,
    handle_alternatives,
    handle_carpark_detail,
    handle_carpark_history,
    handle_list_carparks,
    handle_summary,
)
from drift_monitor import (  # noqa: E402
    collect_rolling_feature_samples,
    compute_psi,
    evaluate_retrain_decision,
)
from feature_cache import (  # noqa: E402
    HISTORY_BLOB,
    SGT,
    compute_features_for_slot,
    detect_sensor_anomalies,
    prune_window,
)
from geo import haversine_meters, svy21_to_wgs84  # noqa: E402
from inference_engine import FORECAST_LATEST_BLOB, score_feature_cache  # noqa: E402


class _FakeBlobDownload:
    def __init__(self, data: bytes):
        self._data = data

    def readall(self) -> bytes:
        return self._data


class _FakeBlobClient:
    def __init__(self, store: dict[str, bytes], name: str):
        self._store = store
        self._name = name

    def exists(self) -> bool:
        return self._name in self._store

    def download_blob(self) -> _FakeBlobDownload:
        if self._name not in self._store:
            raise ResourceNotFoundError(self._name)
        return _FakeBlobDownload(self._store[self._name])

    def upload_blob(self, data: bytes, overwrite: bool = False, **kwargs: Any) -> None:
        if not overwrite and self._name in self._store:
            raise FileExistsError(self._name)
        self._store[self._name] = bytes(data)


class _FakeBlobItem:
    def __init__(self, name: str):
        self.name = name


class _FakeContainerClient:
    def __init__(self, container_name: str, blobs: dict[str, bytes]):
        self.container_name = container_name
        self._blobs = blobs
        self.downloads = 0

    def get_blob_client(self, blob_name: str) -> _FakeBlobClient:
        self.downloads += 1
        return _FakeBlobClient(self._blobs, blob_name)

    def list_blobs(self, name_starts_with: str = "") -> list[_FakeBlobItem]:
        return [_FakeBlobItem(k) for k in self._blobs if k.startswith(name_starts_with)]


def test_svy21_known_landmarks_and_bounds():
    # ACB: Albert Centre near Bugis
    coords = svy21_to_wgs84(30314.7936, 31490.4942)
    assert coords is not None
    lat, lon = coords
    assert 1.300 <= lat <= 1.302
    assert 103.853 <= lon <= 103.855
    assert svy21_to_wgs84(0.0, 0.0) is None
    assert svy21_to_wgs84(float("nan"), 31490.0) is None
    assert haversine_meters(1.301063, 103.854118, 1.301063, 103.854118) == _approx(0.0)


def test_feature_cache_exact_lags_and_no_gap_bridging():
    t0 = datetime(2026, 11, 27, 17, 0, tzinfo=SGT)
    slots: dict[str, dict[str, list]] = {}
    # Populate full 168h history for CP_FULL, but skip t0-2h for CP_GAP
    for h in range(0, 169):
        dt = t0 - timedelta(hours=h)
        skey = dt.isoformat(timespec="seconds")
        occ_full = 0.2 + 0.002 * h
        avail_full = int(round(1000 * (1.0 - occ_full)))
        slots[skey] = {"CP_FULL": [1000, avail_full, dt.astimezone(timezone.utc).isoformat()]}
        if h != 2:
            slots[skey]["CP_GAP"] = [1000, avail_full, dt.astimezone(timezone.utc).isoformat()]

    feats = compute_features_for_slot(t0, slots)
    full = feats["CP_FULL"]
    gap = feats["CP_GAP"]

    assert full["feature_complete"] is True
    assert full["hour"] == 17
    assert full["day_of_week"] == 4  # 2026-11-27 is Friday
    assert full["is_weekend"] == 0
    assert full["lag_1h"] == _approx(0.202, abs=1e-3)
    assert full["lag_168h"] == _approx(0.2 + 0.002 * 168, abs=1e-3)
    assert full["rolling_mean_3h"] is not None
    assert full["rolling_std_24h"] is not None

    # Gap at t-2h must leave lag_2h and all rolling windows null (no gap bridging!)
    assert gap["feature_complete"] is False
    assert gap["lag_1h"] is not None
    assert gap["lag_2h"] is None
    assert gap["rolling_mean_3h"] is None
    assert gap["rolling_mean_6h"] is None
    assert gap["rolling_std_24h"] is None


def test_prune_window_limits_to_169_hours():
    t0 = datetime(2026, 11, 27, 17, 0, tzinfo=SGT)
    slots = {
        (t0 - timedelta(hours=h)).isoformat(timespec="seconds"): {"A": [100, 50, ""]}
        for h in range(0, 200)
    }
    pruned = prune_window(slots, t0)
    assert len(pruned) == 169
    assert (t0 - timedelta(hours=168)).isoformat(timespec="seconds") in pruned
    assert (t0 - timedelta(hours=169)).isoformat(timespec="seconds") not in pruned


class _StubModel:
    def predict(self, x: np.ndarray) -> np.ndarray:
        return np.clip(x[:, 0] + 0.05, 0.0, 1.0)


def test_score_feature_cache_handles_eligibility_and_expiry():
    features = [
        "occupancy_rate", "total_lots", "lag_1h", "lag_2h", "lag_3h",
        "lag_24h", "lag_168h", "rolling_mean_3h", "rolling_mean_6h",
        "rolling_std_24h", "occupancy_change_1h", "hour", "day_of_week", "is_weekend",
    ]
    bundle = {
        "model_version": "v-test-lgbm",
        "model_type": "LightGBM",
        "model_format": "lightgbm_txt",
        "estimator": _StubModel(),
        "features": features,
        "cohort": {"ACB"},
    }
    complete_row = {f: 0.5 for f in features}
    complete_row["total_lots"] = 200
    complete_row["lots_available"] = 100
    incomplete_row = dict(complete_row)
    incomplete_row["lag_168h"] = None

    fc = {
        "input_slot_sgt": "2026-11-27T17:00:00+08:00",
        "input_slot_utc": "2026-11-27T09:00:00+00:00",
        "target_slot_sgt": "2026-11-27T18:00:00+08:00",
        "target_slot_utc": "2026-11-27T10:00:00+00:00",
        "carparks": {"ACB": complete_row, "OUT1": complete_row, "GAP1": incomplete_row},
    }
    out = score_feature_cache(fc, bundle, now_utc=datetime(2026, 11, 27, 9, 30, tzinfo=timezone.utc))
    assert out["is_expired"] is False
    assert out["scored_count"] == 2
    assert out["cohort_scored_count"] == 1
    assert out["predictions"]["ACB"]["eligibility"] == "eligible"
    assert out["predictions"]["ACB"]["predicted_occupancy_rate"] == _approx(0.55, abs=1e-4)
    assert out["predictions"]["ACB"]["estimated_available_lots"] == 90
    assert out["predictions"]["OUT1"]["eligibility"] == "out_of_cohort_scored"
    assert out["predictions"]["GAP1"]["eligibility"] == "insufficient_history"
    assert out["predictions"]["GAP1"]["predicted_occupancy_rate"] is None

    expired = score_feature_cache(fc, bundle, now_utc=datetime(2026, 11, 27, 10, 5, tzinfo=timezone.utc))
    assert expired["is_expired"] is True


def test_compute_psi_detects_shift():
    edges = [0.0, 0.25, 0.5, 0.75, 1.0]
    ref_probs = [0.25, 0.25, 0.25, 0.25]
    same = list(np.linspace(0.05, 0.95, 200))
    shifted = list(np.linspace(0.76, 0.99, 200))

    psi_same = compute_psi(ref_probs, edges, same)
    psi_shifted = compute_psi(ref_probs, edges, shifted)
    assert psi_same is not None and psi_same < 0.05
    assert psi_shifted is not None and psi_shifted > 0.20


def test_rolling_24h_psi_eliminates_single_hour_diurnal_false_positive():
    # Synthetic diurnal cycle: occupancy follows a clean 24h sine wave across 40 carparks.
    # At a single peak-slope hour, occupancy_change_1h is strongly biased vs full-day reference,
    # whereas a rolling 24h window reproduces the full-day distribution cleanly.
    t_end = datetime(2026, 11, 28, 7, 0, tzinfo=SGT)
    slots: dict[str, dict[str, list[Any]]] = {}
    for h in range(48, -1, -1):
        dt = t_end - timedelta(hours=h)
        skey = dt.isoformat(timespec="seconds")
        phase = 2.0 * math.pi * dt.hour / 24.0
        obs: dict[str, list[Any]] = {}
        for i in range(40):
            occ = max(0.05, min(0.95, 0.50 + 0.25 * math.sin(phase) + (i - 20) * 0.005))
            avail = int(round(1000 * (1.0 - occ)))
            obs[f"CP{i:02d}"] = [1000, avail, dt.astimezone(timezone.utc).isoformat()]
        slots[skey] = obs

    # Build reference distribution from first 24h of the identical diurnal process
    ref_end = t_end - timedelta(hours=24)
    ref_samples, ref_hours = collect_rolling_feature_samples(
        slots, ["occupancy_change_1h", "occupancy_rate"], window_hours=24, max_slot_sgt=ref_end
    )
    assert ref_hours == 24
    ref_arr = np.asarray(ref_samples["occupancy_change_1h"], dtype=np.float64)
    edges = np.unique(np.quantile(ref_arr, np.linspace(0.0, 1.0, 9))).tolist()
    counts, _ = np.histogram(ref_arr, bins=edges)
    ref_probs = (counts / counts.sum()).tolist()

    # Single-hour snapshot at steep diurnal transition (07:00 SGT) has huge PSI
    latest_feats = compute_features_for_slot(t_end, slots)
    single_hour_vals = [float(r["occupancy_change_1h"]) for r in latest_feats.values() if r["occupancy_change_1h"] is not None]
    psi_single = compute_psi(ref_probs, edges, single_hour_vals)
    assert psi_single is not None and psi_single > 0.50

    # Rolling 24h window matches the diurnal reference with near-zero PSI
    roll_samples, roll_hours = collect_rolling_feature_samples(
        slots, ["occupancy_change_1h", "occupancy_rate"], window_hours=24, max_slot_sgt=t_end
    )
    assert roll_hours == 24
    psi_rolling = compute_psi(ref_probs, edges, roll_samples["occupancy_change_1h"])
    assert psi_rolling is not None and psi_rolling < 0.05


def test_three_tier_retrain_decision_priority_and_cooldown():
    # 1. Tier 1 performance takes top priority even when Tier 2 & Tier 3 also fire
    d1 = evaluate_retrain_decision(
        perf={"evaluated_hours": 14, "live_mae_pp": 5.8, "beats_persistence": False},
        val_mae_pp=3.45,
        feature_psi={"occupancy_rate": 0.25, "lag_24h": 0.22},
        pred_psi=0.25,
        window_hours_used=24,
        model_age_hours=200.0,
        in_cooldown=False,
    )
    assert d1["priority_tier"] == "tier1_performance"
    assert d1["retrain_recommended"] is True
    assert len(d1["tier_triggers"]["tier1_performance"]) == 3
    assert d1["trigger_reasons"][0] == "performance_below_persistence"

    # 2. Single secondary feature mildly above 0.20 (below 0.35) does NOT fire Tier 2 alone
    d_mild = evaluate_retrain_decision(
        perf={"evaluated_hours": 14, "live_mae_pp": 3.5, "beats_persistence": True},
        val_mae_pp=3.45,
        feature_psi={"occupancy_rate": 0.04, "total_lots": 0.22, "lag_24h": 0.05},
        pred_psi=0.03,
        window_hours_used=24,
        model_age_hours=24.0,
        in_cooldown=False,
    )
    assert d_mild["priority_tier"] == "none"
    assert d_mild["retrain_recommended"] is False

    # 3. Single-hour window (<18h) must suppress Tier 2 input PSI even if extreme
    d_short = evaluate_retrain_decision(
        perf={"evaluated_hours": 6, "live_mae_pp": 6.1, "beats_persistence": True},
        val_mae_pp=3.45,
        feature_psi={"occupancy_change_1h": 1.97, "occupancy_rate": 0.05},
        pred_psi=0.03,
        window_hours_used=1,
        model_age_hours=6.5,
        in_cooldown=False,
    )
    assert d_short["priority_tier"] == "none"
    assert d_short["retrain_recommended"] is False

    # 4. Tier 2 fires on rolling 24h when 2+ features drift, but cooldown suppresses recommendation
    d_cool = evaluate_retrain_decision(
        perf={"evaluated_hours": 14, "live_mae_pp": 3.6, "beats_persistence": True},
        val_mae_pp=3.45,
        feature_psi={"lag_24h": 0.23, "rolling_std_24h": 0.24},
        pred_psi=0.08,
        window_hours_used=24,
        model_age_hours=30.0,
        in_cooldown=True,
    )
    assert d_cool["priority_tier"] == "tier2_distribution_drift"
    assert d_cool["retrain_recommended"] is False

    # 5. Tier 3 fires when model age >= 168h and not in cooldown
    d_age = evaluate_retrain_decision(
        perf={"evaluated_hours": 24, "live_mae_pp": 3.5, "beats_persistence": True},
        val_mae_pp=3.45,
        feature_psi={"occupancy_rate": 0.04},
        pred_psi=0.02,
        window_hours_used=24,
        model_age_hours=170.0,
        in_cooldown=False,
    )
    assert d_age["priority_tier"] == "tier3_scheduled_freshness"
    assert d_age["retrain_recommended"] is True


def test_detect_sensor_anomalies_flags_constant_full_and_empty():
    t_end = datetime(2026, 11, 28, 7, 0, tzinfo=SGT)
    slots: dict[str, dict[str, list[Any]]] = {}
    for h in range(0, 72):
        dt = t_end - timedelta(hours=h)
        skey = dt.isoformat(timespec="seconds")
        slots[skey] = {
            "CAM": [480, 0, ""],             # Stuck at 100% occupancy for 72h
            "EMPTY1": [200, 200, ""],        # Stuck at 0% occupancy for 72h
            "NORMAL1": [200, 50 + (h % 40), ""],
        }
        if h < 20:
            slots[skey]["SHORT_FULL"] = [100, 0, ""]  # Only 20h (<48h min)

    anomalies = detect_sensor_anomalies(slots, t_end)
    assert anomalies["CAM"]["flag"] == "constant_full"
    assert anomalies["CAM"]["observed_hours_checked"] == 72
    assert anomalies["EMPTY1"]["flag"] == "constant_empty"
    assert "NORMAL1" not in anomalies
    assert "SHORT_FULL" not in anomalies


def test_api_handlers_filter_and_exclude_constant_full_and_cache():
    clear_caches()
    t_end = datetime(2026, 11, 28, 7, 0, tzinfo=SGT)
    slots: dict[str, dict[str, list[Any]]] = {}
    for h in range(0, 60):
        dt = t_end - timedelta(hours=h)
        skey = dt.isoformat(timespec="seconds")
        slots[skey] = {
            "ORIG": [200, 20, ""],
            "STUCK": [480, 0, ""],
            "GOOD": [300, 180 + (h % 15), ""],
        }

    state_blob = "current_availability/state_v1.json"
    serving_blobs = {
        CURRENT_POINTER_BLOB: json.dumps({
            "source_time_utc": "2026-11-27T23:00:00+00:00",
            "version_blob": state_blob,
            "carparks": 3,
        }).encode(),
        state_blob: json.dumps({
            "carparks": {
                "ORIG": {"total_lots": 200, "lots_available": 20, "event_time_utc": "2026-11-27T23:00:00+00:00"},
                "STUCK": {"total_lots": 480, "lots_available": 0, "event_time_utc": "2026-11-27T23:00:00+00:00"},
                "GOOD": {"total_lots": 300, "lots_available": 180, "event_time_utc": "2026-11-27T23:00:00+00:00"},
            }
        }).encode(),
        CATALOG_BLOB: json.dumps({
            "carparks": {
                "ORIG": {"address": "ORIGIN BLK", "lat": 1.3000, "lon": 103.8500, "car_park_type": "SURFACE CAR PARK"},
                "STUCK": {"address": "STUCK BLK", "lat": 1.3005, "lon": 103.8505, "car_park_type": "MULTI-STOREY CAR PARK"},
                "GOOD": {"address": "GOOD BLK", "lat": 1.3010, "lon": 103.8510, "car_park_type": "MULTI-STOREY CAR PARK"},
            }
        }).encode(),
        HISTORY_BLOB: gzip.compress(json.dumps({
            "latest_slot_sgt": t_end.isoformat(timespec="seconds"),
            "slots": slots,
        }).encode()),
        FORECAST_LATEST_BLOB: json.dumps({
            "input_slot_sgt": t_end.isoformat(timespec="seconds"),
            "target_slot_sgt": (t_end + timedelta(hours=1)).isoformat(timespec="seconds"),
            "target_slot_utc": (t_end + timedelta(hours=1)).astimezone(timezone.utc).isoformat(timespec="seconds"),
            "issued_at_utc": "2026-11-27T23:01:00+00:00",
            "model_version": "v-test",
            "model_type": "LightGBM",
            "scored_count": 3,
            "cohort_scored_count": 2,
            "predictions": {},
        }).encode(),
    }
    gold_blobs = {GOLD_ANALYTICS_SUMMARY_BLOB: json.dumps({"overview": {"total_hours": 1175}}).encode()}
    serving = _FakeContainerClient("serving", serving_blobs)
    gold = _FakeContainerClient("gold", gold_blobs)

    # 1. List carparks exposes data_quality_flag and supports exclude_constant_full
    all_res = handle_list_carparks(serving, {"limit": "10"})
    flags = {item["carpark_number"]: item["data_quality_flag"] for item in all_res["items"]}
    assert flags == {"ORIG": "ok", "STUCK": "constant_full", "GOOD": "ok"}

    filtered = handle_list_carparks(serving, {"exclude_constant_full": "true", "limit": "10"})
    assert {item["carpark_number"] for item in filtered["items"]} == {"ORIG", "GOOD"}

    # Second identical call hits in-memory response cache with zero additional blob reads
    downloads_before = serving.downloads
    cached_again = handle_list_carparks(serving, {"exclude_constant_full": "true", "limit": "10"})
    assert cached_again["total"] == 2
    assert serving.downloads == downloads_before

    # 2. Detail attaches data_quality_detail for anomalous carparks
    st_code, detail = handle_carpark_detail(serving, "STUCK")
    assert st_code == 200
    assert detail["data_quality_flag"] == "constant_full"
    assert detail["data_quality_detail"]["observed_hours_checked"] == 60

    # 3. Alternatives excludes constant_full carparks by default, unless overridden
    alt_code, alt_res = handle_alternatives(serving, {"carpark_id": "ORIG", "radius_m": "1000"})
    assert alt_code == 200
    assert [a["carpark_number"] for a in alt_res["alternatives"]] == ["GOOD"]
    assert alt_res["excluded_constant_full_count"] == 1

    alt_code2, alt_res2 = handle_alternatives(
        serving, {"carpark_id": "ORIG", "radius_m": "1000", "include_constant_full": "true"}
    )
    assert alt_code2 == 200
    assert {a["carpark_number"] for a in alt_res2["alternatives"]} == {"GOOD", "STUCK"}

    # 4. Summary exposes data_quality counts
    summary = handle_summary(serving, gold)
    assert summary["data_quality"]["constant_full_carparks"] == 1
    assert summary["data_quality"]["sample_constant_full_ids"] == ["STUCK"]


def test_etag_matching_semantics():
    # Pure RFC 7232 weak ETag check matching function_app._etag_matches
    def _etag_matches(if_none_match: str | None, current_etag: str) -> bool:
        if not if_none_match:
            return False
        cur = current_etag.strip()
        cur_bare = cur[2:] if cur.startswith("W/") else cur
        for raw_tag in if_none_match.split(","):
            tag = raw_tag.strip()
            if tag == "*":
                return True
            tag_bare = tag[2:] if tag.startswith("W/") else tag
            if tag_bare == cur_bare:
                return True
        return False

    etag = 'W/"abcdef1234567890"'
    assert _etag_matches(etag, etag) is True
    assert _etag_matches('"abcdef1234567890"', etag) is True
    assert _etag_matches('W/"other", W/"abcdef1234567890"', etag) is True
    assert _etag_matches("*", etag) is True
    assert _etag_matches('W/"different"', etag) is False
    assert _etag_matches(None, etag) is False


def test_enrichment_module_parity_and_sg_holidays():
    fn_enrichment = FUNCTIONS_DIR / "enrichment.py"
    ml_enrichment = FUNCTIONS_DIR.parent / "ml" / "enrichment.py"
    assert fn_enrichment.read_bytes() == ml_enrichment.read_bytes(), "train/serving enrichment.py drifted!"

    from enrichment import FEATURES_V2, calendar_holiday_flags, encode_carpark_metadata

    assert len(FEATURES_V2) == 27
    # Deepavali 2026: Sat Nov 7 (eve), Sun Nov 8 (PH), Mon Nov 9 (PH observed), Tue Nov 10 (normal)
    assert calendar_holiday_flags(datetime(2026, 11, 7, 15, 0, tzinfo=SGT)) == (0, 1)
    assert calendar_holiday_flags(datetime(2026, 11, 8, 10, 0, tzinfo=SGT)) == (1, 1)
    assert calendar_holiday_flags(datetime(2026, 11, 9, 10, 0, tzinfo=SGT)) == (1, 0)
    assert calendar_holiday_flags(datetime(2026, 11, 10, 10, 0, tzinfo=SGT)) == (0, 0)

    enc = encode_carpark_metadata({
        "car_park_type": "MULTI-STOREY CAR PARK",
        "free_parking": "SUN & PH FR 7AM-10.30PM",
        "night_parking": "YES",
        "short_term_parking": "WHOLE DAY",
        "car_park_decks": 6,
        "lat": 1.35,
        "lon": 103.85,
    })
    assert enc["is_multistorey"] == 1.0
    assert enc["is_covered_or_basement"] == 1.0
    assert enc["has_free_parking"] == 1.0
    assert enc["has_night_parking"] == 1.0
    assert enc["car_park_decks"] == 6.0

    fallback = encode_carpark_metadata(None)
    assert fallback["lat"] == _approx(1.3521, abs=1e-4)
    assert fallback["is_multistorey"] == 0.0


class _StubV2Booster:
    def __init__(self, delta: float):
        self.delta = delta

    def predict(self, x: np.ndarray, pred_contrib: bool = False) -> np.ndarray:
        if pred_contrib:
            # Return shape (n_rows, n_features + 1); place dominant impact on `hour` (idx 11) and `is_raining` (idx 26)
            out = np.zeros((x.shape[0], x.shape[1] + 1), dtype=np.float64)
            out[:, 11] = 0.045   # +4.5 pp from time-of-day
            out[:, 26] = 0.022   # +2.2 pp from active rain
            out[:, 6] = -0.015   # -1.5 pp from same hour last week
            out[:, -1] = 0.50    # base value
            return out
        return np.clip(x[:, 0] + self.delta, 0.0, 1.0)


def test_score_feature_cache_v2_multi_horizon_quantiles_and_treeshap():
    from enrichment import BASE_TEMPORAL_FEATURES, FEATURES_V2

    base_row = {f: 0.5 for f in BASE_TEMPORAL_FEATURES}
    base_row["total_lots"] = 400
    base_row["lots_available"] = 200
    base_row["occupancy_rate"] = 0.50
    base_row["hour"] = 18

    bundle = {
        "model_version": "v2-test",
        "model_type": "LightGBM",
        "model_format": "lightgbm_txt",
        "estimator": _StubV2Booster(delta=0.05),
        "auxiliary_estimators": {
            # Deliberately supply slightly inverted quantile (+0.08 vs -0.04) to verify monotonicity guard
            "h1_p10": _StubV2Booster(delta=-0.04),
            "h1_p90": _StubV2Booster(delta=0.12),
            "h2_point": _StubV2Booster(delta=0.09),
            "h2_p10": _StubV2Booster(delta=0.01),
            "h2_p90": _StubV2Booster(delta=0.18),
            "h3_point": _StubV2Booster(delta=0.12),
            "h3_p10": _StubV2Booster(delta=0.15),  # Crossing on purpose: must clamp <= point
            "h3_p90": _StubV2Booster(delta=0.22),
        },
        "supported_horizons_hours": [1, 2, 3],
        "features": list(FEATURES_V2),
        "cohort": {"CSM"},
    }
    catalog = {
        "CSM": {
            "car_park_type": "MULTI-STOREY CAR PARK",
            "free_parking": "NO",
            "night_parking": "YES",
            "short_term_parking": "WHOLE DAY",
            "car_park_decks": 5,
            "lat": 1.32,
            "lon": 103.89,
        }
    }
    weather = {"timestamp_sgt": "2026-11-28T07:00:00+08:00", "rainfall_island_mean_mm": 3.2, "is_raining": 1}
    fc = {
        "input_slot_sgt": "2026-11-28T07:00:00+08:00",
        "input_slot_utc": "2026-11-27T23:00:00+00:00",
        "target_slot_sgt": "2026-11-28T08:00:00+08:00",
        "target_slot_utc": "2026-11-28T00:00:00+00:00",
        "carparks": {"CSM": base_row},
    }

    out = score_feature_cache(
        fc,
        bundle,
        catalog=catalog,
        weather=weather,
        now_utc=datetime(2026, 11, 27, 23, 10, tzinfo=timezone.utc),
    )
    assert out["schema_version"] == 2
    assert out["supported_horizons_hours"] == [1, 2, 3]
    assert out["has_confidence_bands"] is True
    pred = out["predictions"]["CSM"]
    assert pred["predicted_occupancy_rate"] == _approx(0.55, abs=1e-4)

    band1 = pred["confidence_band"]
    assert band1["occupancy_p10"] <= pred["predicted_occupancy_rate"] <= band1["occupancy_p90"]
    assert band1["available_lots_low"] <= pred["estimated_available_lots"] <= band1["available_lots_high"]

    # Check multi-horizon entries and crossing-quantile guard on 3h
    assert set(pred["horizons"].keys()) == {"1h", "2h", "3h"}
    assert pred["horizons"]["2h"]["target_slot_sgt"] == "2026-11-28T09:00:00+08:00"
    assert pred["horizons"]["3h"]["target_slot_sgt"] == "2026-11-28T10:00:00+08:00"
    h3 = pred["horizons"]["3h"]
    assert h3["confidence_band"]["occupancy_p10"] <= h3["predicted_occupancy_rate"] <= h3["confidence_band"]["occupancy_p90"]

    # Check TreeSHAP explanation
    expl = pred["explanation"]
    assert expl["top_factors"][0]["feature"] == "hour"
    assert expl["top_factors"][0]["impact_pp"] == _approx(4.5, abs=0.05)
    assert expl["top_factors"][1]["feature"] == "is_raining"
    assert "Time-of-day" in expl["summary"]


def test_alternatives_radius_scoped_constant_full_and_driver_filters():
    clear_caches()
    t_end = datetime(2026, 11, 28, 7, 0, tzinfo=SGT)
    slots: dict[str, dict[str, list[Any]]] = {}
    for h in range(0, 60):
        skey = (t_end - timedelta(hours=h)).isoformat(timespec="seconds")
        slots[skey] = {
            "ORIG": [200, 20, ""],
            "STUCK_NEAR": [400, 0, ""],
            "STUCK_FAR": [400, 0, ""],
            "SHELT_HIGH": [300, 150 + (h % 10), ""],
            "SURF_FREE": [150, 90 + (h % 10), ""],
        }

    state_blob = "current_availability/state_v2.json"
    serving = _FakeContainerClient("serving_v2", {
        CURRENT_POINTER_BLOB: json.dumps({
            "source_time_utc": "2026-11-27T23:00:00+00:00",
            "version_blob": state_blob,
            "carparks": 5,
        }).encode(),
        state_blob: json.dumps({
            "carparks": {
                "ORIG": {"total_lots": 200, "lots_available": 20, "event_time_utc": "2026-11-27T23:00:00+00:00"},
                "STUCK_NEAR": {"total_lots": 400, "lots_available": 0, "event_time_utc": "2026-11-27T23:00:00+00:00"},
                "STUCK_FAR": {"total_lots": 400, "lots_available": 0, "event_time_utc": "2026-11-27T23:00:00+00:00"},
                "SHELT_HIGH": {"total_lots": 300, "lots_available": 150, "event_time_utc": "2026-11-27T23:00:00+00:00"},
                "SURF_FREE": {"total_lots": 150, "lots_available": 90, "event_time_utc": "2026-11-27T23:00:00+00:00"},
            }
        }).encode(),
        CATALOG_BLOB: json.dumps({
            "carparks": {
                "ORIG": {"address": "ORIGIN", "lat": 1.3000, "lon": 103.8500, "car_park_type": "SURFACE CAR PARK", "free_parking": "NO", "night_parking": "NO", "gantry_height": 0.0},
                "STUCK_NEAR": {"address": "NEAR STUCK", "lat": 1.3010, "lon": 103.8505, "car_park_type": "MULTI-STOREY CAR PARK", "free_parking": "NO", "night_parking": "YES", "gantry_height": 2.15},
                "STUCK_FAR": {"address": "FAR STUCK", "lat": 1.4300, "lon": 103.7800, "car_park_type": "MULTI-STOREY CAR PARK", "free_parking": "NO", "night_parking": "YES", "gantry_height": 2.15},
                "SHELT_HIGH": {"address": "SHELTERED", "lat": 1.3015, "lon": 103.8510, "car_park_type": "MULTI-STOREY CAR PARK", "free_parking": "NO", "night_parking": "YES", "gantry_height": 2.25},
                "SURF_FREE": {"address": "SURFACE FREE", "lat": 1.3020, "lon": 103.8515, "car_park_type": "SURFACE CAR PARK", "free_parking": "SUN & PH FR 7AM-10.30PM", "night_parking": "YES", "gantry_height": 0.0},
            }
        }).encode(),
        HISTORY_BLOB: gzip.compress(json.dumps({
            "latest_slot_sgt": t_end.isoformat(timespec="seconds"),
            "slots": slots,
        }).encode()),
    })

    # Radius 1000m around ORIG must exclude ONLY STUCK_NEAR (count=1), NOT STUCK_FAR (~16 km away)
    code, alt = handle_alternatives(serving, {"carpark_id": "ORIG", "radius_m": "1000"})
    assert code == 200
    assert alt["excluded_constant_full_count"] == 1
    assert {a["carpark_number"] for a in alt["alternatives"]} == {"SHELT_HIGH", "SURF_FREE"}

    # Driver filters on /api/carparks
    free_res = handle_list_carparks(serving, {"free_parking_only": "true"})
    assert [i["carpark_number"] for i in free_res["items"]] == ["SURF_FREE"]

    shelt_res = handle_list_carparks(serving, {"sheltered_only": "true", "exclude_constant_full": "true"})
    assert [i["carpark_number"] for i in shelt_res["items"]] == ["SHELT_HIGH"]

    # min_gantry_height=2.20 keeps SHELT_HIGH (2.25) and open-air surface lots (0.0), excludes 2.15
    gh_res = handle_list_carparks(serving, {"min_gantry_height": "2.20"})
    assert {i["carpark_number"] for i in gh_res["items"]} == {"ORIG", "SHELT_HIGH", "SURF_FREE"}


def test_compact_day_records_deduplicates_latest_per_hour():
    ml_dir = FUNCTIONS_DIR.parent / "ml"
    if str(ml_dir) not in sys.path:
        sys.path.insert(0, str(ml_dir))
    from compact_live_silver import compact_day_records

    docs = [
        {
            "records": [
                {"carpark_number": "A1", "lot_type": "C", "event_time_utc": "2026-11-28T01:05:00+00:00", "total_lots": 100, "lots_available": 40},
                {"carpark_number": "A1", "lot_type": "Y", "event_time_utc": "2026-11-28T01:10:00+00:00", "total_lots": 50, "lots_available": 10},
                {"carpark_number": "BAD", "lot_type": "C", "event_time_utc": "2026-11-28T01:10:00+00:00", "total_lots": 100, "lots_available": 150},
            ]
        },
        {
            "records": [
                {"carpark_number": "A1", "lot_type": "C", "event_time_utc": "2026-11-28T01:55:00+00:00", "total_lots": 100, "lots_available": 25},
                {"carpark_number": "A1", "lot_type": "C", "event_time_utc": "2026-11-28T02:15:00+00:00", "total_lots": 100, "lots_available": 60},
            ]
        },
    ]
    df = compact_day_records(docs)
    assert len(df) == 2
    assert df.iloc[0]["lots_available"] == 25  # Latest within 01:xx UTC kept
    assert df.iloc[0]["occupancy_rate"] == _approx(0.75, abs=1e-5)
    assert df.iloc[1]["lots_available"] == 60


def test_carpark_history_joins_archived_predictions_and_computes_accuracy():
    clear_caches()
    t0 = datetime(2026, 12, 1, 8, 0, tzinfo=SGT)
    t1 = datetime(2026, 12, 1, 9, 0, tzinfo=SGT)
    t2 = datetime(2026, 12, 1, 10, 0, tzinfo=SGT)

    slots = {
        t0.isoformat(timespec="seconds"): {"CSM": [200, 100, ""]},  # occ 0.50
        t1.isoformat(timespec="seconds"): {"CSM": [200, 80, ""]},   # occ 0.60
        t2.isoformat(timespec="seconds"): {"CSM": [200, 60, ""]},   # occ 0.70
    }
    # Slot issued at 08:00 predicts 09:00 (pred_avail=84 -> err 4 lots, occ=0.58 -> err 2.0 pp)
    # Slot issued at 09:00 predicts 10:00 (pred_avail=54 -> err 6 lots, occ=0.73 -> err 3.0 pp)
    blobs = {
        HISTORY_BLOB: gzip.compress(json.dumps({
            "latest_slot_sgt": t2.isoformat(timespec="seconds"),
            "slots": slots,
        }).encode()),
        "forecasts/slots/slot=20261201T08.json": json.dumps({
            "predictions": {
                "CSM": {"predicted_occupancy_rate": 0.58, "estimated_available_lots": 84},
            }
        }).encode(),
        "forecasts/slots/slot=20261201T09.json": json.dumps({
            "predictions": {
                "CSM": {"predicted_occupancy_rate": 0.73, "estimated_available_lots": 54},
            }
        }).encode(),
    }
    serving = _FakeContainerClient("serving_hist_acc", blobs)

    code, res = handle_carpark_history(serving, "csm", hours=3)
    assert code == 200
    assert res["observed_hours"] == 3
    assert res["series"][0]["predicted_available_lots"] is None  # 07:00 slot not archived
    assert res["series"][1]["predicted_available_lots"] == 84
    assert res["series"][1]["predicted_occupancy_rate"] == _approx(0.58, abs=1e-4)
    assert res["series"][2]["predicted_available_lots"] == 54
    assert res["forecast_accuracy"]["paired_hours"] == 2
    assert res["forecast_accuracy"]["mae_lots"] == _approx(5.0, abs=1e-4)
    assert res["forecast_accuracy"]["mae_pp"] == _approx(2.5, abs=1e-4)

    # Repeat call hits in-memory forecast slot cache without re-downloading slot JSONs
    downloads_after_first = serving.downloads
    code2, res2 = handle_carpark_history(serving, "CSM", hours=3)
    assert code2 == 200
    assert res2["forecast_accuracy"]["paired_hours"] == 2
    assert serving.downloads == downloads_after_first


def test_carpark_history_uses_compact_48h_index_first():
    clear_caches()
    t0 = datetime(2026, 12, 1, 8, 0, tzinfo=SGT)
    t1 = datetime(2026, 12, 1, 9, 0, tzinfo=SGT)
    slots = {
        t0.isoformat(timespec="seconds"): {"B84": [400, 200, ""]},
        t1.isoformat(timespec="seconds"): {"B84": [400, 180, ""]},
    }
    compact_gz = gzip.compress(json.dumps({
        "schema_version": 1,
        "slots": {"20261201T08": {"B84": [0.56, 176]}},
    }).encode())
    serving = _FakeContainerClient("serving_compact", {
        HISTORY_BLOB: gzip.compress(json.dumps({
            "latest_slot_sgt": t1.isoformat(timespec="seconds"),
            "slots": slots,
        }).encode()),
        RECENT_FORECASTS_COMPACT_BLOB: compact_gz,
    })
    code, res = handle_carpark_history(serving, "B84", hours=2)
    assert code == 200
    assert res["series"][1]["predicted_available_lots"] == 176
    assert res["forecast_accuracy"]["paired_hours"] == 1
    assert res["forecast_accuracy"]["mae_lots"] == _approx(4.0, abs=1e-4)
    # Only HISTORY_BLOB + RECENT_FORECASTS_COMPACT_BLOB downloaded (2 total, no individual slot probes)
    assert serving.downloads == 2


def test_auxiliary_lot_types_parsing_and_api_exposure():
    clear_caches()
    # Import parse_auxiliary_lots cleanly even when azure SDK is absent locally by checking or stubbing
    try:
        from availability_worker import parse_auxiliary_lots
    except ImportError:
        parse_auxiliary_lots = None

    if parse_auxiliary_lots is not None:
        snap = {
            "carpark_data": [
                {
                    "carpark_number": "A1",
                    "update_datetime": "2026-12-01T15:00:00",
                    "carpark_info": [
                        {"lot_type": "C", "total_lots": "100", "lots_available": "40"},
                        {"lot_type": "Y", "total_lots": "30", "lots_available": "18"},
                        {"lot_type": "H", "total_lots": "10", "lots_available": "4"},
                    ],
                },
                {
                    "carpark_number": "BAD",
                    "update_datetime": "2026-12-01T15:00:00",
                    "carpark_info": [
                        {"lot_type": "Y", "total_lots": "10", "lots_available": "99"},
                    ],
                },
            ]
        }
        aux = parse_auxiliary_lots(snap, "2026-12-01T07:05:00+00:00")
        assert set(aux.keys()) == {"A1"}
        assert aux["A1"]["Y"]["lots_available"] == 18
        assert aux["A1"]["H"]["total_lots"] == 10

    state_blob = "current_availability/state_ml.json"
    serving = _FakeContainerClient("serving_multilot", {
        CURRENT_POINTER_BLOB: json.dumps({
            "source_time_utc": "2026-12-01T07:05:00+00:00",
            "version_blob": state_blob,
            "carparks": 2,
        }).encode(),
        state_blob: json.dumps({
            "carparks": {
                "A1": {"total_lots": 100, "lots_available": 40, "event_time_utc": "2026-12-01T07:00:00+00:00"},
                "C_ONLY": {"total_lots": 80, "lots_available": 50, "event_time_utc": "2026-12-01T07:00:00+00:00"},
            }
        }).encode(),
        CATALOG_BLOB: json.dumps({"carparks": {}}).encode(),
        LOT_TYPES_BLOB: json.dumps({
            "schema_version": 1,
            "source_time_utc": "2026-12-01T07:05:00+00:00",
            "carparks": {
                "A1": {
                    "Y": {"total_lots": 30, "lots_available": 18, "occupancy_rate": 0.4},
                    "H": {"total_lots": 10, "lots_available": 4, "occupancy_rate": 0.6},
                }
            },
        }).encode(),
    })

    all_res = handle_list_carparks(serving, {})
    assert len(all_res["items"]) == 2
    by_id = {i["carpark_number"]: i for i in all_res["items"]}
    assert by_id["A1"]["lots_by_type"]["Y"]["lots_available"] == 18
    assert "lots_by_type" not in by_id["C_ONLY"]

    bike_res = handle_list_carparks(serving, {"lot_type": "Y"})
    assert [i["carpark_number"] for i in bike_res["items"]] == ["A1"]

    det_code, det = handle_carpark_detail(serving, "A1")
    assert det_code == 200
    assert det["lots_by_type"]["H"]["lots_available"] == 4


def test_v3_nearest_station_rainfall_and_spatial_spillover_parity():
    from enrichment import (
        BASE_TEMPORAL_FEATURES,
        FEATURES_V3,
        build_carpark_neighbor_map,
        compute_spatial_spillover_for_slot,
        nearest_station_rainfall,
    )

    assert len(FEATURES_V3) == 31

    # Nearest NEA station matching: West station pouring (18 mm/h), East station dry (0 mm/h)
    weather = {
        "rainfall_island_mean_mm": 9.0,
        "is_raining": 1,
        "stations": {
            "S_WEST": {"lat": 1.333, "lon": 103.742, "mm": 18.0},
            "S_EAST": {"lat": 1.324, "lon": 103.930, "mm": 0.0},
        },
    }
    west_mm, west_rain = nearest_station_rainfall(1.334, 103.743, weather)
    east_mm, east_rain = nearest_station_rainfall(1.325, 103.931, weather)
    assert west_mm == _approx(18.0, abs=1e-4) and west_rain == 1.0
    assert east_mm == _approx(0.0, abs=1e-4) and east_rain == 0.0

    # Spatial spillover: A is 200m from B and 400m from C; FAR is 10km away (excluded)
    catalog = {
        "A": {"lat": 1.3250, "lon": 103.9300, "car_park_type": "MULTI-STOREY CAR PARK"},
        "B": {"lat": 1.3268, "lon": 103.9300, "car_park_type": "MULTI-STOREY CAR PARK"},
        "C": {"lat": 1.3286, "lon": 103.9300, "car_park_type": "SURFACE CAR PARK"},
        "FAR": {"lat": 1.4250, "lon": 103.7800, "car_park_type": "SURFACE CAR PARK"},
    }
    nbr_map = build_carpark_neighbor_map(catalog, k=3, max_distance_m=1500.0)
    assert [nid for nid, _ in nbr_map["A"]] == ["B", "C"]
    assert "FAR" not in nbr_map

    base_row = {f: 0.4 for f in BASE_TEMPORAL_FEATURES}
    base_row.update({"total_lots": 200, "lots_available": 100, "occupancy_rate": 0.50, "occupancy_change_1h": 0.01})
    slot_cps = {
        "A": dict(base_row),
        "B": {**base_row, "occupancy_rate": 0.90, "occupancy_change_1h": 0.10},
        "C": {**base_row, "occupancy_rate": 0.60, "occupancy_change_1h": -0.02},
        "FAR": {**base_row, "occupancy_rate": 0.20, "occupancy_change_1h": -0.05},
    }
    spill = compute_spatial_spillover_for_slot(slot_cps, nbr_map)
    # B is 2x closer than C, so weighted mean should be (2*0.90 + 1*0.60) / 3 = 0.80
    assert spill["A"][0] == _approx(0.80, abs=0.01)
    assert spill["A"][1] == _approx((2 * 0.10 + 1 * -0.02) / 3, abs=0.01)
    # Isolated FAR falls back cleanly to its own occupancy & change
    assert spill["FAR"] == (0.20, -0.05)

    # End-to-end scoring with a 31-feature v3 bundle
    bundle_v3 = {
        "model_version": "v3-test",
        "model_type": "LightGBM",
        "model_format": "lightgbm_txt",
        "estimator": _StubV2Booster(delta=0.03),
        "auxiliary_estimators": {},
        "supported_horizons_hours": [1],
        "features": list(FEATURES_V3),
        "cohort": {"A", "B", "C"},
    }
    fc = {
        "input_slot_sgt": "2026-12-01T15:00:00+08:00",
        "input_slot_utc": "2026-12-01T07:00:00+00:00",
        "target_slot_sgt": "2026-12-01T16:00:00+08:00",
        "target_slot_utc": "2026-12-01T08:00:00+00:00",
        "carparks": slot_cps,
    }
    out = score_feature_cache(fc, bundle_v3, catalog=catalog, weather=weather)
    assert out["scored_count"] == 4
    assert out["predictions"]["A"]["predicted_occupancy_rate"] == _approx(0.53, abs=1e-4)


def test_telegram_bot_webhook_commands_and_secret_validation():
    import os
    from telegram_bot import estimate_hdb_fee_2h, handle_telegram_webhook, parse_park_command

    clear_caches()
    assert parse_park_command("/start") == {"command": "help"}
    parsed = parse_park_command("/park SGH sheltered 2h cheap")
    assert parsed == {
        "command": "park",
        "query": "SGH",
        "sheltered": True,
        "cheapest": True,
        "horizon": 2,
    }

    state_blob = "current_availability/state_tg.json"
    serving = _FakeContainerClient("serving_tg", {
        CURRENT_POINTER_BLOB: json.dumps({
            "source_time_utc": "2026-12-01T07:00:00+00:00",
            "version_blob": state_blob,
            "carparks": 2,
        }).encode(),
        state_blob: json.dumps({
            "carparks": {
                "DUXM": {"total_lots": 500, "lots_available": 180, "event_time_utc": "2026-12-01T07:00:00+00:00"},
                "SURF": {"total_lots": 100, "lots_available": 40, "event_time_utc": "2026-12-01T07:00:00+00:00"},
            }
        }).encode(),
        CATALOG_BLOB: json.dumps({
            "carparks": {
                "DUXM": {
                    "address": "BLK 1 CANTONMENT ROAD",
                    "lat": 1.2768,
                    "lon": 103.8412,
                    "car_park_type": "MULTI-STOREY CAR PARK",
                    "free_parking": "SUN & PH FR 7AM-10.30PM",
                    "night_parking": "YES",
                },
                "SURF": {
                    "address": "OPEN SURFACE NEAR SGH",
                    "lat": 1.2795,
                    "lon": 103.8365,
                    "car_park_type": "SURFACE CAR PARK",
                    "free_parking": "NO",
                    "night_parking": "NO",
                },
            }
        }).encode(),
        FORECAST_LATEST_BLOB: json.dumps({
            "input_slot_sgt": "2026-12-01T15:00:00+08:00",
            "target_slot_sgt": "2026-12-01T16:00:00+08:00",
            "target_slot_utc": "2026-12-01T08:00:00+00:00",
            "predictions": {
                "DUXM": {
                    "predicted_occupancy_rate": 0.62,
                    "estimated_available_lots": 190,
                    "confidence_band": {"occupancy_p10": 0.55, "occupancy_p90": 0.70, "available_lots_low": 150, "available_lots_high": 225, "interval_width_pp": 15.0},
                    "horizons": {
                        "2h": {
                            "horizon_hours": 2,
                            "predicted_occupancy_rate": 0.60,
                            "estimated_available_lots": 200,
                            "confidence_band": {"occupancy_p10": 0.52, "occupancy_p90": 0.68, "available_lots_low": 160, "available_lots_high": 240, "interval_width_pp": 16.0},
                        }
                    },
                }
            },
        }).encode(),
    })

    # Sunday fee check -> FREE (Sun/PH) for DUXM
    sun_dt = datetime(2026, 12, 6, 3, 0, tzinfo=timezone.utc)  # 11:00 SGT Sun
    fee_sun, label_sun = estimate_hdb_fee_2h(
        {"lat": 1.2768, "lon": 103.8412, "free_parking": "SUN & PH FR 7AM-10.30PM"}, sun_dt
    )
    assert fee_sun == 0.0 and "FREE" in label_sun

    # Webhook query `/park SGH sheltered 2h` filters out SURF and returns DUXM with Safe Bet & Maps link
    code, res = handle_telegram_webhook(
        serving,
        {"message": {"chat": {"id": 12345}, "text": "/park SGH sheltered 2h"}},
        send_reply=False,
        now_utc=datetime(2026, 12, 1, 7, 0, tzinfo=timezone.utc),
    )
    assert code == 200 and res["ok"] is True
    assert "DUXM" in res["reply_text"]
    assert "SURF" not in res["reply_text"]
    assert "Safe Bet" in res["reply_text"]
    assert "maps.google.com" in res["reply_text"]

    # Webhook secret validation
    prev = os.environ.get("TELEGRAM_WEBHOOK_SECRET")
    try:
        os.environ["TELEGRAM_WEBHOOK_SECRET"] = "test-secret-xyz"
        c401, _ = handle_telegram_webhook(
            serving, {"message": {"chat": {"id": 1}, "text": "/start"}}, headers={"X-Telegram-Bot-Api-Secret-Token": "wrong"}
        )
        assert c401 == 401
        c200, r200 = handle_telegram_webhook(
            serving,
            {"message": {"chat": {"id": 1}, "text": "/start"}},
            headers={"X-Telegram-Bot-Api-Secret-Token": "test-secret-xyz"},
            send_reply=False,
        )
        assert c200 == 200 and "ParkAhead" in r200["reply_text"]
    finally:
        if prev is None:
            os.environ.pop("TELEGRAM_WEBHOOK_SECRET", None)
        else:
            os.environ["TELEGRAM_WEBHOOK_SECRET"] = prev


def test_lta_speedbands_aggregation_and_urban_analytics():
    from traffic_client import aggregate_lta_speedbands, clear_traffic_cache
    from urban_analytics import handle_urban_analytics

    clear_caches()
    clear_traffic_cache()

    links = [
        {"LinkID": "1", "RoadName": "CENTRAL EXP", "RoadCategory": "1", "SpeedBand": 2, "MinimumSpeed": "10", "MaximumSpeed": "19", "StartLat": "1.300", "StartLon": "103.850", "EndLat": "1.301", "EndLon": "103.851"},
        {"LinkID": "2", "RoadName": "CENTRAL EXP", "RoadCategory": "1", "SpeedBand": 2, "MinimumSpeed": "10", "MaximumSpeed": "19", "StartLat": "1.301", "StartLon": "103.851", "EndLat": "1.302", "EndLon": "103.852"},
        {"LinkID": "3", "RoadName": "EAST FREEWAY", "RoadCategory": "1", "SpeedBand": 8, "MinimumSpeed": "70", "MaximumSpeed": "999", "StartLat": "1.350", "StartLon": "103.940", "EndLat": "1.351", "EndLon": "103.941"},
        {"LinkID": "4", "RoadName": "EAST FREEWAY", "RoadCategory": "1", "SpeedBand": 7, "MinimumSpeed": "60", "MaximumSpeed": "69", "StartLat": "1.351", "StartLon": "103.941", "EndLat": "1.352", "EndLon": "103.942"},
    ]
    incidents = [
        {"Type": "Vehicle breakdown", "Latitude": 1.301, "Longitude": 103.851, "Message": "Breakdown on CENTRAL EXP"}
    ]
    traffic = aggregate_lta_speedbands(links, incidents, taxi_count=3200, taxi_grid={"130,10385": 18})
    assert traffic["lta_enabled"] is True
    assert traffic["sampled_links"] == 4
    assert traffic["expressway_avg_kmh"] is not None and 30.0 <= traffic["expressway_avg_kmh"] <= 80.0
    assert traffic["congested_links_pct"] == _approx(50.0, abs=0.1)
    assert traffic["incidents_count"] == 1
    assert traffic["top_congested_roads"][0]["road_name"] == "CENTRAL EXP"
    assert len(traffic["congested_segments"]) == 2

    # Build 60 hours of history for EV siting, under-utilized surface audit, bottleneck, and stuck sensor
    t_end = datetime(2026, 12, 1, 16, 0, tzinfo=SGT)
    slots: dict[str, dict[str, list[Any]]] = {}
    for h in range(0, 60):
        slot_dt = t_end - timedelta(hours=h)
        skey = slot_dt.isoformat(timespec="seconds")
        hr = slot_dt.hour
        is_night = hr >= 22 or hr <= 6
        slots[skey] = {
            "HOT_CP": [200, 10 if (h % 2 == 0) else 16, ""],                  # >=92% full constantly -> bottleneck + cruising hotspot
            "RELIEF_CP": [300, 180 + (h % 5), ""],                            # 40% occ within 300m of HOT_CP -> surge relief pair
            "EV_NIGHT": [400, 60 if is_night else 200, ""],                   # 85% overnight occ -> EV slow candidate
            "EV_FAST": [250, 20 if (hr % 2 == 0) else 150, ""],               # huge daytime turnover std -> EV fast candidate
            "IDLE_SURF": [120, 90 + (h % 6), ""],                             # <=25% peak occ surface -> under-utilized
            "STUCK_CP": [150, 0, ""],                                         # 60h constant full -> IoT maintenance queue
        }

    state_blob = "current_availability/state_ua.json"
    serving = _FakeContainerClient("serving_ua", {
        CURRENT_POINTER_BLOB: json.dumps({
            "source_time_utc": "2026-12-01T08:00:00+00:00",
            "version_blob": state_blob,
            "carparks": 6,
        }).encode(),
        state_blob: json.dumps({
            "carparks": {
                "HOT_CP": {"total_lots": 200, "lots_available": 12, "event_time_utc": "2026-12-01T08:00:00+00:00"},
                "RELIEF_CP": {"total_lots": 300, "lots_available": 180, "event_time_utc": "2026-12-01T08:00:00+00:00"},
                "EV_NIGHT": {"total_lots": 400, "lots_available": 190, "event_time_utc": "2026-12-01T08:00:00+00:00"},
                "EV_FAST": {"total_lots": 250, "lots_available": 110, "event_time_utc": "2026-12-01T08:00:00+00:00"},
                "IDLE_SURF": {"total_lots": 120, "lots_available": 96, "event_time_utc": "2026-12-01T08:00:00+00:00"},
                "STUCK_CP": {"total_lots": 150, "lots_available": 0, "event_time_utc": "2026-12-01T08:00:00+00:00"},
            }
        }).encode(),
        CATALOG_BLOB: json.dumps({
            "carparks": {
                "HOT_CP": {"address": "CENTRAL HOT", "lat": 1.3005, "lon": 103.8505, "car_park_type": "MULTI-STOREY CAR PARK", "night_parking": "YES", "gantry_height": 2.15},
                "RELIEF_CP": {"address": "CENTRAL RELIEF", "lat": 1.3025, "lon": 103.8510, "car_park_type": "MULTI-STOREY CAR PARK", "night_parking": "YES", "gantry_height": 2.20},
                "EV_NIGHT": {"address": "RESIDENTIAL MSCP", "lat": 1.3505, "lon": 103.9405, "car_park_type": "MULTI-STOREY CAR PARK", "night_parking": "YES", "gantry_height": 2.15},
                "EV_FAST": {"address": "TOWN HUB", "lat": 1.3510, "lon": 103.9410, "car_park_type": "BASEMENT CAR PARK", "night_parking": "YES", "gantry_height": 2.20},
                "IDLE_SURF": {"address": "QUIET SURFACE LOT", "lat": 1.3520, "lon": 103.9420, "car_park_type": "SURFACE CAR PARK", "night_parking": "NO", "gantry_height": 0.0},
                "STUCK_CP": {"address": "BROKEN SENSOR", "lat": 1.3030, "lon": 103.8520, "car_park_type": "SURFACE CAR PARK", "night_parking": "NO", "gantry_height": 0.0},
            }
        }).encode(),
        HISTORY_BLOB: gzip.compress(json.dumps({
            "latest_slot_sgt": t_end.isoformat(timespec="seconds"),
            "slots": slots,
        }).encode()),
        FORECAST_LATEST_BLOB: json.dumps({
            "issued_at_utc": "2026-12-01T08:00:00+00:00",
            "predictions": {
                "HOT_CP": {"predicted_occupancy_rate": 0.94, "estimated_available_lots": 12, "predicted_delta_lots": -8},
                "RELIEF_CP": {"predicted_occupancy_rate": 0.40, "estimated_available_lots": 180, "predicted_delta_lots": 0},
            },
        }).encode(),
        LOT_TYPES_BLOB: json.dumps({
            "carparks": {
                "HOT_CP": {"Y": {"total_lots": 40, "lots_available": 25}, "H": {"total_lots": 8, "lots_available": 5}}
            }
        }).encode(),
    })

    ua = handle_urban_analytics(serving, traffic_doc=traffic)
    assert ua["traffic_summary"]["lta_enabled"] is True
    assert ua["traffic_summary"]["taxi_count_island"] == 3200
    assert ua["traffic_parking_correlation"]["cruising_hotspots"][0]["carpark_number"] == "HOT_CP"
    assert any(c["carpark_number"] == "EV_NIGHT" for c in ua["ev_charger_siting"]["overnight_slow_candidates"])
    assert any(c["carpark_number"] == "EV_FAST" for c in ua["ev_charger_siting"]["daytime_fast_candidates"])
    assert ua["land_capacity_audit"]["underutilized_candidates"][0]["carpark_number"] == "IDLE_SURF"
    assert ua["land_capacity_audit"]["chronic_bottlenecks"][0]["carpark_number"] == "HOT_CP"
    assert ua["surge_pricing_candidates"][0]["congested_id"] == "HOT_CP"
    assert ua["surge_pricing_candidates"][0]["relief_id"] == "RELIEF_CP"
    assert ua["iot_maintenance_queue"][0]["carpark_number"] == "STUCK_CP"
    assert ua["commercial_fleet_summary"]["motorcycle_available_lots"] == 25
    assert ua["commercial_fleet_summary"]["heavy_available_lots"] == 5


def test_archive_hourly_traffic_snapshot_writes_once_per_hour_gzipped():
    from traffic_client import archive_hourly_traffic_snapshot

    bronze = _FakeContainerClient("bronze_traffic", {})
    doc = {
        "fetched_at_utc": "2026-12-01T12:15:00+00:00",  # 20:15 SGT -> date_sgt=2026-12-01/hour=20
        "sampled_links": 12000,
        "incidents_count": 7,
        "taxi_count_island": 3400,
    }
    first = archive_hourly_traffic_snapshot(bronze, doc)
    assert first["status"] == "archived"
    assert first["blob_name"] == "traffic_live/date_sgt=2026-12-01/hour=20.json.gz"
    raw = bronze._blobs[first["blob_name"]]
    restored = json.loads(gzip.decompress(raw))
    assert restored["sampled_links"] == 12000
    assert restored["taxi_count_island"] == 3400

    # Second call in the same SGT hour is skipped (immutable once-per-hour)
    second = archive_hourly_traffic_snapshot(bronze, {**doc, "fetched_at_utc": "2026-12-01T12:45:00+00:00"})
    assert second["status"] == "hour_already_archived"

    # Empty telemetry is safely skipped
    assert archive_hourly_traffic_snapshot(bronze, {"sampled_links": 0, "taxi_count_island": 0})["status"] == "skipped_empty"


def test_aux_lots_forecast_exposure_and_aux_history():
    from feature_cache import AUX_HISTORY_BLOB
    from inference_engine import AUX_FORECAST_LATEST_BLOB

    clear_caches()
    t0 = datetime(2026, 12, 1, 19, 0, tzinfo=SGT)
    t1 = datetime(2026, 12, 1, 20, 0, tzinfo=SGT)
    state_blob = "current_availability/state_aux_fc.json"
    serving = _FakeContainerClient("serving_aux_fc", {
        CURRENT_POINTER_BLOB: json.dumps({
            "source_time_utc": "2026-12-01T12:05:00+00:00",
            "version_blob": state_blob,
            "carparks": 1,
        }).encode(),
        state_blob: json.dumps({
            "carparks": {
                "BM10": {"total_lots": 200, "lots_available": 100, "event_time_utc": "2026-12-01T12:05:00+00:00"},
            }
        }).encode(),
        CATALOG_BLOB: json.dumps({
            "carparks": {"BM10": {"address": "BLK 10 BUKIT MERAH", "lat": 1.28, "lon": 103.82}}
        }).encode(),
        LOT_TYPES_BLOB: json.dumps({
            "carparks": {
                "BM10": {
                    "Y": {"total_lots": 50, "lots_available": 30, "occupancy_rate": 0.4},
                    "H": {"total_lots": 20, "lots_available": 12, "occupancy_rate": 0.4},
                }
            }
        }).encode(),
        AUX_FORECAST_LATEST_BLOB: json.dumps({
            "issued_at_utc": "2026-12-01T12:06:00+00:00",
            "input_slot_sgt": t1.isoformat(timespec="seconds"),
            "predictions_by_type": {
                "Y": {
                    "BM10": {
                        "eligibility": "eligible",
                        "in_trained_cohort": True,
                        "predicted_occupancy_rate": 0.46,
                        "estimated_available_lots": 27,
                        "predicted_delta_lots": -3,
                        "confidence_band": {"occupancy_p10": 0.40, "occupancy_p90": 0.52, "available_lots_low": 24, "available_lots_high": 30, "interval_width_pp": 12.0},
                        "explanation": {"base_occupancy_pct": 45.0, "summary": "Evening return", "top_factors": []},
                    }
                },
                "H": {
                    "BM10": {
                        "eligibility": "eligible",
                        "in_trained_cohort": True,
                        "predicted_occupancy_rate": 0.55,
                        "estimated_available_lots": 9,
                        "predicted_delta_lots": -3,
                    }
                },
            },
        }).encode(),
        AUX_HISTORY_BLOB: gzip.compress(json.dumps({
            "latest_slot_sgt": t1.isoformat(timespec="seconds"),
            "slots_by_type": {
                "Y": {
                    t0.isoformat(timespec="seconds"): {"BM10": [50, 35, "2026-12-01T11:05:00+00:00"]},
                    t1.isoformat(timespec="seconds"): {"BM10": [50, 30, "2026-12-01T12:05:00+00:00"]},
                },
                "H": {
                    t1.isoformat(timespec="seconds"): {"BM10": [20, 12, "2026-12-01T12:05:00+00:00"]},
                },
            },
        }).encode()),
    })

    listed = handle_list_carparks(serving, {"lot_type": "Y"})
    assert listed["total"] == 1
    bm = listed["items"][0]
    assert bm["lots_by_type"]["Y"]["forecast"]["estimated_available_lots"] == 27
    assert "explanation" not in bm["lots_by_type"]["Y"]["forecast"]
    assert bm["lots_by_type"]["H"]["forecast"]["estimated_available_lots"] == 9

    code_det, det = handle_carpark_detail(serving, "BM10")
    assert code_det == 200
    assert det["lots_by_type"]["Y"]["forecast"]["explanation"]["summary"] == "Evening return"

    code_hist, hist = handle_carpark_history(serving, "BM10", hours=2, lot_type="Y")
    assert code_hist == 200
    assert hist["lot_type"] == "Y"
    assert hist["observed_hours"] == 2
    assert hist["series"][0]["lots_available"] == 35
    assert hist["series"][1]["lots_available"] == 30


def test_score_aux_feature_cache_scores_y_and_h_independently():
    from inference_engine import score_aux_feature_cache

    class _ConstEstimator:
        def __init__(self, val: float):
            self._val = val

        def predict(self, x):
            return [self._val for _ in range(len(x))]

    aux_fc = {
        "input_slot_sgt": "2026-12-01T20:00:00+08:00",
        "input_slot_utc": "2026-12-01T12:00:00+00:00",
        "target_slot_sgt": "2026-12-01T21:00:00+08:00",
        "target_slot_utc": "2026-12-01T13:00:00+00:00",
        "carparks_by_type": {
            "Y": {
                "BM10": {"occupancy_rate": 0.4, "total_lots": 50, "lots_available": 30, "rolling_std_24h": 0.08},
                "STATIC_Y": {"occupancy_rate": 0.81, "total_lots": 40, "lots_available": 8, "rolling_std_24h": 0.0},
            },
            "H": {
                "BM10": {"occupancy_rate": 0.5, "total_lots": 20, "lots_available": 10, "rolling_std_24h": 0.12},
            },
        },
    }
    bundles = {
        "Y": {
            "model_version": "aux-y-test",
            "model_type": "LightGBM",
            "model_format": "dummy",
            "features": ["occupancy_rate", "total_lots"],
            "cohort": {"BM10"},
            "estimator": _ConstEstimator(0.60),
            "auxiliary_estimators": {
                "h1_p10": _ConstEstimator(0.50),
                "h1_p90": _ConstEstimator(0.70),
                "h2_point": _ConstEstimator(0.65),
                "h3_point": _ConstEstimator(0.70),
            },
        },
        "H": {
            "model_version": "aux-h-test",
            "model_type": "LightGBM",
            "model_format": "dummy",
            "features": ["occupancy_rate", "total_lots"],
            "cohort": {"BM10"},
            "estimator": _ConstEstimator(0.25),
            "auxiliary_estimators": {},
        },
    }
    out = score_aux_feature_cache(aux_fc, bundles)
    assert out["meta_by_type"]["Y"]["scored_count"] == 1
    assert out["meta_by_type"]["Y"]["static_season_count"] == 1
    assert out["meta_by_type"]["Y"]["supported_horizons_hours"] == [1, 2, 3]
    assert out["predictions_by_type"]["Y"]["BM10"]["estimated_available_lots"] == 20
    assert out["predictions_by_type"]["Y"]["BM10"]["horizons"]["3h"]["estimated_available_lots"] == 15
    assert out["predictions_by_type"]["Y"]["STATIC_Y"]["eligibility"] == "static_season_counter"
    assert out["predictions_by_type"]["Y"]["STATIC_Y"]["estimated_available_lots"] is None
    assert out["predictions_by_type"]["H"]["BM10"]["estimated_available_lots"] == 15
