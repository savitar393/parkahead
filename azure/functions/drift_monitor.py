"""Automated drift & performance monitor for closed-loop HDB model retraining.

Evaluates retraining signals using a 3-tier priority model:
- Tier 1 (Critical - Performance): live MAE/RMSE degradation vs. validation baseline or persistence
  (requires >= min_eval_hours realized forecast hours)
- Tier 2 (High - Distribution Drift): rolling 24-hour diurnal-balanced Input PSI and Prediction PSI
  (prevents single-hour diurnal false positives such as night-time occupancy_change_1h shifts)
- Tier 3 (Routine - Freshness): scheduled model age threshold (default 168h / 7 days)

Applies a cooldown guard based on last retraining attempt so rejected candidates never
trigger continuous retraining loops.
"""

from __future__ import annotations

import json
import math
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

import numpy as np

from feature_cache import SGT, slot_floor_sgt

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

DRIFT_REPORT_BLOB = "ops/drift_report.json"
RETRAIN_STATE_BLOB = "ops/retrain_state.json"
CORE_INPUT_DRIFT_FEATURES = {"occupancy_rate"}

DEFAULT_THRESHOLDS = {
    "min_eval_hours": 12,
    "mae_degradation_ratio": 1.15,   # Tier 1: live MAE > 1.15 * val MAE
    "mae_absolute_max_pp": 5.5,      # Tier 1: absolute MAE > 5.5 percentage points
    "psi_warning": 0.10,
    "psi_critical": 0.20,
    "psi_extreme": 0.35,             # Tier 2: single-feature extreme rolling-24h shift
    "psi_window_hours": 24,          # Full diurnal cycle for unbiased input PSI
    "min_psi_window_hours": 18,      # Min hours required before Tier 2 input PSI can trigger
    "min_critical_input_features": 2,  # Tier 2: >=2 critical features (or core/extreme shift)
    "min_feature_complete_ratio": 0.80,
    "max_model_age_hours": 168,      # Tier 3: periodic 7-day cadence fallback
    "cooldown_hours": 48,            # Min hours between retrain attempts
}


def compute_psi(reference_probs: list[float], bin_edges: list[float], current_values: list[float]) -> float | None:
    """Compute Population Stability Index against saved training bin edges."""
    if len(current_values) < 30 or len(bin_edges) < 3 or len(reference_probs) != len(bin_edges) - 1:
        return None
    arr = np.asarray(current_values, dtype=np.float64)
    arr = arr[np.isfinite(arr)]
    if len(arr) < 30:
        return None

    edges = np.asarray(bin_edges, dtype=np.float64)
    edges[0] = -np.inf
    edges[-1] = np.inf
    counts, _ = np.histogram(arr, bins=edges)
    cur_probs = counts / max(1, counts.sum())

    eps = 1e-4
    psi = 0.0
    for ref_p, cur_p in zip(reference_probs, cur_probs):
        r = max(float(ref_p), eps)
        c = max(float(cur_p), eps)
        psi += (c - r) * math.log(c / r)
    return round(float(psi), 6)


def _sample_std(values: list[float]) -> float | None:
    n = len(values)
    if n < 2:
        return None
    mean = sum(values) / n
    variance = sum((v - mean) ** 2 for v in values) / (n - 1)
    return math.sqrt(max(0.0, variance))


def _slot_occ(obs_map: dict[str, list[Any]], cp: str) -> float | None:
    entry = obs_map.get(cp)
    if not entry:
        return None
    total, avail = int(entry[0]), int(entry[1])
    if total <= 0 or not (0 <= avail <= total):
        return None
    return 1.0 - (avail / total)


