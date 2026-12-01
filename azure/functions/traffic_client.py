"""Live Singapore traffic congestion & taxi demand client (LTA DataMall + data.gov.sg).

Fetches:
- LTA DataMall v4/TrafficSpeedBands (evenly strided island-wide sample across ~12,000 road links)
- LTA DataMall TrafficIncidents (live breakdowns, accidents, roadworks, heavy traffic)
- data.gov.sg/v1/transport/taxi-availability (live Singapore GPS taxi demand density, no key required)

Credentials are read strictly from the `LTA_DATAMALL_KEY` environment variable and are never logged.
"""

from __future__ import annotations

import gzip
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any
from urllib.request import Request, urlopen

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

try:
    from azure.core.exceptions import ResourceExistsError, ResourceNotFoundError
except ImportError:
    class ResourceExistsError(Exception):  # type: ignore[no-redef]
        pass

    class ResourceNotFoundError(Exception):  # type: ignore[no-redef]
        pass

TRAFFIC_LATEST_BLOB = "traffic/latest.json"
TRAFFIC_BRONZE_PREFIX = "traffic_live"
TRAFFIC_STALE_SECONDS = 300.0
SGT = timezone(timedelta(hours=8))

LTA_SPEEDBANDS_URL = "https://datamall2.mytransport.sg/ltaodataservice/v4/TrafficSpeedBands"
LTA_INCIDENTS_URL = "https://datamall2.mytransport.sg/ltaodataservice/TrafficIncidents"
TAXI_AVAIL_URL = "https://api.data.gov.sg/v1/transport/taxi-availability"

ROAD_CATEGORY_LABELS = {
    "1": "Expressway",
    "2": "Major Arterial",
    "3": "Arterial",
    "4": "Minor Arterial",
    "5": "Small Road",
    "6": "Slip Road",
}

_TRAFFIC_MEM_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


def clear_traffic_cache() -> None:
    _TRAFFIC_MEM_CACHE.clear()


def _grid_key(lat: float, lon: float, step: float = 0.01) -> str:
    return f"{int(round(lat / step))},{int(round(lon / step))}"


def _speed_midpoint_kmh(band: int, min_s: Any, max_s: Any) -> float:
    try:
        lo = float(min_s)
        hi = float(max_s)
        # LTA uses MaximumSpeed="999" as an open-ended sentinel for SpeedBand 8 (70+ km/h)
        if hi > 120.0:
            hi = lo + 10.0
        if hi >= lo >= 0:
            return (lo + hi) * 0.5
    except (TypeError, ValueError):
        pass
    # LTA SpeedBand 1..8 = 10 km/h intervals (1: 0-9 .. 8: 70+)
    return max(5.0, min(80.0, (band - 0.5) * 10.0))


