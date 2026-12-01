"""Shared domain enrichment helpers for HDB parking forecasting (v2).

Provides deterministic, train-serving identical encoding for:
1. HDB facility & spatial metadata (from serving/metadata/carparks_catalog.json)
2. Official Singapore MOM public holidays (2025-2027, including observed Mondays)
3. NEA live 5-minute rainfall readings (api.data.gov.sg/v1/environment/rainfall)
4. Human-readable feature descriptions for TreeSHAP (`pred_contrib=True`) explainability
"""

from __future__ import annotations

import json
import math
from datetime import date, datetime, timedelta, timezone
from typing import Any
from urllib.request import Request, urlopen

SGT = timezone(timedelta(hours=8))
RAINFALL_LIVE_URL = "https://api.data.gov.sg/v1/environment/rainfall"
WEATHER_LATEST_BLOB = "weather/latest.json"

# Median Singapore centroid fallback for the ~0.34% carparks missing CSV metadata
DEFAULT_SG_LAT = 1.3521
DEFAULT_SG_LON = 103.8198

BASE_TEMPORAL_FEATURES = [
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

ENRICHMENT_FEATURES = [
    "is_multistorey",
    "is_surface",
    "is_covered_or_basement",
    "has_free_parking",
    "has_night_parking",
    "is_whole_day_short_term",
    "car_park_decks",
    "lat",
    "lon",
    "is_public_holiday",
    "is_holiday_eve",
    "rainfall_island_mean_mm",
    "is_raining",
]

FEATURES_V2 = [*BASE_TEMPORAL_FEATURES, *ENRICHMENT_FEATURES]

SPATIAL_V3_FEATURES = [
    "rainfall_local_mm",
    "is_local_raining",
    "neighbor_occ_mean",
    "neighbor_occ_change_1h",
]

FEATURES_V3 = [*FEATURES_V2, *SPATIAL_V3_FEATURES]

# Official Singapore MOM Public Holidays (2025-2027), including observed Mondays
SG_PUBLIC_HOLIDAYS: set[str] = {
    # 2025
    "2025-01-01", "2025-01-29", "2025-01-30", "2025-03-31", "2025-04-18",
    "2025-05-01", "2025-05-12", "2025-06-07", "2025-08-09", "2025-10-20",
    "2025-12-25",
    # 2026 (MOM official, incl. observed Mondays for Vesak, National Day, Deepavali)
    "2026-01-01",  # New Year's Day
    "2026-02-17",  # Chinese New Year Day 1
    "2026-02-18",  # Chinese New Year Day 2
    "2026-03-21",  # Hari Raya Puasa
    "2026-04-03",  # Good Friday
    "2026-05-01",  # Labour Day
    "2026-05-27",  # Hari Raya Haji
    "2026-05-31",  # Vesak Day (Sun)
    "2026-06-01",  # Vesak Day Observed (Mon)
    "2026-08-09",  # National Day (Sun)
    "2026-08-10",  # National Day Observed (Mon)
    "2026-11-08",  # Deepavali (Sun)
    "2026-11-09",  # Deepavali Observed (Mon)
    "2026-12-25",  # Christmas Day
    # 2027 (MOM official, incl. observed Monday for CNY)
    "2027-01-01",  # New Year's Day
    "2027-02-06",  # Chinese New Year Day 1 (Sat)
    "2027-02-07",  # Chinese New Year Day 2 (Sun)
    "2027-02-08",  # Chinese New Year Observed (Mon)
    "2027-03-10",  # Hari Raya Puasa
    "2027-03-26",  # Good Friday
    "2027-05-01",  # Labour Day
    "2027-05-17",  # Hari Raya Haji
    "2027-05-20",  # Vesak Day
    "2027-08-09",  # National Day
    "2027-10-28",  # Deepavali
    "2027-12-25",  # Christmas Day
}

FEATURE_LABELS: dict[str, str] = {
    "occupancy_rate": "Current occupancy level",
    "total_lots": "Carpark capacity",
    "lag_1h": "Occupancy 1 hour ago",
    "lag_2h": "Occupancy 2 hours ago",
    "lag_3h": "Occupancy 3 hours ago",
    "lag_24h": "Same hour yesterday",
    "lag_168h": "Same hour last week",
    "rolling_mean_3h": "3-hour average occupancy",
    "rolling_mean_6h": "6-hour average occupancy",
    "rolling_std_24h": "24-hour demand volatility",
    "occupancy_change_1h": "Last-hour fill rate",
    "hour": "Time-of-day diurnal pattern",
    "day_of_week": "Day-of-week demand pattern",
    "is_weekend": "Weekend residential pattern",
    "is_multistorey": "Multi-storey facility type",
    "is_surface": "Surface lot facility type",
    "is_covered_or_basement": "Sheltered / covered parking",
    "has_free_parking": "Free Sunday/PH parking policy",
    "has_night_parking": "Night parking availability",
    "is_whole_day_short_term": "Whole-day short-term access",
    "car_park_decks": "Number of parking decks",
    "lat": "Estate location (north-south)",
    "lon": "Estate location (east-west)",
    "is_public_holiday": "Singapore public holiday",
    "is_holiday_eve": "Public holiday eve",
    "rainfall_island_mean_mm": "Current NEA rainfall intensity",
    "is_raining": "Active rain across Singapore",
    "rainfall_local_mm": "Nearest NEA rain gauge intensity",
    "is_local_raining": "Active rain near this carpark",
    "neighbor_occ_mean": "Nearby carparks occupancy pressure",
    "neighbor_occ_change_1h": "Nearby carparks 1h spillover trend",
}


def calendar_holiday_flags(slot_dt: datetime) -> tuple[int, int]:
    """Return `(is_public_holiday, is_holiday_eve)` for an aware datetime in SGT."""
    sgt_day: date = slot_dt.astimezone(SGT).date()
    is_ph = 1 if sgt_day.isoformat() in SG_PUBLIC_HOLIDAYS else 0
    is_eve = 1 if (sgt_day + timedelta(days=1)).isoformat() in SG_PUBLIC_HOLIDAYS else 0
    return is_ph, is_eve


def encode_carpark_metadata(meta: dict[str, Any] | None) -> dict[str, float]:
    """Encode HDB carpark catalog metadata into numeric model features."""
    if not meta:
        return {
            "is_multistorey": 0.0,
            "is_surface": 0.0,
            "is_covered_or_basement": 0.0,
            "has_free_parking": 0.0,
            "has_night_parking": 0.0,
            "is_whole_day_short_term": 0.0,
            "car_park_decks": 0.0,
            "lat": DEFAULT_SG_LAT,
            "lon": DEFAULT_SG_LON,
        }
    cp_type = str(meta.get("car_park_type") or "").upper()
    free_p = str(meta.get("free_parking") or "").strip().upper()
    night_p = str(meta.get("night_parking") or "").strip().upper()
    short_p = str(meta.get("short_term_parking") or "").strip().upper()

    is_ms = 1.0 if "MULTI-STOREY" in cp_type else 0.0
    is_surf = 1.0 if "SURFACE" in cp_type else 0.0
    is_cov = 1.0 if any(tok in cp_type for tok in ("COVERED", "BASEMENT", "MULTI-STOREY")) else 0.0

    try:
        decks = float(meta.get("car_park_decks") or 0.0)
    except (TypeError, ValueError):
        decks = 0.0

    lat_raw = meta.get("lat")
    lon_raw = meta.get("lon")
    lat = float(lat_raw) if lat_raw is not None else DEFAULT_SG_LAT
    lon = float(lon_raw) if lon_raw is not None else DEFAULT_SG_LON

    return {
        "is_multistorey": is_ms,
        "is_surface": is_surf,
        "is_covered_or_basement": is_cov,
        "has_free_parking": 1.0 if (free_p and free_p != "NO") else 0.0,
        "has_night_parking": 1.0 if night_p == "YES" else 0.0,
        "is_whole_day_short_term": 1.0 if short_p == "WHOLE DAY" else 0.0,
        "car_park_decks": max(0.0, decks),
        "lat": round(lat, 6),
        "lon": round(lon, 6),
    }


def fetch_live_rainfall(timeout: int = 12) -> dict[str, Any]:
    """Fetch current 5-minute Singapore NEA rainfall snapshot and estimate hourly intensity."""
    req = Request(RAINFALL_LIVE_URL, headers={"Accept": "application/json", "User-Agent": "HDBParkingLot/2.0"})
    with urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise ValueError(f"NEA rainfall HTTP {resp.status}")
        payload = json.loads(resp.read())

    items = payload.get("items") or []
    if not items:
        raise ValueError("Empty NEA rainfall items")
    latest = items[0]
    ts_str = latest.get("timestamp")
    readings = latest.get("readings") or []

    station_coords: dict[str, tuple[float, float]] = {}
    for st in (payload.get("metadata") or {}).get("stations") or []:
        sid = st.get("id")
        loc = st.get("location") or {}
        if sid is not None and loc.get("latitude") is not None and loc.get("longitude") is not None:
            try:
                station_coords[str(sid)] = (round(float(loc["latitude"]), 5), round(float(loc["longitude"]), 5))
            except (TypeError, ValueError):
                pass

    vals: list[float] = []
    stations_live: dict[str, dict[str, float]] = {}
    for rd in readings:
        sid = rd.get("station_id")
        v = rd.get("value")
        if v is None:
            continue
        try:
            fv = float(v)
        except (TypeError, ValueError):
            continue
        if 0.0 <= fv <= 100.0:
            vals.append(fv)
            if sid is not None and str(sid) in station_coords:
                slat, slon = station_coords[str(sid)]
                stations_live[str(sid)] = {
                    "lat": slat,
                    "lon": slon,
                    "mm": round(min(150.0, fv * 12.0), 2),
                }

    if not vals:
        raise ValueError("No valid NEA rainfall station readings")

    # Scale 5-minute reading to hourly-equivalent mm (x12) capped conservatively for parity with hourly sums
    tick_mean = sum(vals) / len(vals)
    tick_max = max(vals)
    hourly_equiv_mean = min(100.0, tick_mean * 12.0)
    hourly_equiv_max = min(150.0, tick_max * 12.0)
    raining_stations = sum(1 for v in vals if v >= 0.1)
    is_raining = 1 if (hourly_equiv_mean >= 0.2 or hourly_equiv_max >= 1.0 or raining_stations >= 3) else 0

    return {
        "schema_version": 2,
        "source_url": RAINFALL_LIVE_URL,
        "timestamp_sgt": ts_str,
        "fetched_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "station_count": len(vals),
        "raining_stations": raining_stations,
        "tick_mean_mm": round(tick_mean, 4),
        "tick_max_mm": round(tick_max, 4),
        "rainfall_island_mean_mm": round(hourly_equiv_mean, 4),
        "rainfall_max_mm": round(hourly_equiv_max, 4),
        "is_raining": is_raining,
        "stations": stations_live,
    }


def _fast_dist_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Fast equirectangular distance in meters (accurate within <0.1% across Singapore's 45 km span)."""
    dlat = (lat2 - lat1) * 111_320.0
    dlon = (lon2 - lon1) * 111_320.0 * math.cos(math.radians((lat1 + lat2) * 0.5))
    return math.hypot(dlat, dlon)


def nearest_station_rainfall(
    lat: float,
    lon: float,
    weather: dict[str, Any] | None,
) -> tuple[float, float]:
    """Return `(rainfall_local_mm, is_local_raining)` from the nearest NEA station (fallback: island mean)."""
    if not weather:
        return 0.0, 0.0
    fallback_mm = float(weather.get("rainfall_island_mean_mm") or 0.0)
    stations = weather.get("stations")
    if isinstance(stations, dict) and stations:
        best_dist = float("inf")
        best_mm = fallback_mm
        for info in stations.values():
            if not isinstance(info, dict):
                continue
            slat = info.get("lat")
            slon = info.get("lon")
            if slat is None or slon is None:
                continue
            d = _fast_dist_meters(lat, lon, float(slat), float(slon))
            if d < best_dist:
                best_dist = d
                best_mm = float(info.get("mm") or 0.0)
        if best_dist < float("inf"):
            return round(best_mm, 4), (1.0 if best_mm >= 0.4 else 0.0)
    return round(fallback_mm, 4), (1.0 if fallback_mm >= 0.4 or weather.get("is_raining") else 0.0)


def build_carpark_neighbor_map(
    catalog: dict[str, dict[str, Any]],
    *,
    k: int = 3,
    max_distance_m: float = 1500.0,
) -> dict[str, list[tuple[str, float]]]:
    """Precompute nearest-k neighboring carparks within `max_distance_m` with inverse-distance weights."""
    coords: list[tuple[str, float, float]] = []
    for cp_id, meta in catalog.items():
        if not isinstance(meta, dict):
            continue
        lat = meta.get("lat")
        lon = meta.get("lon")
        if lat is not None and lon is not None:
            coords.append((str(cp_id), float(lat), float(lon)))
    coords.sort(key=lambda item: item[0])

    # Spatial grid bucketing (~0.015 deg ≈ 1.65 km) keeps O(N) runtime (<15 ms for 2,000 carparks)
    cell = 0.015
    grid: dict[tuple[int, int], list[tuple[str, float, float]]] = {}
    for cp_id, lat, lon in coords:
        gx, gy = int(lat / cell), int(lon / cell)
        grid.setdefault((gx, gy), []).append((cp_id, lat, lon))

    neighbors: dict[str, list[tuple[str, float]]] = {}
    for cp_id, lat, lon in coords:
        gx, gy = int(lat / cell), int(lon / cell)
        cands: list[tuple[float, str]] = []
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for other_id, olat, olon in grid.get((gx + dx, gy + dy), ()):
                    if other_id == cp_id:
                        continue
                    dist = _fast_dist_meters(lat, lon, olat, olon)
                    if dist <= max_distance_m:
                        cands.append((dist, other_id))
        cands.sort(key=lambda item: (item[0], item[1]))
        top = cands[:k]
        if top:
            neighbors[cp_id] = [(oid, 1.0 / max(dist, 100.0)) for dist, oid in top]
    return neighbors


def compute_spatial_spillover_for_slot(
    slot_carparks: dict[str, dict[str, Any]],
    neighbor_map: dict[str, list[tuple[str, float]]],
) -> dict[str, tuple[float, float]]:
    """Compute contemporaneous `(neighbor_occ_mean, neighbor_occ_change_1h)` for every carpark in a slot."""
    out: dict[str, tuple[float, float]] = {}
    for cp_id, feat in slot_carparks.items():
        own_occ = feat.get("occupancy_rate")
        own_chg = feat.get("occupancy_change_1h")
        nbrs = neighbor_map.get(cp_id) or []

        occ_num, occ_den = 0.0, 0.0
        chg_num, chg_den = 0.0, 0.0
        for nid, w in nbrs:
            nf = slot_carparks.get(nid)
            if not nf:
                continue
            n_occ = nf.get("occupancy_rate")
            if n_occ is not None:
                occ_num += w * float(n_occ)
                occ_den += w
            n_chg = nf.get("occupancy_change_1h")
            if n_chg is not None:
                chg_num += w * float(n_chg)
                chg_den += w

        nb_occ = (occ_num / occ_den) if occ_den > 0.0 else (float(own_occ) if own_occ is not None else 0.0)
        nb_chg = (chg_num / chg_den) if chg_den > 0.0 else (float(own_chg) if own_chg is not None else 0.0)
        out[cp_id] = (round(nb_occ, 6), round(nb_chg, 6))
    return out


def enrich_feature_row(
    base_row: dict[str, Any],
    *,
    meta: dict[str, Any] | None,
    slot_dt: datetime,
    weather: dict[str, Any] | None = None,
    spillover: tuple[float, float] | None = None,
) -> dict[str, Any]:
    """Return a copy of `base_row` enriched with facility metadata, SG holidays, NEA rainfall, and spatial spillover."""
    out = dict(base_row)
    enc_meta = encode_carpark_metadata(meta)
    out.update(enc_meta)
    is_ph, is_eve = calendar_holiday_flags(slot_dt)
    out["is_public_holiday"] = float(is_ph)
    out["is_holiday_eve"] = float(is_eve)
    if weather:
        out["rainfall_island_mean_mm"] = float(weather.get("rainfall_island_mean_mm") or 0.0)
        out["is_raining"] = float(1 if weather.get("is_raining") else 0)
    else:
        out["rainfall_island_mean_mm"] = 0.0
        out["is_raining"] = 0.0

    local_mm, is_local_rain = nearest_station_rainfall(enc_meta["lat"], enc_meta["lon"], weather)
    out["rainfall_local_mm"] = local_mm
    out["is_local_raining"] = is_local_rain

    if spillover is not None:
        out["neighbor_occ_mean"] = float(spillover[0])
        out["neighbor_occ_change_1h"] = float(spillover[1])
    else:
        own_occ = base_row.get("occupancy_rate")
        own_chg = base_row.get("occupancy_change_1h")
        out["neighbor_occ_mean"] = float(own_occ) if own_occ is not None else 0.0
        out["neighbor_occ_change_1h"] = float(own_chg) if own_chg is not None else 0.0
    return out


def format_prediction_explanation(
    feature_names: list[str],
    contribs: list[float],
    *,
    top_k: int = 3,
) -> dict[str, Any]:
    """Convert LightGBM `pred_contrib=True` TreeSHAP values into concise human-readable factors.

    `contribs` has length `len(feature_names) + 1` (the last entry is the model base value).
    Positive contribution increases predicted occupancy (reduces available lots).
    """
    if len(contribs) < len(feature_names):
        return {"summary": "Forecast driven by recent occupancy trend.", "top_factors": []}

    feat_contribs = contribs[: len(feature_names)]
    base_val = float(contribs[len(feature_names)]) if len(contribs) > len(feature_names) else None

    # Exclude raw occupancy_rate from explanation summary when showing directional *change* drivers,
    # unless no other factor moves occupancy by >= 0.5 pp.
    pairs = [
        (fname, float(val) * 100.0)  # in percentage points
        for fname, val in zip(feature_names, feat_contribs)
    ]
    non_level = [p for p in pairs if p[0] != "occupancy_rate" and abs(p[1]) >= 0.3]
    ranked = sorted(non_level if non_level else pairs, key=lambda item: abs(item[1]), reverse=True)[:top_k]

    top_factors = [
        {
            "feature": fname,
            "label": FEATURE_LABELS.get(fname, fname),
            "impact_pp": round(impact_pp, 2),
            "direction": "tighter" if impact_pp > 0 else "more_available",
        }
        for fname, impact_pp in ranked
    ]

    if not top_factors:
        summary = "Occupancy expected to stay close to current level."
    else:
        lead = top_factors[0]
        verb = "pushing occupancy higher" if lead["impact_pp"] > 0 else "easing occupancy"
        if len(top_factors) >= 2:
            second = top_factors[1]
            summary = f"{lead['label']} ({lead['impact_pp']:+.1f} pp) and {second['label'].lower()} ({second['impact_pp']:+.1f} pp) are {verb}."
        else:
            summary = f"{lead['label']} ({lead['impact_pp']:+.1f} pp) is {verb}."

    return {
        "base_occupancy_pct": round(base_val * 100.0, 2) if base_val is not None else None,
        "summary": summary,
        "top_factors": top_factors,
    }
