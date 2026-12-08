"""Azure Functions Python v2 app for HDB Carpark Availability & Forecasting.

Functions:
- PollHdbAvailability (Timer, every 5 min): data.gov.sg -> Bronze ADLS Gen2
- ProcessHdbAvailability (Queue, triggered by Event Grid):
    Bronze -> Silver events, Quarantine, Serving current_availability,
    Rolling 169h Feature Cache, and automatic hourly Inference + Drift check
- Read-only HTTP API (/api/health, /api/carparks, /api/carparks/{id},
    /api/carparks/{id}/history, /api/carparks/{id}/forecast,
    /api/alternatives, /api/summary, /api/model-health)
- Protected Ops HTTP endpoints (/api/ops/infer-batch, /api/ops/evaluate-drift)
"""

from __future__ import annotations

import json
import logging
import os
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from hashlib import sha256
from urllib.request import Request, urlopen

import azure.functions as func
from azure.core.exceptions import ResourceExistsError, ResourceNotFoundError
from azure.identity import ManagedIdentityCredential
from azure.storage.blob import ContainerClient, ContentSettings

app = func.FunctionApp()
logger = logging.getLogger(__name__)

SOURCE_URL = "https://api.data.gov.sg/v1/transport/carpark-availability"
SGT = timezone(timedelta(hours=8))
MAX_BODY_BYTES = 8 * 1024 * 1024
FRESHNESS_LIMIT_SECONDS = 600
JSON_CONTENT = ContentSettings(content_type="application/json")


def _cors_headers(
    cache_max_age: int = 15,
    etag: str | None = None,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, str]:
    origin = os.environ.get("HDB_CORS_ORIGIN", "*")
    headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, x-functions-key, If-None-Match, Authorization, X-API-Key",
        "Access-Control-Expose-Headers": "ETag, X-Access-Expires-At, X-Access-Remaining-Seconds, Content-Disposition",
        "Cache-Control": f"public, max-age={cache_max_age}",
    }
    if etag:
        headers["ETag"] = etag
    if extra_headers:
        headers.update(extra_headers)
    return headers


def _etag_matches(if_none_match: str | None, current_etag: str) -> bool:
    """RFC 7232 weak ETag comparison for conditional GET (`304 Not Modified`)."""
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


def _json_response(
    payload: dict,
    status_code: int = 200,
    *,
    req: func.HttpRequest | None = None,
    cache_max_age: int = 15,
    extra_headers: dict[str, str] | None = None,
) -> func.HttpResponse:
    body = json.dumps(payload, allow_nan=False, separators=(",", ":"))
    etag = None
    if status_code == 200 and req is not None and req.method == "GET":
        etag = f'W/"{sha256(body.encode("utf-8")).hexdigest()[:16]}"'
        if _etag_matches(req.headers.get("If-None-Match"), etag):
            return func.HttpResponse(
                body=b"",
                status_code=304,
                headers=_cors_headers(cache_max_age=cache_max_age, etag=etag, extra_headers=extra_headers),
            )
    return func.HttpResponse(
        body=body,
        status_code=status_code,
        headers=_cors_headers(cache_max_age=cache_max_age, etag=etag, extra_headers=extra_headers),
    )


def _session_headers(session_info: dict) -> dict[str, str]:
    return {
        "X-Access-Expires-At": str(session_info.get("expires_at_utc", "")),
        "X-Access-Remaining-Seconds": str(session_info.get("remaining_seconds", 0)),
    }


def _require_session(req: func.HttpRequest):
    from bulk_auth import verify_access_token

    ok, info, status = verify_access_token(dict(req.headers))
    if not ok:
        return None, _json_response(info, status_code=status, cache_max_age=0)
    return info, None


def _require_admin(req: func.HttpRequest):
    from bulk_auth import verify_admin_token

    ok, info, status = verify_admin_token(dict(req.headers))
    if not ok:
        return None, _json_response(info, status_code=status, cache_max_age=0)
    return info, None


@lru_cache(maxsize=8)
def storage_container(name: str) -> ContainerClient:
    return ContainerClient(
        account_url=os.environ["HDB_BRONZE_ACCOUNT_URL"],
        container_name=name,
        credential=ManagedIdentityCredential(),
        connection_timeout=10,
        read_timeout=25,
        retry_total=2,
    )


