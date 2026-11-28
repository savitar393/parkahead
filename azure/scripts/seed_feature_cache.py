"""Bootstrap ADLS Gen2 `serving/` metadata catalog and 169-hour rolling feature cache.

Uses only Python stdlib + authenticated `az` CLI OAuth tokens (RBAC login, zero shared keys):
1. Converts `metadata.csv` (SVY21 -> WGS84) and uploads `serving/metadata/carparks_catalog.json`.
2. Reads one canonical snapshot per exact SGT hour from `bronze/carpark_availability_live/`
   for the past 169 hours, fetching any pre-collector hours in the 169h window directly from
   official `api.data.gov.sg` historical endpoint (`date_time=...`) at a polite rate limit.
3. Computes and uploads `serving/feature_cache/hourly_window_169h.json.gz` and
   `serving/feature_cache/latest.json` with strict exact-time lags (no gap bridging).
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "azure" / "functions"))

from feature_cache import DEFAULT_FEATURES, HISTORY_WINDOW_HOURS, compute_features_for_slot, slot_floor_sgt  # noqa: E402
from geo import svy21_to_wgs84  # noqa: E402

SGT = timezone(timedelta(hours=8))
STORAGE_ACCOUNT = "sthdbparking"
BLOB_BASE = f"https://{STORAGE_ACCOUNT}.blob.core.windows.net"
HDB_API_URL = "https://api.data.gov.sg/v1/transport/carpark-availability"


def get_storage_token() -> str:
    cmd = ["az", "account", "get-access-token", "--resource", "https://storage.azure.com/", "--query", "accessToken", "-o", "tsv"]
    out = subprocess.check_output(cmd, shell=(sys.platform == "win32"), text=True).strip()
    if not out:
        raise RuntimeError("Failed to obtain Azure Storage OAuth token from az CLI.")
    return out


def blob_request(method: str, url: str, token: str, *, data: bytes | None = None, headers: dict[str, str] | None = None) -> bytes:
    hdrs = {
        "Authorization": f"Bearer {token}",
        "x-ms-version": "2023-11-03",
    }
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=40) as resp:
        return resp.read()


def list_blobs_prefix(container: str, prefix: str, token: str) -> list[str]:
    names: list[str] = []
    marker: str | None = None
    while True:
        params = {"restype": "container", "comp": "list", "prefix": prefix}
        if marker:
            params["marker"] = marker
        url = f"{BLOB_BASE}/{container}?{urllib.parse.urlencode(params)}"
        xml_bytes = blob_request("GET", url, token)
        root = ElementTree.fromstring(xml_bytes)
        for blob in root.findall(".//Blob"):
            name_el = blob.find("Name")
            if name_el is not None and name_el.text:
                names.append(name_el.text)
        next_marker = root.find("NextMarker")
        if next_marker is not None and next_marker.text:
            marker = next_marker.text
        else:
            break
    return names


def upload_blob(container: str, blob_name: str, payload: bytes, token: str, *, content_type: str = "application/json", content_encoding: str | None = None) -> None:
    url = f"{BLOB_BASE}/{container}/{urllib.parse.quote(blob_name, safe='/')}"
    hdrs = {
        "x-ms-blob-type": "BlockBlob",
        "Content-Type": content_type,
        "Content-Length": str(len(payload)),
    }
    if content_encoding:
        hdrs["Content-Encoding"] = content_encoding
    blob_request("PUT", url, token, data=payload, headers=hdrs)


def build_and_upload_catalog(token: str, metadata_csv: Path) -> int:
    carparks: dict[str, dict] = {}
    with metadata_csv.open("r", encoding="utf-8", newline="") as fh:
        for row in csv.DictReader(fh):
            cp = (row.get("car_park_no") or "").strip().upper()
            if not cp:
                continue
            try:
                x = float(row.get("x_coord") or "")
                y = float(row.get("y_coord") or "")
                coords = svy21_to_wgs84(x, y)
            except ValueError:
                x, y, coords = None, None, None
            decks = None
            try:
                decks = int(float(row.get("car_park_decks") or ""))
            except ValueError:
                pass
            gantry = None
            try:
                gantry = float(row.get("gantry_height") or "")
            except ValueError:
                pass
            carparks[cp] = {
                "carpark_number": cp,
                "address": (row.get("address") or "").strip(),
                "x_coord": x,
                "y_coord": y,
                "lat": coords[0] if coords else None,
                "lon": coords[1] if coords else None,
                "car_park_type": (row.get("car_park_type") or "").strip(),
                "type_of_parking_system": (row.get("type_of_parking_system") or "").strip(),
                "short_term_parking": (row.get("short_term_parking") or "").strip(),
                "free_parking": (row.get("free_parking") or "").strip(),
                "night_parking": (row.get("night_parking") or "").strip(),
                "car_park_decks": decks,
                "gantry_height": gantry,
                "car_park_basement": (row.get("car_park_basement") or "").strip(),
            }
    doc = {
        "schema_version": 1,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "count": len(carparks),
        "carparks": carparks,
    }
    payload = json.dumps(doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    upload_blob("serving", "metadata/carparks_catalog.json", payload, token)
    return len(carparks)


def parse_snapshot_to_slot_bucket(raw: bytes) -> tuple[str | None, dict[str, list]]:
    doc = json.loads(raw)
    items = doc.get("items") or []
    if not items or not isinstance(items[0], dict):
        return None, {}
    snap = items[0]
    ts = snap.get("timestamp")
    if not ts:
        return None, {}
    source_dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    if source_dt.utcoffset() is None:
        source_dt = source_dt.replace(tzinfo=SGT)
    source_utc = source_dt.astimezone(timezone.utc)

    bucket: dict[str, list] = {}
    for cp_row in snap.get("carpark_data", []):
        cp_no = (cp_row.get("carpark_number") or "").strip().upper()
        if not cp_no:
            continue
        upd_raw = cp_row.get("update_datetime")
        if not upd_raw:
            continue
        try:
            upd_dt = datetime.fromisoformat(upd_raw.replace("Z", "+00:00"))
            if upd_dt.utcoffset() is None:
                upd_dt = upd_dt.replace(tzinfo=SGT)
            upd_utc = upd_dt.astimezone(timezone.utc)
        except ValueError:
            continue
        age_sec = (source_utc - upd_utc).total_seconds()
        if age_sec < 0 or age_sec > 900:
            continue
        for lot in cp_row.get("carpark_info", []):
            if lot.get("lot_type") != "C":
                continue
            try:
                total = int(str(lot["total_lots"]))
                avail = int(str(lot["lots_available"]))
            except (KeyError, ValueError):
                continue
            if total <= 0 or not (0 <= avail <= total):
                continue
            prev = bucket.get(cp_no)
            ev_iso = upd_utc.isoformat(timespec="microseconds")
            if prev is None or ev_iso >= prev[2]:
                bucket[cp_no] = [total, avail, ev_iso]
    return source_utc.isoformat(timespec="microseconds"), bucket


def fetch_historical_slot(slot_sgt: datetime) -> bytes | None:
    qs = urllib.parse.urlencode({"date_time": slot_sgt.strftime("%Y-%m-%dT%H:%M:%S")})
    req = urllib.request.Request(f"{HDB_API_URL}?{qs}", headers={"Accept": "application/json"})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                if resp.status == 200:
                    return resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code in (429, 500, 502, 503, 504):
                time.sleep(2.5 * (attempt + 1))
                continue
            return None
        except Exception:
            time.sleep(2.0)
    return None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--metadata-csv", default=str(ROOT / "data/bronze/hdb_carpark_information/metadata.csv"))
    parser.add_argument("--backfill-missing-hours", action="store_true", help="Fetch missing hours inside the 169h window from api.data.gov.sg")
    args = parser.parse_args()

    token = get_storage_token()
    catalog_count = build_and_upload_catalog(token, Path(args.metadata_csv))
    print(f"Uploaded serving/metadata/carparks_catalog.json ({catalog_count} carparks)")

    now_sgt = datetime.now(SGT)
    latest_slot = slot_floor_sgt(now_sgt)
    target_slots = [latest_slot - timedelta(hours=h) for h in range(HISTORY_WINDOW_HOURS - 1, -1, -1)]
    target_dates = sorted({s.date().isoformat() for s in target_slots})

    # Index one snapshot per exact SGT hour from live Bronze (closest to top of hour)
    best_blob_per_slot: dict[str, tuple[int, str]] = {}
    for day in target_dates:
        prefix = f"carpark_availability_live/date_sgt={day}/"
        blobs = [b for b in list_blobs_prefix("bronze", prefix, token) if b.endswith("/snapshot.json")]
        for b in blobs:
            folder = b.rsplit("/", 2)[-2]
            stamp_str = folder.split("_", 1)[0]
            try:
                snap_sgt = datetime.strptime(stamp_str[:15], "%Y%m%dT%H%M%S").replace(tzinfo=SGT)
            except ValueError:
                continue
            skey = slot_floor_sgt(snap_sgt).isoformat(timespec="seconds")
            # Prefer snapshot closest to top of the hour (or latest within current hour)
            dist = abs(snap_sgt.minute * 60 + snap_sgt.second)
            if skey == latest_slot.isoformat(timespec="seconds"):
                # For the current in-progress hour, prefer the latest observation
                score = -(snap_sgt.minute * 60 + snap_sgt.second)
            else:
                score = dist
            prev = best_blob_per_slot.get(skey)
            if prev is None or score < prev[0]:
                best_blob_per_slot[skey] = (score, b)

    print(f"Found {len(best_blob_per_slot)} hourly slots in bronze/carpark_availability_live/")

    slots_data: dict[str, dict[str, list]] = {}
    latest_source_utc: str | None = None

    for slot_dt in target_slots:
        skey = slot_dt.isoformat(timespec="seconds")
        hit = best_blob_per_slot.get(skey)
        raw: bytes | None = None
        if hit:
            url = f"{BLOB_BASE}/bronze/{urllib.parse.quote(hit[1], safe='/')}"
            raw = blob_request("GET", url, token)
        elif args.backfill_missing_hours:
            raw = fetch_historical_slot(slot_dt)
            time.sleep(1.8)  # Polite rate limit (< 6 req / 10s anonymous cap)

        if not raw:
            continue
        src_utc, bucket = parse_snapshot_to_slot_bucket(raw)
        if bucket:
            slots_data[skey] = bucket
            if src_utc and (latest_source_utc is None or src_utc > latest_source_utc):
                latest_source_utc = src_utc

    if not slots_data:
        raise RuntimeError("No valid hourly slots collected; aborting.")

    actual_latest_dt = max(datetime.fromisoformat(k).astimezone(SGT) for k in slots_data)
    history_payload = gzip.compress(
        json.dumps(
            {
                "schema_version": 1,
                "latest_slot_sgt": actual_latest_dt.isoformat(timespec="seconds"),
                "slot_count": len(slots_data),
                "slots": slots_data,
            },
            separators=(",", ":"),
            sort_keys=True,
        ).encode("utf-8"),
        compresslevel=6,
    )
    upload_blob(
        "serving",
        "feature_cache/hourly_window_169h.json.gz",
        history_payload,
        token,
        content_type="application/json",
        content_encoding="gzip",
    )

    features = compute_features_for_slot(actual_latest_dt, slots_data)
    complete_count = sum(1 for f in features.values() if f["feature_complete"])
    latest_doc = {
        "schema_version": 1,
        "input_slot_sgt": actual_latest_dt.isoformat(timespec="seconds"),
        "input_slot_utc": actual_latest_dt.astimezone(timezone.utc).isoformat(timespec="seconds"),
        "target_slot_sgt": (actual_latest_dt + timedelta(hours=1)).isoformat(timespec="seconds"),
        "target_slot_utc": (actual_latest_dt + timedelta(hours=1)).astimezone(timezone.utc).isoformat(timespec="seconds"),
        "source_time_utc": latest_source_utc,
        "window_hours_available": len(slots_data),
        "carparks_total": len(features),
        "carparks_feature_complete": complete_count,
        "features_order": DEFAULT_FEATURES,
        "carparks": features,
    }
    latest_bytes = json.dumps(latest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    upload_blob("serving", "feature_cache/latest.json", latest_bytes, token)
    print(
        json.dumps(
            {
                "status": "seeded",
                "input_slot_sgt": latest_doc["input_slot_sgt"],
                "window_hours_available": len(slots_data),
                "carparks_total": len(features),
                "carparks_feature_complete": complete_count,
                "history_gz_bytes": len(history_payload),
                "latest_json_bytes": len(latest_bytes),
                "latest_sha256": sha256(latest_bytes).hexdigest(),
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
