"""Urban Planner, Traffic Congestion Coupling, EV Siting & Facility Ops analytics engine.

Powers `GET /api/urban-analytics` and `GET /api/traffic` using 100% real data from:
- LTA DataMall v4 TrafficSpeedBands + TrafficIncidents (`serving/traffic/latest.json`)
- data.gov.sg Live Taxi Availability GPS density
- Rolling 168h HDB carpark availability window (`serving/feature_cache/hourly_window_169h.json.gz`)
- HDB Carpark Catalog (`serving/metadata/carparks_catalog.json`), Multi-vehicle Y/H lots, and ML forecasts
"""

from __future__ import annotations

import math
from datetime import datetime
from typing import TYPE_CHECKING, Any

from api_handlers import (
    _cached_json,
    _cached_response,
    _load_catalog,
    _load_current_state,
    _load_latest_forecast,
    _load_live_weather,
    _load_lot_types,
    _load_sensor_anomalies,
)
from feature_cache import HISTORY_BLOB
from geo import haversine_meters
from traffic_client import load_or_refresh_traffic

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient


def _pearson_r(xs: list[float], ys: list[float]) -> float | None:
    n = len(xs)
    if n < 10:
        return None
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx <= 1e-9 or dy <= 1e-9:
        return None
    return round(num / (dx * dy), 4)


def _lookup_nearby_grid(
    lat: float,
    lon: float,
    speed_grid: dict[str, list[Any]],
    step: float = 0.01,
) -> tuple[float | None, float | None]:
    """Return weighted `(avg_speed_kmh, congested_ratio)` within ~1.1 km of `(lat, lon)`."""
    gx = int(round(lat / step))
    gy = int(round(lon / step))
    speed_sum = 0.0
    cong_sum = 0.0
    weight_sum = 0.0
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            cell = speed_grid.get(f"{gx + dx},{gy + dy}")
            if not cell or len(cell) < 3:
                continue
            w = float(cell[2]) * (2.0 if (dx == 0 and dy == 0) else 0.5)
            speed_sum += float(cell[0]) * w
            cong_sum += float(cell[1]) * w
            weight_sum += w
    if weight_sum <= 0.0:
        return None, None
    return round(speed_sum / weight_sum, 1), round(cong_sum / weight_sum, 3)


def _lookup_nearby_taxis(lat: float, lon: float, taxi_grid: dict[str, int], step: float = 0.01) -> int:
    gx = int(round(lat / step))
    gy = int(round(lon / step))
    total = 0
    for dx in (-1, 0, 1):
        for dy in (-1, 0, 1):
            total += int(taxi_grid.get(f"{gx + dx},{gy + dy}", 0))
    return total


def handle_traffic_live(serving: ContainerClient) -> dict[str, Any]:
    """Lightweight live LTA congestion + incidents + taxi payload for the Explore map overlay."""
    doc = load_or_refresh_traffic(serving, refresh=True)
    if not doc:
        return {
            "lta_enabled": False,
            "fetched_at_utc": None,
            "sampled_links": 0,
            "congested_links_pct": None,
            "overall_avg_kmh": None,
            "expressway_avg_kmh": None,
            "arterial_avg_kmh": None,
            "incidents_count": 0,
            "incidents": [],
            "congested_segments": [],
            "taxi_count_island": 0,
        }
    return {
        "lta_enabled": doc.get("lta_enabled", False),
        "fetched_at_utc": doc.get("fetched_at_utc"),
        "sampled_links": doc.get("sampled_links", 0),
        "congested_links_count": doc.get("congested_links_count", 0),
        "congested_links_pct": doc.get("congested_links_pct"),
        "overall_avg_kmh": doc.get("overall_avg_kmh"),
        "expressway_avg_kmh": doc.get("expressway_avg_kmh"),
        "arterial_avg_kmh": doc.get("arterial_avg_kmh"),
        "speedband_counts": doc.get("speedband_counts"),
        "incidents_count": doc.get("incidents_count", 0),
        "incidents": doc.get("incidents", []),
        "top_congested_roads": doc.get("top_congested_roads", []),
        "congested_segments": doc.get("congested_segments", []),
        "taxi_count_island": doc.get("taxi_count_island", 0),
        "taxi_timestamp_sgt": doc.get("taxi_timestamp_sgt"),
    }