def fetch_snapshot():
    request = Request(SOURCE_URL, headers={"Accept": "application/json"})
    requested_at = datetime.now(timezone.utc)
    with urlopen(request, timeout=35) as response:
        if response.status != 200:
            raise ValueError(f"Expected HTTP 200, received {response.status}.")
        raw = response.read(MAX_BODY_BYTES + 1)
    received_at = datetime.now(timezone.utc)

    if len(raw) > MAX_BODY_BYTES:
        raise ValueError("The API response exceeded the 8 MiB size limit.")
    payload = json.loads(raw)
    items = payload.get("items") if isinstance(payload, dict) else None
    if not isinstance(items, list) or len(items) != 1 or not isinstance(items[0], dict):
        raise ValueError("Expected exactly one snapshot object in the availability response.")

    snapshot = items[0]
    timestamp = snapshot.get("timestamp")
    if not isinstance(timestamp, str) or "T" not in timestamp:
        raise ValueError("The snapshot is missing an ISO 8601 timestamp.")
    source_at = datetime.fromisoformat(timestamp)
    if source_at.utcoffset() is None:
        source_at = source_at.replace(tzinfo=SGT)
    source_at_sgt = source_at.astimezone(SGT)
    source_at_utc = source_at.astimezone(timezone.utc)

    carparks = snapshot.get("carpark_data")
    if not isinstance(carparks, list) or not carparks:
        raise ValueError("The snapshot contains no carpark_data rows.")

    car_lot_carparks = set()
    for entry in carparks:
        if not isinstance(entry, dict):
            raise ValueError("Expected a JSON object for each carpark entry.")
        number = entry.get("carpark_number")
        lots = entry.get("carpark_info")
        if not isinstance(number, str) or not number.strip() or not isinstance(lots, list):
            raise ValueError("A carpark entry is missing its identifier or lot list.")
        if any(not isinstance(lot, dict) for lot in lots):
            raise ValueError("Expected a JSON object for each lot entry.")
        if any(lot.get("lot_type") == "C" for lot in lots):
            car_lot_carparks.add(number.strip())
    if not car_lot_carparks:
        raise ValueError("The snapshot contains no car lots (type C).")

    age = (received_at - source_at_utc).total_seconds()
    if age < 0:
        freshness = "future_timestamp"
    elif age > FRESHNESS_LIMIT_SECONDS:
        freshness = "stale"
    else:
        freshness = "fresh"

    summary = {
        "source_url": SOURCE_URL,
        "requested_at_utc": requested_at.isoformat(),
        "ingested_at_utc": received_at.isoformat(),
        "source_timestamp_utc": source_at_utc.isoformat(),
        "source_timestamp_sgt": source_at_sgt.isoformat(),
        "source_age_seconds": round(age, 3),
        "source_freshness": freshness,
        "freshness_limit_seconds": FRESHNESS_LIMIT_SECONDS,
        "carpark_records": len(carparks),
        "carparks_with_car_lots": len(car_lot_carparks),
        "bytes": len(raw),
        "sha256": sha256(raw).hexdigest(),
    }
    return raw, summary, source_at_sgt