def collect_rolling_feature_samples(
    hourly_slots: dict[str, dict[str, list[Any]]],
    feature_names: list[str],
    *,
    window_hours: int = 24,
    max_slot_sgt: datetime | None = None,
) -> tuple[dict[str, list[float]], int]:
    """Collect diurnal-balanced feature samples over the most recent `window_hours` SGT slots.

    Strictly uses exact hourly offsets (no gap bridging), matching feature_cache.py.
    """
    samples: dict[str, list[float]] = {name: [] for name in feature_names}
    if not hourly_slots or not feature_names:
        return samples, 0

    parsed_slots: list[tuple[datetime, str]] = []
    max_floor = slot_floor_sgt(max_slot_sgt) if max_slot_sgt is not None else None
    for key in hourly_slots:
        try:
            dt = slot_floor_sgt(datetime.fromisoformat(key))
        except ValueError:
            continue
        if max_floor is not None and dt > max_floor:
            continue
        parsed_slots.append((dt, key))

    if not parsed_slots:
        return samples, 0

    parsed_slots.sort(key=lambda item: item[0])
    selected = parsed_slots[-window_hours:]
    wanted = set(feature_names)
    need_lag1 = bool(wanted & {"lag_1h", "occupancy_change_1h"})
    need_lag2 = "lag_2h" in wanted
    need_lag3 = "lag_3h" in wanted
    need_lag24 = "lag_24h" in wanted
    need_lag168 = "lag_168h" in wanted
    need_rm3 = "rolling_mean_3h" in wanted
    need_rm6 = "rolling_mean_6h" in wanted
    need_rstd24 = "rolling_std_24h" in wanted

    for slot_dt, skey in selected:
        cur_obs = hourly_slots.get(skey, {})
        if not cur_obs:
            continue

        offsets_needed: set[int] = set()
        if need_lag1:
            offsets_needed.add(1)
        if need_lag2:
            offsets_needed.add(2)
        if need_lag3:
            offsets_needed.add(3)
        if need_lag24:
            offsets_needed.add(24)
        if need_lag168:
            offsets_needed.add(168)
        if need_rm3:
            offsets_needed.update(range(1, 4))
        if need_rm6:
            offsets_needed.update(range(1, 7))
        if need_rstd24:
            offsets_needed.update(range(1, 25))

        offset_maps = {
            off: hourly_slots.get((slot_dt - timedelta(hours=off)).isoformat(timespec="seconds"), {})
            for off in offsets_needed
        }

        hour_val = float(slot_dt.hour)
        dow_val = float(slot_dt.weekday())
        weekend_val = 1.0 if slot_dt.weekday() >= 5 else 0.0

        for cp, entry in cur_obs.items():
            total, avail = int(entry[0]), int(entry[1])
            if total <= 0 or not (0 <= avail <= total):
                continue
            occ = 1.0 - (avail / total)

            if "occupancy_rate" in wanted:
                samples["occupancy_rate"].append(occ)
            if "total_lots" in wanted:
                samples["total_lots"].append(float(total))
            if "hour" in wanted:
                samples["hour"].append(hour_val)
            if "day_of_week" in wanted:
                samples["day_of_week"].append(dow_val)
            if "is_weekend" in wanted:
                samples["is_weekend"].append(weekend_val)

            if need_lag1:
                l1 = _slot_occ(offset_maps[1], cp)
                if l1 is not None:
                    if "lag_1h" in wanted:
                        samples["lag_1h"].append(l1)
                    if "occupancy_change_1h" in wanted:
                        samples["occupancy_change_1h"].append(occ - l1)
            if need_lag2:
                l2 = _slot_occ(offset_maps[2], cp)
                if l2 is not None:
                    samples["lag_2h"].append(l2)
            if need_lag3:
                l3 = _slot_occ(offset_maps[3], cp)
                if l3 is not None:
                    samples["lag_3h"].append(l3)
            if need_lag24:
                l24 = _slot_occ(offset_maps[24], cp)
                if l24 is not None:
                    samples["lag_24h"].append(l24)
            if need_lag168:
                l168 = _slot_occ(offset_maps[168], cp)
                if l168 is not None:
                    samples["lag_168h"].append(l168)
            if need_rm3:
                vals3 = [_slot_occ(offset_maps[h], cp) for h in range(1, 4)]
                if all(v is not None for v in vals3):
                    samples["rolling_mean_3h"].append(sum(vals3) / 3.0)  # type: ignore[arg-type]
            if need_rm6:
                vals6 = [_slot_occ(offset_maps[h], cp) for h in range(1, 7)]
                if all(v is not None for v in vals6):
                    samples["rolling_mean_6h"].append(sum(vals6) / 6.0)  # type: ignore[arg-type]
            if need_rstd24:
                vals24 = [_slot_occ(offset_maps[h], cp) for h in range(1, 25)]
                if all(v is not None for v in vals24):
                    std_val = _sample_std(vals24)  # type: ignore[arg-type]
                    if std_val is not None:
                        samples["rolling_std_24h"].append(std_val)

    return samples, len(selected)