def _fetch_json(url: str, headers: dict[str, str], timeout: int = 12) -> dict[str, Any]:
    req = Request(url, headers=headers)
    with urlopen(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise ValueError(f"HTTP {resp.status}")
        return json.loads(resp.read())


def fetch_live_taxis(timeout: int = 10) -> tuple[int, dict[str, int], str | None]:
    """Fetch live Singapore available taxi GPS points and bin into a 0.01-deg (~1.1 km) spatial grid."""
    doc = _fetch_json(
        TAXI_AVAIL_URL,
        headers={"Accept": "application/json", "User-Agent": "ParkAhead/3.0"},
        timeout=timeout,
    )
    features = doc.get("features") or []
    if not features:
        return 0, {}, None
    feat = features[0]
    coords = (feat.get("geometry") or {}).get("coordinates") or []
    ts = (feat.get("properties") or {}).get("timestamp")
    grid: dict[str, int] = {}
    valid = 0
    for pt in coords:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2:
            continue
        lon, lat = float(pt[0]), float(pt[1])
        if 1.15 <= lat <= 1.50 and 103.55 <= lon <= 104.10:
            valid += 1
            gk = _grid_key(lat, lon)
            grid[gk] = grid.get(gk, 0) + 1
    return valid, grid, ts


def aggregate_lta_speedbands(
    links: list[dict[str, Any]],
    incidents: list[dict[str, Any]],
    *,
    taxi_count: int = 0,
    taxi_grid: dict[str, int] | None = None,
    taxi_ts: str | None = None,
    fetched_at_utc: str | None = None,
) -> dict[str, Any]:
    """Aggregate raw LTA v4 SpeedBands & Incidents into a compact serving snapshot (~50 KB)."""
    now_iso = fetched_at_utc or datetime.now(timezone.utc).isoformat(timespec="seconds")

    band_counts: dict[str, int] = {str(b): 0 for b in range(1, 9)}
    exp_speeds: list[float] = []
    art_speeds: list[float] = []
    all_speeds: list[float] = []
    congested_links = 0

    # Per-road aggregation for Top Congested Corridors (Categories 1-4)
    road_stats: dict[str, dict[str, Any]] = {}
    # Spatial grid (~1.1 km) for fast HDB carpark <-> LTA road speed correlation
    grid_accum: dict[str, list[float]] = {}  # [speed_sum, congested_count, total_count]
    # Priority congested polylines for Leaflet map overlay
    seg_candidates: list[tuple[int, int, list[Any]]] = []

    for row in links:
        try:
            band = int(row.get("SpeedBand") or 0)
            if not 1 <= band <= 8:
                continue
            s_lat = float(row["StartLat"])
            s_lon = float(row["StartLon"])
            e_lat = float(row["EndLat"])
            e_lon = float(row["EndLon"])
        except (KeyError, TypeError, ValueError):
            continue

        if not (1.15 <= s_lat <= 1.50 and 103.55 <= s_lon <= 104.10):
            continue

        cat = str(row.get("RoadCategory") or "5").strip()
        road_name = str(row.get("RoadName") or "Unnamed Road").strip()
        spd = _speed_midpoint_kmh(band, row.get("MinimumSpeed"), row.get("MaximumSpeed"))

        band_counts[str(band)] = band_counts.get(str(band), 0) + 1
        all_speeds.append(spd)
        if cat == "1":
            exp_speeds.append(spd)
        elif cat in ("2", "3", "4"):
            art_speeds.append(spd)

        # Congestion definition: Expressways <= Band 4 (<40 km/h), Arterials/Local <= Band 2 (<20 km/h)
        is_congested = (cat == "1" and band <= 4) or (cat != "1" and band <= 2)
        if is_congested:
            congested_links += 1

        mid_lat = (s_lat + e_lat) * 0.5
        mid_lon = (s_lon + e_lon) * 0.5
        gk = _grid_key(mid_lat, mid_lon)
        g = grid_accum.get(gk)
        if g is None:
            grid_accum[gk] = [spd, 1.0 if is_congested else 0.0, 1.0]
        else:
            g[0] += spd
            if is_congested:
                g[1] += 1.0
            g[2] += 1.0

        if cat in ("1", "2", "3", "4") and road_name:
            rs = road_stats.get(road_name)
            if rs is None:
                road_stats[road_name] = {
                    "road_name": road_name,
                    "road_category": ROAD_CATEGORY_LABELS.get(cat, f"Cat {cat}"),
                    "cat_code": cat,
                    "speed_sum": spd,
                    "min_band": band,
                    "congested_count": 1 if is_congested else 0,
                    "link_count": 1,
                    "lat_sum": mid_lat,
                    "lon_sum": mid_lon,
                }
            else:
                rs["speed_sum"] += spd
                rs["min_band"] = min(rs["min_band"], band)
                if is_congested:
                    rs["congested_count"] += 1
                rs["link_count"] += 1
                rs["lat_sum"] += mid_lat
                rs["lon_sum"] += mid_lon

        # Keep most severe congested major-road segments for crisp Leaflet polylines
        if (cat == "1" and band <= 4) or (cat in ("2", "3", "4") and band <= 2) or band == 1:
            cat_rank = int(cat) if cat.isdigit() else 5
            seg_candidates.append((
                band,
                cat_rank,
                [
                    round(s_lat, 5),
                    round(s_lon, 5),
                    round(e_lat, 5),
                    round(e_lon, 5),
                    band,
                    road_name,
                    ROAD_CATEGORY_LABELS.get(cat, "Road"),
                ],
            ))

    sampled = len(all_speeds)
    seg_candidates.sort(key=lambda item: (item[0], item[1]))
    congested_segments = [item[2] for item in seg_candidates[:360]]

    corridors: list[dict[str, Any]] = []
    for rs in road_stats.values():
        cnt = rs["link_count"]
        if cnt < 2:
            continue
        avg_spd = rs["speed_sum"] / cnt
        cong_pct = (rs["congested_count"] / cnt) * 100.0
        corridors.append({
            "road_name": rs["road_name"],
            "road_category": rs["road_category"],
            "avg_speed_kmh": round(avg_spd, 1),
            "min_speed_band": rs["min_band"],
            "congested_pct": round(cong_pct, 1),
            "link_count": cnt,
            "lat": round(rs["lat_sum"] / cnt, 5),
            "lon": round(rs["lon_sum"] / cnt, 5),
        })
    corridors.sort(key=lambda r: (r["avg_speed_kmh"], -r["congested_pct"], -r["link_count"]))

    clean_incidents: list[dict[str, Any]] = []
    for inc in incidents:
        try:
            ilat = float(inc["Latitude"])
            ilon = float(inc["Longitude"])
        except (KeyError, TypeError, ValueError):
            continue
        clean_incidents.append({
            "type": str(inc.get("Type") or "Incident").strip(),
            "lat": round(ilat, 6),
            "lon": round(ilon, 6),
            "message": str(inc.get("Message") or "").strip(),
        })

    spatial_speed_grid = {
        gk: [round(vals[0] / vals[2], 1), round(vals[1] / vals[2], 3), int(vals[2])]
        for gk, vals in grid_accum.items()
        if vals[2] > 0
    }

    return {
        "schema_version": 1,
        "lta_enabled": sampled > 0 or len(clean_incidents) > 0,
        "fetched_at_utc": now_iso,
        "sampled_links": sampled,
        "congested_links_count": congested_links,
        "congested_links_pct": round((congested_links / sampled) * 100.0, 1) if sampled else None,
        "overall_avg_kmh": round(sum(all_speeds) / sampled, 1) if sampled else None,
        "expressway_avg_kmh": round(sum(exp_speeds) / len(exp_speeds), 1) if exp_speeds else None,
        "arterial_avg_kmh": round(sum(art_speeds) / len(art_speeds), 1) if art_speeds else None,
        "speedband_counts": band_counts,
        "incidents_count": len(clean_incidents),
        "incidents": clean_incidents[:30],
        "top_congested_roads": corridors[:12],
        "congested_segments": congested_segments,
        "spatial_speed_grid": spatial_speed_grid,
        "taxi_count_island": taxi_count,
        "taxi_timestamp_sgt": taxi_ts,
        "taxi_grid": taxi_grid or {},
    }


def fetch_live_traffic_snapshot(
    account_key: str | None = None,
    *,
    timeout: int = 12,
) -> dict[str, Any]:
    """Fetch live LTA DataMall SpeedBands + Incidents and data.gov.sg Taxi Availability in parallel."""
    key = (account_key if account_key is not None else os.environ.get("LTA_DATAMALL_KEY", "")).strip()

    # 24 evenly strided pages across 0..115,000 gives ~12,000 island-wide road links in <2s
    skips = [i * 5000 for i in range(24)]
    links: list[dict[str, Any]] = []
    incidents: list[dict[str, Any]] = []
    taxi_count = 0
    taxi_grid: dict[str, int] = {}
    taxi_ts: str | None = None

    def _get_page(skip: int) -> list[dict[str, Any]]:
        try:
            doc = _fetch_json(
                f"{LTA_SPEEDBANDS_URL}?$skip={skip}",
                headers={"AccountKey": key, "accept": "application/json"},
                timeout=timeout,
            )
            return doc.get("value") or []
        except Exception:
            return []

    def _get_incidents() -> list[dict[str, Any]]:
        try:
            doc = _fetch_json(
                LTA_INCIDENTS_URL,
                headers={"AccountKey": key, "accept": "application/json"},
                timeout=timeout,
            )
            return doc.get("value") or []
        except Exception:
            return []

    def _get_taxis() -> tuple[int, dict[str, int], str | None]:
        try:
            return fetch_live_taxis(timeout=timeout)
        except Exception:
            return 0, {}, None

    with ThreadPoolExecutor(max_workers=8) as pool:
        taxi_fut = pool.submit(_get_taxis)
        if key:
            inc_fut = pool.submit(_get_incidents)
            page_futs = [pool.submit(_get_page, s) for s in skips]
            incidents = inc_fut.result()
            for fut in page_futs:
                links.extend(fut.result())
        taxi_count, taxi_grid, taxi_ts = taxi_fut.result()

    return aggregate_lta_speedbands(
        links,
        incidents,
        taxi_count=taxi_count,
        taxi_grid=taxi_grid,
        taxi_ts=taxi_ts,
    )


def load_or_refresh_traffic(
    serving: ContainerClient,
    *,
    refresh: bool = False,
) -> dict[str, Any] | None:
    """Load cached `serving/traffic/latest.json`; optionally refresh when stale (>5 min)."""
    cache_key = f"{serving.container_name}:{TRAFFIC_LATEST_BLOB}"
    now_mono = time.monotonic()
    hit = _TRAFFIC_MEM_CACHE.get(cache_key)
    cached: dict[str, Any] | None = hit[1] if (hit is not None and (now_mono - hit[0]) < 90.0) else None

    if cached is None:
        try:
            raw = serving.get_blob_client(TRAFFIC_LATEST_BLOB).download_blob().readall()
            cached = json.loads(raw)
            _TRAFFIC_MEM_CACHE[cache_key] = (now_mono, cached)
        except (ResourceNotFoundError, ValueError, OSError):
            cached = None

    if not refresh:
        return cached

    needs_fetch = cached is None
    if cached and cached.get("fetched_at_utc"):
        try:
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(cached["fetched_at_utc"])).total_seconds()
            needs_fetch = age >= TRAFFIC_STALE_SECONDS
        except ValueError:
            needs_fetch = True

    if not needs_fetch:
        return cached

    try:
        fresh = fetch_live_traffic_snapshot()
    except Exception:
        return cached

    # Only persist when we retrieved meaningful LTA or taxi telemetry
    if fresh.get("sampled_links", 0) > 0 or fresh.get("taxi_count_island", 0) > 0:
        try:
            from azure.storage.blob import ContentSettings

            payload = json.dumps(fresh, separators=(",", ":"), sort_keys=True).encode("utf-8")
            serving.get_blob_client(TRAFFIC_LATEST_BLOB).upload_blob(
                payload,
                overwrite=True,
                content_settings=ContentSettings(content_type="application/json"),
            )
        except Exception:
            pass
        _TRAFFIC_MEM_CACHE[cache_key] = (time.monotonic(), fresh)
        return fresh

    return cached