@app.function_name(name="PollHdbAvailability")
@app.timer_trigger(arg_name="timer", schedule="0 */5 * * * *", use_monitor=True, run_on_startup=False)
def poll_hdb_availability(timer: func.TimerRequest, context: func.Context) -> None:
    raw, summary, source_at_sgt = fetch_snapshot()
    stamp = source_at_sgt.strftime("%Y%m%dT%H%M%S%f")
    digest = summary["sha256"]
    blob_name = (
        f"carpark_availability_live/date_sgt={source_at_sgt.date()}/"
        f"{stamp}_{digest}/snapshot.json"
    )
    blob = storage_container("bronze").get_blob_client(blob_name)
    metadata = {key: str(value) for key, value in summary.items()}
    metadata["archive_schema_version"] = "1"
    metadata["first_invocation_id"] = context.invocation_id
    try:
        blob.upload_blob(
            raw, overwrite=False, metadata=metadata, content_settings=JSON_CONTENT,
            validate_content=True,
        )
        status = "archived"
    except ResourceExistsError:
        existing = blob.get_blob_properties()
        if existing.size != len(raw) or (existing.metadata or {}).get("sha256") != digest:
            raise ValueError(f"Existing Bronze blob does not match this snapshot: {blob_name}")
        status = "duplicate"

    summary.update(
        status=status,
        invocation_id=context.invocation_id,
        past_due=timer.past_due,
        blob_name=blob_name,
    )

    # Refresh live LTA traffic speedbands, incidents & taxi availability on the same 5-min cadence
    # and archive one compact gzipped snapshot per SGT hour into Bronze for future Traffic-Aware ML (v4)
    try:
        from traffic_client import archive_hourly_traffic_snapshot, load_or_refresh_traffic

        traffic_doc = load_or_refresh_traffic(storage_container("serving"), refresh=True)
        if traffic_doc:
            summary["lta_sampled_links"] = traffic_doc.get("sampled_links", 0)
            summary["lta_incidents"] = traffic_doc.get("incidents_count", 0)
            summary["sg_taxis"] = traffic_doc.get("taxi_count_island", 0)
            arch = archive_hourly_traffic_snapshot(storage_container("bronze"), traffic_doc)
            summary["lta_archive_status"] = arch.get("status")
    except Exception as exc:
        logger.warning("LTA traffic refresh skipped: %s", exc)

    level = logging.INFO if summary["source_freshness"] == "fresh" else logging.WARNING
    logger.log(level, "HDB_SNAPSHOT %s", json.dumps(summary, allow_nan=False))


@app.function_name(name="ProcessHdbAvailability")
@app.queue_trigger(arg_name="message", queue_name="hdb-availability", connection="HdbQueue")
def process_hdb_availability(message: func.QueueMessage, context: func.Context) -> None:
    from availability_worker import process
    from api_handlers import handle_run_drift_check, handle_run_inference_batch

    serving = storage_container("serving")
    result = process(
        message.get_body(),
        bronze=storage_container("bronze"),
        silver=storage_container("silver"),
        quarantine=storage_container("quarantine"),
        serving=serving,
        now=datetime.now(timezone.utc),
    )

    # Automatically issue hourly inference + update drift report once per new SGT hour
    input_slot_sgt = result.get("input_slot_sgt")
    if input_slot_sgt and result.get("feature_cache_status") == "updated":
        try:
            slot_tag = datetime.fromisoformat(input_slot_sgt).strftime("%Y%m%dT%H")
            slot_blob = f"forecasts/slots/slot={slot_tag}.json"
            if not serving.get_blob_client(slot_blob).exists():
                models = storage_container("models")
                inf_res = handle_run_inference_batch(serving, models)
                drift_res = handle_run_drift_check(serving, models)
                result["hourly_inference"] = inf_res
                result["drift_retrain_recommended"] = drift_res.get("retrain_recommended")
        except Exception as exc:
            logger.warning("Hourly auto-inference/drift skipped: %s", exc)
            result["hourly_inference_error"] = str(exc)

    result["invocation_id"] = context.invocation_id
    result["dequeue_count"] = message.dequeue_count
    logger.info("HDB_PROCESS %s", json.dumps(result, allow_nan=False))


# ---------------------------------------------------------------------------
# Read-only public HTTP API (Python v2)
# ---------------------------------------------------------------------------


