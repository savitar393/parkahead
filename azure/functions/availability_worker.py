"""Event-driven Bronze -> Silver / Quarantine / Serving / Feature Cache worker."""

from __future__ import annotations

import json
import re
from base64 import b64decode
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from urllib.parse import unquote

from azure.core import MatchConditions
from azure.core.exceptions import ResourceExistsError, ResourceModifiedError, ResourceNotFoundError
from azure.storage.blob import ContentSettings

from feature_cache import update_aux_feature_cache, update_feature_cache

LIVE_PREFIX = "carpark_availability_live/"
SUBJECT_PREFIX = "/blobServices/default/containers/bronze/blobs/"
ARCHIVE_PATH = re.compile(
    LIVE_PREFIX + r"date_sgt=(\d{4}-\d{2}-\d{2})/(\d{8}T\d{12})_([0-9a-f]{64})/snapshot\.json"
)
POINTER = "current_availability/latest.json"
LOT_TYPES_BLOB = "current_availability/lot_types_latest.json"
AUX_LOT_TYPES = ("Y", "H")
JSON_SPEC = ContentSettings(content_type="application/json")
SGT = timezone(timedelta(hours=8))
MAX_BYTES = 8 * 1024 * 1024
ROW_MAX_AGE = timedelta(minutes=15)
LIVE_MAX_AGE = timedelta(minutes=30)