def evaluate_retrain_decision(
    *,
    perf: dict[str, Any],
    val_mae_pp: float | None,
    feature_psi: dict[str, float | None],
    pred_psi: float | None,
    window_hours_used: int,
    model_age_hours: float | None,
    in_cooldown: bool,
    thresholds: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Evaluate 3-tier prioritized retraining decision from live performance, PSI, and model age."""
    cfg = {**DEFAULT_THRESHOLDS, **(thresholds or {})}

    tier1: list[str] = []
    tier2: list[str] = []
    tier3: list[str] = []

    # Tier 1 (Priority 1 - Critical): Confirmed live performance degradation
    eval_hours = int(perf.get("evaluated_hours") or 0)
    live_mae = perf.get("live_mae_pp")
    if eval_hours >= cfg["min_eval_hours"] and live_mae is not None:
        if perf.get("beats_persistence") is False:
            tier1.append("performance_below_persistence")
        if val_mae_pp is not None and live_mae > val_mae_pp * cfg["mae_degradation_ratio"]:
            tier1.append(
                f"mae_degraded_vs_validation({live_mae:.2f}pp>{val_mae_pp * cfg['mae_degradation_ratio']:.2f}pp)"
            )
        if live_mae > cfg["mae_absolute_max_pp"]:
            tier1.append(f"mae_above_absolute_cap({live_mae:.2f}pp)")

    # Tier 2 (Priority 2 - High): Diurnal-balanced distribution drift (PSI)
    if pred_psi is not None and pred_psi >= cfg["psi_critical"] and eval_hours >= cfg["min_eval_hours"]:
        tier2.append(f"prediction_drift_psi({pred_psi:.3f})")

    critical_features = sorted(
        fname for fname, psi in feature_psi.items() if psi is not None and psi >= cfg["psi_critical"]
    )
    extreme_features = sorted(
        fname for fname, psi in feature_psi.items() if psi is not None and psi >= cfg["psi_extreme"]
    )
    core_critical = [f for f in critical_features if f in CORE_INPUT_DRIFT_FEATURES]

    if window_hours_used >= cfg["min_psi_window_hours"] and critical_features:
        if (
            len(critical_features) >= cfg["min_critical_input_features"]
            or bool(core_critical)
            or bool(extreme_features)
        ):
            tier2.append(f"input_feature_drift_psi_24h({','.join(critical_features)})")

    # Tier 3 (Priority 3 - Routine): Periodic model freshness cadence
    if model_age_hours is not None and model_age_hours >= cfg["max_model_age_hours"]:
        tier3.append(f"scheduled_model_age({model_age_hours:.1f}h>={cfg['max_model_age_hours']}h)")

    reasons = [*tier1, *tier2, *tier3]
    if tier1:
        priority_tier = "tier1_performance"
    elif tier2:
        priority_tier = "tier2_distribution_drift"
    elif tier3:
        priority_tier = "tier3_scheduled_freshness"
    else:
        priority_tier = "none"

    retrain_recommended = bool(reasons) and not in_cooldown
    if retrain_recommended:
        summary = f"Retraining recommended via {priority_tier}: {'; '.join(reasons)}"
    elif reasons and in_cooldown:
        summary = f"Trigger detected ({priority_tier}) but suppressed by {cfg['cooldown_hours']}h cooldown."
    elif critical_features and window_hours_used < cfg["min_psi_window_hours"]:
        summary = (
            f"Input PSI elevated on {','.join(critical_features)} but window ({window_hours_used}h) "
            f"is below {cfg['min_psi_window_hours']}h diurnal minimum; holding."
        )
    elif eval_hours < cfg["min_eval_hours"]:
        summary = (
            f"Model healthy; accumulating live evaluation window ({eval_hours}/{cfg['min_eval_hours']}h) "
            f"with rolling {window_hours_used}h PSI."
        )
    else:
        summary = f"Model healthy across live accuracy ({eval_hours}h) and rolling {window_hours_used}h PSI checks."

    return {
        "priority_tier": priority_tier,
        "tier_triggers": {
            "tier1_performance": tier1,
            "tier2_distribution_drift": tier2,
            "tier3_scheduled_freshness": tier3,
        },
        "trigger_reasons": reasons,
        "retrain_recommended": retrain_recommended,
        "decision_summary": summary,
    }


def evaluate_live_performance(
    serving: ContainerClient,
    hourly_slots: dict[str, dict[str, list[Any]]],
    *,
    lookback_hours: int = 72,
    cohort_only: bool = True,
) -> dict[str, Any]:
    """Match archived hourly forecast snapshots against realized `t+1h` actual occupancy."""
    abs_errors: list[float] = []
    sq_errors: list[float] = []
    pers_abs_errors: list[float] = []
    recent_predictions: list[float] = []
    evaluated_slots: list[str] = []

    blobs = sorted(
        (b.name for b in serving.list_blobs(name_starts_with="forecasts/slots/slot=")),
        reverse=True,
    )[:lookback_hours]

    for blob_name in blobs:
        try:
            doc = json.loads(serving.get_blob_client(blob_name).download_blob().readall())
        except Exception:
            continue
        target_sgt = doc.get("target_slot_sgt")
        if not target_sgt:
            continue
        actual_map = hourly_slots.get(target_sgt)
        if not actual_map:
            continue

        matched_this_slot = 0
        for cp, pred_row in doc.get("predictions", {}).items():
            pred_occ = pred_row.get("predicted_occupancy_rate")
            cur_occ = pred_row.get("current_occupancy_rate")
            if pred_occ is None or cur_occ is None:
                continue
            if cohort_only and not pred_row.get("in_trained_cohort", True):
                continue
            actual_entry = actual_map.get(cp)
            if not actual_entry:
                continue
            total, avail = int(actual_entry[0]), int(actual_entry[1])
            if total <= 0 or not (0 <= avail <= total):
                continue
            actual_occ = 1.0 - (avail / total)
            err = abs(actual_occ - float(pred_occ))
            abs_errors.append(err)
            sq_errors.append((actual_occ - float(pred_occ)) ** 2)
            pers_abs_errors.append(abs(actual_occ - float(cur_occ)))
            recent_predictions.append(float(pred_occ))
            matched_this_slot += 1

        if matched_this_slot > 0:
            evaluated_slots.append(target_sgt)

    if not abs_errors:
        return {
            "status": "insufficient_realized_forecasts",
            "evaluated_hours": 0,
            "scored_pairs": 0,
            "live_mae_pp": None,
            "live_rmse_pp": None,
            "live_persistence_mae_pp": None,
            "beats_persistence": None,
            "recent_predictions": recent_predictions,
        }

    live_mae_pp = round(100.0 * sum(abs_errors) / len(abs_errors), 4)
    live_rmse_pp = round(100.0 * math.sqrt(sum(sq_errors) / len(sq_errors)), 4)
    pers_mae_pp = round(100.0 * sum(pers_abs_errors) / len(pers_abs_errors), 4)
    return {
        "status": "evaluated",
        "evaluated_hours": len(evaluated_slots),
        "scored_pairs": len(abs_errors),
        "first_target_sgt": min(evaluated_slots),
        "last_target_sgt": max(evaluated_slots),
        "live_mae_pp": live_mae_pp,
        "live_rmse_pp": live_rmse_pp,
        "live_persistence_mae_pp": pers_mae_pp,
        "beats_persistence": live_mae_pp < pers_mae_pp,
        "mae_gain_vs_persistence_pct": round(100.0 * (pers_mae_pp - live_mae_pp) / pers_mae_pp, 2)
        if pers_mae_pp > 0
        else None,
        "recent_predictions": recent_predictions,
    }


def compute_drift_report(
    *,
    serving: ContainerClient,
    active_bundle: dict[str, Any],
    feature_cache_doc: dict[str, Any],
    hourly_slots: dict[str, dict[str, list[Any]]],
    thresholds: dict[str, Any] | None = None,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Compute full rolling-24h drift + performance diagnostics and 3-tier retraining recommendation."""
    from azure.core.exceptions import ResourceNotFoundError
    from azure.storage.blob import ContentSettings

    plain_json = ContentSettings(content_type="application/json")
    cfg = {**DEFAULT_THRESHOLDS, **(thresholds or {})}
    now = now_utc or datetime.now(timezone.utc)
    manifest = active_bundle["manifest"]
    schema = active_bundle.get("feature_schema") or {}
    ref_dists = schema.get("reference_distributions", {})

    # 1. Performance degradation check
    perf = evaluate_live_performance(serving, hourly_slots)
    recent_preds = perf.pop("recent_predictions", [])

    # Reference validation MAE from active model manifest
    val_mae_pp = None
    val_section = manifest.get("validation") or {}
    if isinstance(val_section, dict):
        winner_key = manifest.get("winner_metric_key") or "gradient_boosting"
        models_val = val_section.get("models") or {}
        if winner_key in models_val:
            val_mae_pp = models_val[winner_key].get("occupancy_mae_pp")
        elif "occupancy_mae_pp" in val_section:
            val_mae_pp = val_section.get("occupancy_mae_pp")

    # 2. Input feature PSI drift check (rolling 24h diurnal-balanced window + single-hour diagnostic)
    monitored_names = [fname for fname in ref_dists if fname != "__prediction__"]
    max_slot_dt = None
    if feature_cache_doc.get("input_slot_sgt"):
        try:
            max_slot_dt = datetime.fromisoformat(feature_cache_doc["input_slot_sgt"])
        except ValueError:
            max_slot_dt = None

    rolling_samples, window_hours_used = collect_rolling_feature_samples(
        hourly_slots,
        monitored_names,
        window_hours=int(cfg["psi_window_hours"]),
        max_slot_sgt=max_slot_dt,
    )
    carparks = feature_cache_doc.get("carparks", {})
    use_rolling = window_hours_used >= 2
    window_mode = f"rolling_{cfg['psi_window_hours']}h" if use_rolling else "single_hour_fallback"

    feature_psi: dict[str, float | None] = {}
    single_hour_psi: dict[str, float | None] = {}
    sample_counts: dict[str, int] = {}
    drifted_features: list[str] = []
    warned_features: list[str] = []

    for fname in monitored_names:
        ref_spec = ref_dists[fname]
        probs = ref_spec.get("probs", [])
        edges = ref_spec.get("bin_edges", [])

        single_vals = [float(row[fname]) for row in carparks.values() if row.get(fname) is not None]
        single_hour_psi[fname] = compute_psi(probs, edges, single_vals)

        active_vals = rolling_samples[fname] if use_rolling else single_vals
        sample_counts[fname] = len(active_vals)
        psi = compute_psi(probs, edges, active_vals)
        feature_psi[fname] = psi
        if psi is not None:
            if psi >= cfg["psi_critical"]:
                drifted_features.append(fname)
            elif psi >= cfg["psi_warning"]:
                warned_features.append(fname)

    # 3. Prediction PSI drift check
    pred_psi = None
    if "__prediction__" in ref_dists and recent_preds:
        pred_spec = ref_dists["__prediction__"]
        pred_psi = compute_psi(pred_spec.get("probs", []), pred_spec.get("bin_edges", []), recent_preds)

    # 4. Model age & cooldown guard
    registered_at_str = manifest.get("registered_at_utc") or manifest.get("promoted_at_utc")
    model_age_hours = None
    if registered_at_str:
        try:
            model_age_hours = round((now - datetime.fromisoformat(registered_at_str)).total_seconds() / 3600.0, 2)
        except ValueError:
            model_age_hours = None

    last_attempt_utc = None
    in_cooldown = False
    try:
        retrain_state = json.loads(serving.get_blob_client(RETRAIN_STATE_BLOB).download_blob().readall())
        last_attempt_utc = retrain_state.get("last_attempt_utc")
        if last_attempt_utc:
            elapsed_h = (now - datetime.fromisoformat(last_attempt_utc)).total_seconds() / 3600.0
            in_cooldown = elapsed_h < cfg["cooldown_hours"]
    except ResourceNotFoundError:
        retrain_state = {}

    # 5. 3-tier prioritized trigger decision
    decision = evaluate_retrain_decision(
        perf=perf,
        val_mae_pp=val_mae_pp,
        feature_psi=feature_psi,
        pred_psi=pred_psi,
        window_hours_used=window_hours_used if use_rolling else 1,
        model_age_hours=model_age_hours,
        in_cooldown=in_cooldown,
        thresholds=cfg,
    )

    total_cp = int(feature_cache_doc.get("carparks_total") or 0)
    complete_cp = int(feature_cache_doc.get("carparks_feature_complete") or 0)
    complete_ratio = round(complete_cp / total_cp, 4) if total_cp > 0 else 0.0

    report = {
        "schema_version": 2,
        "evaluated_at_utc": now.isoformat(timespec="seconds"),
        "active_model_version": active_bundle["model_version"],
        "active_model_type": active_bundle["model_type"],
        "validation_baseline_mae_pp": val_mae_pp,
        "model_age_hours": model_age_hours,
        "feature_completeness_ratio": complete_ratio,
        "performance": perf,
        "input_drift": {
            "window_mode": window_mode,
            "window_hours_used": window_hours_used if use_rolling else 1,
            "psi_by_feature": feature_psi,
            "single_hour_psi_by_feature": single_hour_psi,
            "sample_count_by_feature": sample_counts,
            "critical_features": drifted_features,
            "warning_features": warned_features,
        },
        "prediction_drift": {
            "psi": pred_psi,
            "status": (
                "critical" if pred_psi is not None and pred_psi >= cfg["psi_critical"]
                else "warning" if pred_psi is not None and pred_psi >= cfg["psi_warning"]
                else "ok" if pred_psi is not None
                else "insufficient_data"
            ),
        },
        "cooldown": {
            "in_cooldown": in_cooldown,
            "last_attempt_utc": last_attempt_utc,
            "cooldown_hours": cfg["cooldown_hours"],
        },
        "thresholds": cfg,
        "priority_tier": decision["priority_tier"],
        "tier_triggers": decision["tier_triggers"],
        "trigger_reasons": decision["trigger_reasons"],
        "decision_summary": decision["decision_summary"],
        "retrain_recommended": decision["retrain_recommended"],
    }
    serving.get_blob_client(DRIFT_REPORT_BLOB).upload_blob(
        json.dumps(report, separators=(",", ":"), sort_keys=True).encode("utf-8"),
        overwrite=True,
        content_settings=plain_json,
    )
    return report