@app.route(route="health", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_health(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    from api_handlers import handle_health

    return _json_response(
        handle_health(storage_container("serving"), storage_container("models")),
        req=req,
        cache_max_age=10,
    )


# ---------------------------------------------------------------------------
# Account Registration, Login & 12-Hour Session Bulk Access Endpoints
# ---------------------------------------------------------------------------


@app.route(route="auth/register", methods=["POST", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_auth_register(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    from bulk_auth import register_user

    try:
        payload = req.get_json()
    except ValueError:
        return _json_response({"error": "invalid_json", "message": "Body JSON tidak valid."}, status_code=400, cache_max_age=0)
    status, body = register_user(storage_container("serving"), payload)
    extra = _session_headers(body) if status == 201 else None
    return _json_response(body, status_code=status, cache_max_age=0, extra_headers=extra)


@app.route(route="auth/login", methods=["POST", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_auth_login(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    from bulk_auth import login_user

    try:
        payload = req.get_json()
    except ValueError:
        return _json_response({"error": "invalid_json", "message": "Body JSON tidak valid."}, status_code=400, cache_max_age=0)
    status, body = login_user(storage_container("serving"), payload)
    extra = _session_headers(body) if status == 200 else None
    return _json_response(body, status_code=status, cache_max_age=0, extra_headers=extra)


@app.route(route="auth/status", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_auth_status(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    return _json_response(session, status_code=200, cache_max_age=0, extra_headers=_session_headers(session))


@app.route(route="bulk/export", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_bulk_export(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from bulk_auth import build_bulk_export

    fmt = (req.params.get("format") or "json").strip().lower()
    if fmt not in ("json", "csv"):
        return _json_response({"error": "invalid_format", "message": "Gunakan format=json atau format=csv."}, status_code=400, cache_max_age=0)
    raw, content_type, filename = build_bulk_export(storage_container("serving"), fmt=fmt)
    headers = _cors_headers(
        cache_max_age=0,
        extra_headers={
            **_session_headers(session),
            "Content-Type": content_type,
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )
    return func.HttpResponse(body=raw, status_code=200, headers=headers)


@app.route(route="console/users", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_admin_users(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_admin(req)
    if err is not None:
        return err
    from bulk_auth import list_registered_users

    return _json_response(
        list_registered_users(storage_container("serving")),
        status_code=200,
        cache_max_age=0,
        extra_headers=_session_headers(session),
    )


@app.route(route="console/ops/infer-batch", methods=["POST", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_admin_infer_batch(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_admin(req)
    if err is not None:
        return err
    from api_handlers import handle_run_inference_batch

    try:
        res = handle_run_inference_batch(storage_container("serving"), storage_container("models"))
        return _json_response(res, status_code=200, cache_max_age=0, extra_headers=_session_headers(session))
    except Exception as exc:
        logger.exception("Admin batch inference failed")
        return _json_response({"error": "inference_failed", "detail": str(exc)}, status_code=500, cache_max_age=0)


@app.route(route="console/ops/evaluate-drift", methods=["POST", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_admin_evaluate_drift(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_admin(req)
    if err is not None:
        return err
    from api_handlers import handle_run_drift_check

    try:
        res = handle_run_drift_check(storage_container("serving"), storage_container("models"))
        return _json_response(res, status_code=200, cache_max_age=0, extra_headers=_session_headers(session))
    except Exception as exc:
        logger.exception("Admin drift evaluation failed")
        return _json_response({"error": "drift_check_failed", "detail": str(exc)}, status_code=500, cache_max_age=0)


@app.route(route="carparks", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_carparks(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    from api_handlers import handle_list_carparks
    from bulk_auth import project_public_map_carparks, verify_access_token

    headers_dict = dict(req.headers)
    ok, info, status = verify_access_token(headers_dict)
    # If the caller sent a token that is invalid/expired, return 401 immediately
    if not ok and info.get("error") != "missing_token":
        return _json_response(info, status_code=status, cache_max_age=0)

    try:
        full_body = handle_list_carparks(storage_container("serving"), dict(req.params))
    except ValueError as exc:
        return _json_response({"error": "invalid_query_parameter", "detail": str(exc)}, status_code=400)

    if ok:
        full_body["access_tier"] = "authenticated_12h"
        return _json_response(full_body, req=req, cache_max_age=20, extra_headers=_session_headers(info))

    return _json_response(project_public_map_carparks(full_body), req=req, cache_max_age=20)


@app.route(route="carparks/{carpark_id}", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_carpark_detail(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from api_handlers import handle_carpark_detail

    status, body = handle_carpark_detail(storage_container("serving"), req.route_params.get("carpark_id", ""))
    return _json_response(body, status_code=status, req=req, cache_max_age=15, extra_headers=_session_headers(session))


@app.route(route="carparks/{carpark_id}/history", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_carpark_history(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from api_handlers import handle_carpark_history

    try:
        hours = int(req.params.get("hours", "48"))
    except ValueError:
        return _json_response({"error": "invalid_hours"}, status_code=400)
    status, body = handle_carpark_history(
        storage_container("serving"),
        req.route_params.get("carpark_id", ""),
        hours=hours,
        lot_type=req.params.get("lot_type", "C"),
    )
    return _json_response(body, status_code=status, req=req, cache_max_age=60, extra_headers=_session_headers(session))


@app.route(route="carparks/{carpark_id}/forecast", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_carpark_forecast(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from api_handlers import handle_carpark_forecast

    status, body = handle_carpark_forecast(
        storage_container("serving"),
        storage_container("models"),
        req.route_params.get("carpark_id", ""),
    )
    return _json_response(body, status_code=status, req=req, cache_max_age=20, extra_headers=_session_headers(session))


@app.route(route="alternatives", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_alternatives(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from api_handlers import handle_alternatives

    try:
        status, body = handle_alternatives(storage_container("serving"), dict(req.params))
    except ValueError as exc:
        return _json_response({"error": "invalid_parameter", "detail": str(exc)}, status_code=400)
    return _json_response(body, status_code=status, req=req, cache_max_age=20, extra_headers=_session_headers(session))


@app.route(route="summary", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_summary(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from api_handlers import handle_summary

    return _json_response(
        handle_summary(storage_container("serving"), storage_container("gold")),
        req=req,
        cache_max_age=60,
        extra_headers=_session_headers(session),
    )


@app.route(route="model-health", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_model_health(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from api_handlers import handle_model_health

    try:
        return _json_response(
            handle_model_health(storage_container("serving"), storage_container("models")),
            req=req,
            cache_max_age=30,
            extra_headers=_session_headers(session),
        )
    except ResourceNotFoundError as exc:
        return _json_response({"error": "model_not_found", "detail": str(exc)}, status_code=404)


@app.route(route="traffic", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_traffic(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from urban_analytics import handle_traffic_live

    return _json_response(
        handle_traffic_live(storage_container("serving")),
        req=req,
        cache_max_age=60,
        extra_headers=_session_headers(session),
    )


@app.route(route="urban-analytics", methods=["GET", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_urban_analytics(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    session, err = _require_session(req)
    if err is not None:
        return err
    from urban_analytics import handle_urban_analytics

    return _json_response(
        handle_urban_analytics(storage_container("serving")),
        req=req,
        cache_max_age=120,
        extra_headers=_session_headers(session),
    )


@app.route(route="telegram/webhook", methods=["POST", "OPTIONS"], auth_level=func.AuthLevel.ANONYMOUS)
def http_telegram_webhook(req: func.HttpRequest) -> func.HttpResponse:
    if req.method == "OPTIONS":
        return func.HttpResponse(status_code=204, headers=_cors_headers())
    from telegram_bot import handle_telegram_webhook

    try:
        payload = req.get_json()
    except ValueError:
        return _json_response({"ok": False, "error": "invalid_json"}, status_code=400)
    status, body = handle_telegram_webhook(
        storage_container("serving"),
        payload,
        headers=dict(req.headers),
    )
    return _json_response(body, status_code=status, cache_max_age=0)


# ---------------------------------------------------------------------------
# Protected Operations HTTP endpoints (Function-key auth for ADF / Admin)
# ---------------------------------------------------------------------------


@app.route(route="ops/infer-batch", methods=["POST"], auth_level=func.AuthLevel.FUNCTION)
def http_ops_infer_batch(req: func.HttpRequest) -> func.HttpResponse:
    from api_handlers import handle_run_inference_batch

    try:
        res = handle_run_inference_batch(storage_container("serving"), storage_container("models"))
        return _json_response(res)
    except Exception as exc:
        logger.exception("Batch inference failed")
        return _json_response({"error": "inference_failed", "detail": str(exc)}, status_code=500)


@app.route(route="ops/evaluate-drift", methods=["POST"], auth_level=func.AuthLevel.FUNCTION)
def http_ops_evaluate_drift(req: func.HttpRequest) -> func.HttpResponse:
    from api_handlers import handle_run_drift_check

    try:
        res = handle_run_drift_check(storage_container("serving"), storage_container("models"))
        return _json_response(res)
    except Exception as exc:
        logger.exception("Drift evaluation failed")
        return _json_response({"error": "drift_check_failed", "detail": str(exc)}, status_code=500)