def json_bytes(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def utc_iso(value: str) -> str:
    if not isinstance(value, str) or "T" not in value:
        raise ValueError("Expected an ISO 8601 timestamp.")
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() is None:
        parsed = parsed.replace(tzinfo=SGT)
    return parsed.astimezone(timezone.utc).isoformat(timespec="microseconds")


def read_event(body: bytes | str):
    try:
        event = json.loads(body)
    except (ValueError, UnicodeError):
        event = json.loads(b64decode(body, validate=True))
    if isinstance(event, list) and len(event) == 1:
        event = event[0]
    subject = event.get("subject") if isinstance(event, dict) else None
    if not isinstance(subject, str) or not subject.startswith(SUBJECT_PREFIX):
        raise ValueError("Event does not refer to the Bronze container.")
    if event.get("eventType") != "Microsoft.Storage.BlobCreated":
        raise ValueError("Expected a BlobCreated event.")
    blob_name = unquote(subject.removeprefix(SUBJECT_PREFIX), errors="strict")
    match = ARCHIVE_PATH.fullmatch(blob_name)
    if not match:
        raise ValueError("Event does not refer to a collector snapshot.")
    return blob_name, match


def parse_rows(snapshot: dict, source_time: str, ingestion_time: str, bronze_blob: str, digest: str):
    records = {}
    rejected = []
    conflicts = set()
    duplicate_rows = 0
    source_at = datetime.fromisoformat(source_time)
    for carpark in snapshot["carpark_data"]:
        for lot in carpark["carpark_info"]:
            if lot.get("lot_type") != "C":
                continue
            carpark_number = carpark["carpark_number"].strip().upper()
            raw_row = {
                "carpark_number": carpark_number,
                "update_datetime": carpark.get("update_datetime"),
                "total_lots": lot.get("total_lots"),
                "lots_available": lot.get("lots_available"),
            }
            try:
                event_time = utc_iso(raw_row["update_datetime"])
            except ValueError:
                rejected.append({"reason": "invalid_event_time", **raw_row})
                continue
            age = source_at - datetime.fromisoformat(event_time)
            if age < timedelta(0) or age > ROW_MAX_AGE:
                rejected.append({"reason": "event_time_outside_snapshot_window", **raw_row})
                continue
            try:
                total = int(str(raw_row["total_lots"]))
                available = int(str(raw_row["lots_available"]))
                if total <= 0 or not 0 <= available <= total:
                    raise ValueError
            except ValueError:
                rejected.append({"reason": "invalid_capacity_or_availability", **raw_row})
                continue

            event_data = [carpark_number, "C", event_time, total, available]
            event_id = sha256(json_bytes(event_data)).hexdigest()
            record = {
                "carpark_number": carpark_number,
                "lot_type": "C",
                "event_time_utc": event_time,
                "total_lots": total,
                "lots_available": available,
                "event_id": event_id,
                "source_time_utc": source_time,
                "ingested_at_utc": ingestion_time,
                "bronze_blob": bronze_blob,
                "source_sha256": digest,
            }
            previous = records.get(carpark_number)
            if previous is not None:
                duplicate_rows += 1
                if previous["event_time_utc"] == event_time and previous["event_id"] != event_id:
                    conflicts.add((carpark_number, event_time))
                    rejected.append({"reason": "conflicting_same_time_rows", **raw_row})
                    continue
                if previous["event_time_utc"] >= event_time:
                    continue
            records[carpark_number] = record

    for number, event_time in sorted(conflicts):
        if number in records and records[number]["event_time_utc"] == event_time:
            rejected.append({"reason": "conflicting_same_time_rows", **records.pop(number)})
    return records, rejected, duplicate_rows


def parse_auxiliary_lots(snapshot: dict, source_time: str) -> dict[str, dict[str, dict]]:
    """Extract validated Motorcycle ('Y') and Heavy Vehicle ('H') lot counts per carpark.

    Kept separate from parse_rows() so Silver/Gold/Feature Cache schemas remain 100% Car ('C') compatible.
    """
    aux: dict[str, dict[str, dict]] = {}
    source_at = datetime.fromisoformat(source_time)
    for carpark in snapshot.get("carpark_data", []):
        carpark_number = str(carpark.get("carpark_number", "")).strip().upper()
        if not carpark_number:
            continue
        try:
            event_time = utc_iso(carpark.get("update_datetime"))
        except ValueError:
            continue
        age = source_at - datetime.fromisoformat(event_time)
        if age < timedelta(0) or age > ROW_MAX_AGE:
            continue
        for lot in carpark.get("carpark_info", []):
            lt = str(lot.get("lot_type") or "").strip().upper()
            if lt not in AUX_LOT_TYPES:
                continue
            try:
                total = int(str(lot.get("total_lots")))
                available = int(str(lot.get("lots_available")))
                if total <= 0 or not 0 <= available <= total:
                    continue
            except ValueError:
                continue
            cp_entry = aux.setdefault(carpark_number, {})
            prev = cp_entry.get(lt)
            if prev is None or event_time >= prev["event_time_utc"]:
                cp_entry[lt] = {
                    "total_lots": total,
                    "lots_available": available,
                    "occupancy_rate": round(1.0 - (available / total), 6),
                    "event_time_utc": event_time,
                }
    return aux


def publish_lot_types(serving, aux_lots: dict[str, dict[str, dict]], source_time: str) -> str:
    """Publish compact latest Y/H lot counts sidecar for instant multi-vehicle switching."""
    if not aux_lots:
        return "skipped_empty"
    payload = json_bytes({
        "schema_version": 1,
        "source_time_utc": source_time,
        "carparks": aux_lots,
    })
    serving.get_blob_client(LOT_TYPES_BLOB).upload_blob(
        payload, overwrite=True, content_settings=JSON_SPEC,
    )
    return "published"


def write_immutable(container, name: str, payload: bytes) -> None:
    try:
        container.get_blob_client(name).upload_blob(
            payload, overwrite=False, content_settings=JSON_SPEC, validate_content=True,
        )
    except ResourceExistsError:
        existing = container.get_blob_client(name).download_blob().readall()
        if existing != payload:
            raise ValueError(f"Immutable blob has conflicting contents: {name}")


def record_order(record: dict) -> tuple[str, str, str]:
    return record["event_time_utc"], record["ingested_at_utc"], record["event_id"]


def publish_current(serving, records: dict, source_order: list[str]):
    pointer_blob = serving.get_blob_client(POINTER)
    for _ in range(4):
        try:
            download = pointer_blob.download_blob()
            pointer = json.loads(download.readall())
            etag = download.properties.etag
        except ResourceNotFoundError:
            pointer = None
            etag = None

        merged = {}
        if pointer:
            version = serving.get_blob_client(pointer["version_blob"]).download_blob().readall()
            if sha256(version).hexdigest() != pointer["version_sha256"]:
                raise ValueError("Published current-state version has an invalid checksum.")
            merged = json.loads(version)["carparks"]

        updated = 0
        for number, candidate in records.items():
            previous = merged.get(number)
            if previous is None or record_order(candidate) > record_order(previous):
                merged[number] = candidate
                updated += 1

        watermark = max(pointer["source_order"], source_order) if pointer else source_order
        if pointer and updated == 0 and watermark == pointer["source_order"]:
            return "unchanged", len(merged), 0

        state = json_bytes({"schema_version": 1, "source_order": watermark, "carparks": merged})
        state_hash = sha256(state).hexdigest()
        version_blob = f"current_availability/versions/{state_hash}.json"
        write_immutable(serving, version_blob, state)
        new_pointer = json_bytes({
            "schema_version": 1,
            "source_order": watermark,
            "source_time_utc": watermark[0],
            "version_blob": version_blob,
            "version_sha256": state_hash,
            "carparks": len(merged),
        })
        try:
            if etag is None:
                pointer_blob.upload_blob(new_pointer, overwrite=False, content_settings=JSON_SPEC)
            else:
                pointer_blob.upload_blob(
                    new_pointer, overwrite=True, etag=etag,
                    match_condition=MatchConditions.IfNotModified, content_settings=JSON_SPEC,
                )
        except (ResourceExistsError, ResourceModifiedError):
            continue
        return "published", len(merged), updated

    raise RuntimeError("Current-state pointer changed repeatedly; retry the queue message.")


def process(body, *, bronze, silver, quarantine, serving, now: datetime) -> dict:
    name, match = read_event(body)
    date, stamp, digest = match.groups()
    response = bronze.get_blob_client(name).download_blob(offset=0, length=MAX_BYTES + 1)
    raw = response.readall()
    if len(raw) > MAX_BYTES or sha256(raw).hexdigest() != digest:
        raise ValueError("Bronze payload has an unexpected size or checksum.")
    metadata = response.properties.metadata or {}
    if metadata.get("sha256") != digest:
        raise ValueError("Bronze metadata does not match its payload.")
    ingested = utc_iso(metadata["ingested_at_utc"])
    snapshot, = json.loads(raw)["items"]
    source_time = utc_iso(snapshot["timestamp"])
    source_sgt = datetime.fromisoformat(source_time).astimezone(SGT)
    if source_sgt.date().isoformat() != date or source_sgt.strftime("%Y%m%dT%H%M%S%f") != stamp:
        raise ValueError("Bronze snapshot time does not match its blob name.")
    metadata_source_time = utc_iso(metadata["source_timestamp_utc"])
    if metadata_source_time != source_time:
        raise ValueError("Bronze metadata has a different snapshot timestamp.")

    records, rejected, duplicates = parse_rows(snapshot, source_time, ingested, name, digest)
    envelope = {
        "schema_version": 1,
        "source_time_utc": source_time,
        "ingested_at_utc": ingested,
        "source_sha256": digest,
        "bronze_blob": name,
    }
    suffix = f"date_sgt={date}/{digest}.json"
    if rejected:
        write_immutable(quarantine, "availability_live/" + suffix, json_bytes({
            **envelope, "rejected": rejected,
        }))
    write_immutable(silver, "availability_events/" + suffix, json_bytes({
        **envelope, "records": list(records.values()),
        "rejected_rows": len(rejected), "duplicate_rows": duplicates,
    }))

    age = now - datetime.fromisoformat(source_time)
    publish_status, current_carparks, updated = "skipped_source_age", None, 0
    lot_types_status = "skipped_source_age"
    aux_cache_info: dict = {"aux_feature_cache_status": "skipped_source_age"}
    feature_cache_info: dict = {"feature_cache_status": "skipped_source_age"}
    if timedelta(0) <= age <= LIVE_MAX_AGE:
        if records:
            publish_status, current_carparks, updated = publish_current(
                serving, records, [source_time, ingested, digest],
            )
            aux_lots = parse_auxiliary_lots(snapshot, source_time)
            lot_types_status = publish_lot_types(serving, aux_lots, source_time)
            try:
                aux_cache_info = update_aux_feature_cache(serving, aux_lots, source_time)
            except Exception as exc:
                aux_cache_info = {"aux_feature_cache_status": f"error:{type(exc).__name__}"}
            feature_cache_info = update_feature_cache(serving, records, source_time)
        else:
            publish_status = "skipped_no_valid_records"
            lot_types_status = "skipped_no_valid_records"
            aux_cache_info = {"aux_feature_cache_status": "skipped_no_valid_records"}
            feature_cache_info = {"feature_cache_status": "skipped_no_valid_records"}

    return {
        **envelope,
        "valid_carparks": len(records),
        "rejected_rows": len(rejected),
        "duplicate_rows": duplicates,
        "publish_status": publish_status,
        "lot_types_status": lot_types_status,
        "current_carparks": current_carparks,
        "updated_carparks": updated,
        **aux_cache_info,
        **feature_cache_info,
    }