def handle_urban_analytics(
    serving: ContainerClient,
    *,
    traffic_doc: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute B2G/B2B Urban Planning, Traffic Coupling, EV Siting, Dynamic Pricing & IoT Ops intelligence."""
    pointer, current_map = _load_current_state(serving)
    forecast_doc = _load_latest_forecast(serving)
    traffic = traffic_doc if traffic_doc is not None else load_or_refresh_traffic(serving, refresh=True)

    version_sig = (
        pointer.get("source_time_utc") if pointer else None,
        forecast_doc.get("issued_at_utc") if forecast_doc else None,
        traffic.get("fetched_at_utc") if traffic else None,
    )
    cache_key = f"urban_analytics:{serving.container_name}:{version_sig}"

    def _build() -> dict[str, Any]:
        catalog = _load_catalog(serving)
        anomalies = _load_sensor_anomalies(serving)
        lot_types_map = _load_lot_types(serving)
        weather = _load_live_weather(serving, refresh=False)
        history_doc = _cached_json(serving, HISTORY_BLOB, ttl_seconds=120.0)
        preds = forecast_doc.get("predictions", {}) if forecast_doc else {}

        speed_grid: dict[str, list[Any]] = (traffic or {}).get("spatial_speed_grid") or {}
        taxi_grid: dict[str, int] = (traffic or {}).get("taxi_grid") or {}

        # --- 1. Per-carpark 7-day diurnal stats (overnight, daytime turnover, peak, >=90% saturation) ---
        cp_stats: dict[str, dict[str, Any]] = {}
        slots = (history_doc or {}).get("slots") or {}
        history_hours_analyzed = len(slots)
        for slot_iso, obs_map in slots.items():
            try:
                hour_sgt = datetime.fromisoformat(slot_iso).hour
            except ValueError:
                continue
            is_overnight = hour_sgt >= 22 or hour_sgt <= 6
            is_daytime = 8 <= hour_sgt <= 19
            for cp_id, pair in obs_map.items():
                if not pair or len(pair) < 2:
                    continue
                tot, avail = int(pair[0]), int(pair[1])
                if tot <= 0 or not (0 <= avail <= tot):
                    continue
                occ = 1.0 - (avail / tot)
                st = cp_stats.get(cp_id)
                if st is None:
                    st = {
                        "count": 0,
                        "occ_sum": 0.0,
                        "peak_occ": 0.0,
                        "hours_ge_90": 0,
                        "total_lots": tot,
                        "night_vals": [],
                        "day_vals": [],
                    }
                    cp_stats[cp_id] = st
                st["count"] += 1
                st["occ_sum"] += occ
                if occ > st["peak_occ"]:
                    st["peak_occ"] = occ
                if occ >= 0.90:
                    st["hours_ge_90"] += 1
                st["total_lots"] = tot
                if is_overnight:
                    st["night_vals"].append(occ)
                if is_daytime:
                    st["day_vals"].append(occ)

        # --- 2. Traffic <-> Parking Spatial Coupling + Cruising Hotspots ---
        speed_xs: list[float] = []
        occ_ys: list[float] = []
        congested_zone_occs: list[float] = []
        freeflow_zone_occs: list[float] = []
        cruising_hotspots: list[dict[str, Any]] = []
        near_full_dynamic = 0
        total_idle_lots_now = 0

        # Also prep spatial index for dynamic surge-pricing spillover pairs
        cell_deg = 0.008  # ~880 m cell
        cp_grid: dict[tuple[int, int], list[dict[str, Any]]] = {}
        forecast_high_cps: list[dict[str, Any]] = []

        for cp_id, obs in current_map.items():
            anom = anomalies.get(cp_id)
            if anom and anom.get("flag") in ("constant_full", "constant_empty"):
                continue
            meta = catalog.get(cp_id)
            pred = preds.get(cp_id)
            tot = int(obs["total_lots"])
            avail = int(obs["lots_available"])
            if tot <= 0:
                continue
            occ = 1.0 - (avail / tot)
            total_idle_lots_now += avail
            if occ >= 0.85:
                near_full_dynamic += 1

            lat = meta.get("lat") if meta else None
            lon = meta.get("lon") if meta else None
            if lat is not None and lon is not None:
                flat, flon = float(lat), float(lon)
                # Spatial grid for surge-pricing relief pairing
                pred_occ = pred.get("predicted_occupancy_rate") if pred else None
                pred_avail = pred.get("estimated_available_lots") if pred else None
                if pred_occ is not None and pred_avail is not None:
                    node = {
                        "carpark_number": cp_id,
                        "address": (meta.get("address") if meta else None) or cp_id,
                        "lat": flat,
                        "lon": flon,
                        "total_lots": tot,
                        "pred_occ": float(pred_occ),
                        "pred_avail": int(pred_avail),
                    }
                    gx, gy = int(flat / cell_deg), int(flon / cell_deg)
                    cp_grid.setdefault((gx, gy), []).append(node)
                    if float(pred_occ) >= 0.85 and tot >= 40:
                        forecast_high_cps.append(node)

                if speed_grid:
                    near_spd, near_cong = _lookup_nearby_grid(flat, flon, speed_grid)
                    if near_spd is not None:
                        speed_xs.append(near_spd)
                        occ_ys.append(occ * 100.0)
                        if near_spd < 25.0:
                            congested_zone_occs.append(occ * 100.0)
                        elif near_spd >= 40.0:
                            freeflow_zone_occs.append(occ * 100.0)

                        # Cruising-for-parking risk: simultaneously slow roads + high parking saturation
                        pred_delta_lots = (pred.get("predicted_delta_lots") or 0) if pred else 0
                        filling_bonus = 10.0 if pred_delta_lots <= -5 else 0.0
                        if occ >= 0.78 and (near_spd <= 30.0 or (near_cong or 0.0) >= 0.35):
                            cruising_score = min(
                                100.0,
                                (occ * 55.0)
                                + (max(0.0, (40.0 - near_spd) / 40.0) * 35.0)
                                + filling_bonus,
                            )
                            cruising_hotspots.append({
                                "carpark_number": cp_id,
                                "address": (meta.get("address") if meta else None) or cp_id,
                                "occupancy_pct": round(occ * 100.0, 1),
                                "lots_available": avail,
                                "total_lots": tot,
                                "nearby_speed_kmh": near_spd,
                                "nearby_congested_pct": round((near_cong or 0.0) * 100.0, 1),
                                "nearby_taxis": _lookup_nearby_taxis(flat, flon, taxi_grid),
                                "cruising_risk_score": round(cruising_score, 1),
                            })

        cruising_hotspots.sort(key=lambda r: (-r["cruising_risk_score"], -r["occupancy_pct"]))

        # Enrich Top Congested LTA Roads with average nearby HDB parking occupancy within 1.2 km
        top_roads_enriched: list[dict[str, Any]] = []
        for road in (traffic or {}).get("top_congested_roads") or []:
            rlat, rlon = float(road["lat"]), float(road["lon"])
            near_occs: list[float] = []
            for cp_id, obs in current_map.items():
                meta = catalog.get(cp_id)
                if not meta or meta.get("lat") is None or meta.get("lon") is None:
                    continue
                if abs(float(meta["lat"]) - rlat) > 0.012 or abs(float(meta["lon"]) - rlon) > 0.012:
                    continue
                if haversine_meters(rlat, rlon, float(meta["lat"]), float(meta["lon"])) <= 1200.0:
                    tot = int(obs["total_lots"])
                    if tot > 0:
                        near_occs.append((1.0 - int(obs["lots_available"]) / tot) * 100.0)
            top_roads_enriched.append({
                **road,
                "nearby_hdb_count": len(near_occs),
                "nearby_hdb_avg_occ_pct": round(sum(near_occs) / len(near_occs), 1) if near_occs else None,
            })

        # --- 3. EV Charger Siting (Green Plan 2030: Overnight Slow vs Daytime Fast) ---
        ev_overnight: list[dict[str, Any]] = []
        ev_fast: list[dict[str, Any]] = []
        underutilized: list[dict[str, Any]] = []
        chronic_bottlenecks: list[dict[str, Any]] = []
        underutilized_count = 0
        chronic_count = 0

        for cp_id, st in cp_stats.items():
            if cp_id in anomalies:
                continue
            if st["count"] < 24:
                continue
            meta = catalog.get(cp_id)
            if not meta:
                continue
            tot = int(st["total_lots"])
            if tot < 30:
                continue
            avg_occ = (st["occ_sum"] / st["count"]) * 100.0
            peak_occ = st["peak_occ"] * 100.0
            pct_ge_90 = (st["hours_ge_90"] / st["count"]) * 100.0
            cp_type = str(meta.get("car_park_type") or "")
            is_sheltered = any(tok in cp_type.upper() for tok in ("MULTI-STOREY", "COVERED", "BASEMENT"))
            is_surface = "SURFACE" in cp_type.upper()
            has_night = str(meta.get("night_parking") or "").strip().upper() == "YES"
            addr = meta.get("address") or cp_id

            # Land Capacity Audit
            if peak_occ <= 45.0 and tot >= 40:
                underutilized_count += 1
                idle_at_peak = max(0, int(round(tot * (1.0 - st["peak_occ"]))))
                underutilized.append({
                    "carpark_number": cp_id,
                    "address": addr,
                    "car_park_type": cp_type,
                    "is_surface": is_surface,
                    "total_lots": tot,
                    "avg_occ_pct": round(avg_occ, 1),
                    "peak_occ_pct": round(peak_occ, 1),
                    "idle_lots_at_peak": idle_at_peak,
                })
            if pct_ge_90 >= 30.0:
                chronic_count += 1
                chronic_bottlenecks.append({
                    "carpark_number": cp_id,
                    "address": addr,
                    "car_park_type": cp_type,
                    "total_lots": tot,
                    "avg_occ_pct": round(avg_occ, 1),
                    "peak_occ_pct": round(peak_occ, 1),
                    "pct_hours_above_90": round(pct_ge_90, 1),
                })

            # EV Overnight Slow Charger Readiness (high stable overnight occupancy + night_parking=YES + large capacity)
            night_vals = st["night_vals"]
            if has_night and len(night_vals) >= 12 and tot >= 120:
                n_mean = sum(night_vals) / len(night_vals)
                n_std = math.sqrt(sum((v - n_mean) ** 2 for v in night_vals) / len(night_vals))
                if n_mean >= 0.70:
                    # High occupancy + low volatility + sheltered bonus + scale
                    score = (
                        n_mean * 55.0
                        + max(0.0, 1.0 - n_std * 4.0) * 15.0
                        + min(1.0, tot / 500.0) * 20.0
                        + (10.0 if is_sheltered else 0.0)
                    )
                    ev_overnight.append({
                        "carpark_number": cp_id,
                        "address": addr,
                        "car_park_type": cp_type,
                        "total_lots": tot,
                        "overnight_occ_pct": round(n_mean * 100.0, 1),
                        "overnight_std_pp": round(n_std * 100.0, 1),
                        "readiness_score": round(score, 1),
                    })

            # EV Daytime Fast Charger Readiness (high daytime turnover std dev + active daytime occupancy)
            day_vals = st["day_vals"]
            if len(day_vals) >= 16 and tot >= 80:
                d_mean = sum(day_vals) / len(day_vals)
                d_std = math.sqrt(sum((v - d_mean) ** 2 for v in day_vals) / len(day_vals))
                if d_std >= 0.08 and d_mean >= 0.35:
                    score = (
                        min(1.0, d_std / 0.28) * 55.0
                        + min(1.0, d_mean / 0.85) * 25.0
                        + min(1.0, tot / 400.0) * 20.0
                    )
                    ev_fast.append({
                        "carpark_number": cp_id,
                        "address": addr,
                        "car_park_type": cp_type,
                        "total_lots": tot,
                        "daytime_occ_pct": round(d_mean * 100.0, 1),
                        "daytime_turnover_std_pp": round(d_std * 100.0, 1),
                        "readiness_score": round(score, 1),
                    })

        underutilized.sort(key=lambda r: (not r["is_surface"], r["peak_occ_pct"], -r["idle_lots_at_peak"]))
        chronic_bottlenecks.sort(key=lambda r: (-r["pct_hours_above_90"], -r["avg_occ_pct"]))
        ev_overnight.sort(key=lambda r: (-r["readiness_score"], -r["total_lots"]))
        ev_fast.sort(key=lambda r: (-r["readiness_score"], -r["daytime_turnover_std_pp"]))

        # --- 4. Dynamic Surge-Pricing & Spillover Relief Pairs (+1h ML forecast) ---
        surge_pairs: list[dict[str, Any]] = []
        for high in forecast_high_cps:
            gx, gy = int(high["lat"] / cell_deg), int(high["lon"] / cell_deg)
            best_relief: tuple[float, float, dict[str, Any]] | None = None
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    for cand in cp_grid.get((gx + dx, gy + dy), ()):
                        if cand["carpark_number"] == high["carpark_number"]:
                            continue
                        if cand["pred_occ"] > 0.65 or cand["pred_avail"] < 30:
                            continue
                        gap_pp = (high["pred_occ"] - cand["pred_occ"]) * 100.0
                        if gap_pp < 22.0:
                            continue
                        dist = haversine_meters(high["lat"], high["lon"], cand["lat"], cand["lon"])
                        if dist > 600.0:
                            continue
                        rank_key = (-gap_pp, dist)
                        if best_relief is None or rank_key < (best_relief[0], best_relief[1]):
                            best_relief = (rank_key[0], rank_key[1], cand)
            if best_relief is not None:
                _, dist_m, relief = best_relief
                surge_pairs.append({
                    "congested_id": high["carpark_number"],
                    "congested_address": high["address"],
                    "congested_pred_occ_pct": round(high["pred_occ"] * 100.0, 1),
                    "congested_pred_avail": high["pred_avail"],
                    "relief_id": relief["carpark_number"],
                    "relief_address": relief["address"],
                    "relief_pred_occ_pct": round(relief["pred_occ"] * 100.0, 1),
                    "relief_pred_avail": relief["pred_avail"],
                    "distance_m": int(round(dist_m)),
                    "occ_gap_pp": round((high["pred_occ"] - relief["pred_occ"]) * 100.0, 1),
                })
        surge_pairs.sort(key=lambda r: (-r["occ_gap_pp"], r["distance_m"]))

        # --- 5. IoT Sensor Maintenance Queue (Live Stuck Sensors >=48h) ---
        maintenance_queue: list[dict[str, Any]] = []
        for cp_id, anom in sorted(anomalies.items()):
            meta = catalog.get(cp_id) or {}
            obs = current_map.get(cp_id) or {}
            maintenance_queue.append({
                "carpark_number": cp_id,
                "address": meta.get("address") or cp_id,
                "car_park_type": meta.get("car_park_type") or "HDB Car Park",
                "flag": anom.get("flag"),
                "observed_hours_checked": anom.get("observed_hours_checked", 0),
                "total_lots": obs.get("total_lots"),
                "lots_available": obs.get("lots_available"),
                "lat": meta.get("lat"),
                "lon": meta.get("lon"),
            })
        maintenance_queue.sort(key=lambda r: (-int(r["observed_hours_checked"] or 0), r["carpark_number"]))

        # --- 6. Commercial Fleet Capacity Summary (Heavy H, Bike Y, High-Clearance Gantry) ---
        bike_cps, bike_tot, bike_avail = 0, 0, 0
        heavy_cps, heavy_tot, heavy_avail = 0, 0, 0
        high_clearance_cps = 0
        for cp_id, lots in lot_types_map.items():
            if "Y" in lots:
                bike_cps += 1
                bike_tot += int(lots["Y"].get("total_lots") or 0)
                bike_avail += int(lots["Y"].get("lots_available") or 0)
            if "H" in lots:
                heavy_cps += 1
                heavy_tot += int(lots["H"].get("total_lots") or 0)
                heavy_avail += int(lots["H"].get("lots_available") or 0)
        for cp_id in current_map:
            meta = catalog.get(cp_id)
            if not meta or meta.get("gantry_height") is None:
                continue
            try:
                gh = float(meta["gantry_height"])
                if gh == 0.0 or gh >= 2.15:
                    high_clearance_cps += 1
            except (TypeError, ValueError):
                pass

        cong_avg_occ = round(sum(congested_zone_occs) / len(congested_zone_occs), 1) if congested_zone_occs else None
        free_avg_occ = round(sum(freeflow_zone_occs) / len(freeflow_zone_occs), 1) if freeflow_zone_occs else None

        return {
            "generated_at_utc": pointer.get("source_time_utc") if pointer else None,
            "history_hours_analyzed": history_hours_analyzed,
            "weather": weather,
            "traffic_summary": {
                "lta_enabled": bool(traffic and traffic.get("lta_enabled")),
                "fetched_at_utc": traffic.get("fetched_at_utc") if traffic else None,
                "sampled_links": traffic.get("sampled_links", 0) if traffic else 0,
                "congested_links_pct": traffic.get("congested_links_pct") if traffic else None,
                "overall_avg_kmh": traffic.get("overall_avg_kmh") if traffic else None,
                "expressway_avg_kmh": traffic.get("expressway_avg_kmh") if traffic else None,
                "arterial_avg_kmh": traffic.get("arterial_avg_kmh") if traffic else None,
                "speedband_counts": traffic.get("speedband_counts") if traffic else None,
                "incidents_count": traffic.get("incidents_count", 0) if traffic else 0,
                "incidents": (traffic.get("incidents") or [])[:15] if traffic else [],
                "top_congested_roads": top_roads_enriched[:10],
                "taxi_count_island": traffic.get("taxi_count_island", 0) if traffic else 0,
                "taxi_timestamp_sgt": traffic.get("taxi_timestamp_sgt") if traffic else None,
            },
            "traffic_parking_correlation": {
                "paired_carparks": len(speed_xs),
                "pearson_r_speed_vs_occ": _pearson_r(speed_xs, occ_ys),
                "congested_zone_avg_occ_pct": cong_avg_occ,
                "congested_zone_count": len(congested_zone_occs),
                "freeflow_zone_avg_occ_pct": free_avg_occ,
                "freeflow_zone_count": len(freeflow_zone_occs),
                "occ_gap_pp": round(cong_avg_occ - free_avg_occ, 1)
                if (cong_avg_occ is not None and free_avg_occ is not None)
                else None,
                "near_full_carparks_now": near_full_dynamic,
                "cruising_hotspots": cruising_hotspots[:10],
            },
            "ev_charger_siting": {
                "overnight_slow_candidates": ev_overnight[:10],
                "daytime_fast_candidates": ev_fast[:10],
            },
            "land_capacity_audit": {
                "total_idle_lots_now": total_idle_lots_now,
                "underutilized_count": underutilized_count,
                "chronic_bottleneck_count": chronic_count,
                "underutilized_candidates": underutilized[:10],
                "chronic_bottlenecks": chronic_bottlenecks[:10],
            },
            "surge_pricing_candidates": surge_pairs[:10],
            "iot_maintenance_queue": maintenance_queue,
            "commercial_fleet_summary": {
                "motorcycle_carparks": bike_cps,
                "motorcycle_total_lots": bike_tot,
                "motorcycle_available_lots": bike_avail,
                "heavy_carparks": heavy_cps,
                "heavy_total_lots": heavy_tot,
                "heavy_available_lots": heavy_avail,
                "high_clearance_carparks": high_clearance_cps,
            },
        }

    return _cached_response(cache_key, ttl_seconds=120.0, builder=_build)