def archive_hourly_traffic_snapshot(
    bronze: ContainerClient,
    traffic_doc: dict[str, Any] | None,
    *,
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """Archive one immutable gzipped LTA traffic + taxi snapshot per SGT hour in Bronze.

    Stored under `bronze/traffic_live/date_sgt=YYYY-MM-DD/hour=HH.json.gz` (~12-18 KB/hr)
    so future traffic-aware ML experiments (v4) have clean historical congestion labels.
    """
    if not traffic_doc or (
        int(traffic_doc.get("sampled_links") or 0) <= 0
        and int(traffic_doc.get("taxi_count_island") or 0) <= 0
    ):
        return {"status": "skipped_empty"}

    ts_raw = traffic_doc.get("fetched_at_utc")
    ts_utc = now_utc or datetime.now(timezone.utc)
    if isinstance(ts_raw, str):
        try:
            parsed = datetime.fromisoformat(ts_raw)
            ts_utc = parsed.astimezone(timezone.utc) if parsed.utcoffset() is not None else parsed.replace(tzinfo=timezone.utc)
        except ValueError:
            pass

    slot_sgt = ts_utc.astimezone(SGT).replace(minute=0, second=0, microsecond=0)
    blob_name = f"{TRAFFIC_BRONZE_PREFIX}/date_sgt={slot_sgt.strftime('%Y-%m-%d')}/hour={slot_sgt.strftime('%H')}.json.gz"
    client = bronze.get_blob_client(blob_name)
    if client.exists():
        return {"status": "hour_already_archived", "blob_name": blob_name}

    try:
        from azure.storage.blob import ContentSettings
        ct_kwargs: dict[str, Any] = {"content_settings": ContentSettings(content_type="application/gzip")}
    except ImportError:
        ct_kwargs = {}

    raw_bytes = json.dumps(traffic_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    gz_bytes = gzip.compress(raw_bytes, compresslevel=6)
    try:
        client.upload_blob(
            gz_bytes,
            overwrite=False,
            metadata={
                "slot_sgt": slot_sgt.isoformat(timespec="seconds"),
                "sampled_links": str(int(traffic_doc.get("sampled_links") or 0)),
                "incidents_count": str(int(traffic_doc.get("incidents_count") or 0)),
                "taxi_count_island": str(int(traffic_doc.get("taxi_count_island") or 0)),
            },
            **ct_kwargs,
        )
        return {"status": "archived", "blob_name": blob_name, "bytes": len(gz_bytes)}
    except ResourceExistsError:
        return {"status": "hour_already_archived", "blob_name": blob_name}
