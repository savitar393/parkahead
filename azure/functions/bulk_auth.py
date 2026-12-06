"""Serverless account registration, login, and 12-hour session token auth for ParkAhead.

Stores user accounts (PBKDF2-HMAC-SHA256 password hashes) as lightweight JSON blobs
in ADLS Gen2 (`serving/auth/users/<sha256(email)>.json`) so no paid SQL/Cosmos DB is required.
Every register or login issues an HMAC-SHA256 signed session token valid for at most
12 hours (43,200 seconds). Once expired, users simply log in again with their email
and password to obtain a fresh 12-hour session without re-registering.
"""

from __future__ import annotations

import base64
import csv
import hashlib
import hmac
import io
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

try:
    from azure.core.exceptions import ResourceExistsError, ResourceNotFoundError
    from azure.storage.blob import ContentSettings
except ImportError:  # Pure-Python unit test fallback without Azure SDK
    class ResourceExistsError(Exception):  # type: ignore[no-redef]
        pass

    class ResourceNotFoundError(Exception):  # type: ignore[no-redef]
        pass

    class ContentSettings:  # type: ignore[no-redef]
        def __init__(self, content_type: str = "application/json") -> None:
            self.content_type = content_type


SESSION_TTL_SECONDS = 12 * 3600  # Strict 12-hour maximum session duration
PBKDF2_ITERATIONS = 120_000
USERS_PREFIX = "auth/users/"
JSON_CONTENT = ContentSettings(content_type="application/json")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
DEFAULT_DEV_SECRET = "parkahead-local-dev-secret-change-in-production"
DEFAULT_ADMIN_EMAIL = "admin@parkahead.sg"
DEFAULT_ADMIN_NAME = "ParkAhead Admin"
DEFAULT_ADMIN_ORG = "ParkAhead MLOps"
DEFAULT_ADMIN_PURPOSE = "MLOps & System Administration"


def _admin_emails() -> set[str]:
    raw = os.environ.get("HDB_ADMIN_EMAILS", DEFAULT_ADMIN_EMAIL)
    emails = {_normalize_email(e) for e in raw.split(",") if _normalize_email(e)}
    emails.add(DEFAULT_ADMIN_EMAIL)
    return emails


def _default_admin_password() -> str:
    return os.environ.get("HDB_ADMIN_PASSWORD", "").strip() or "AdminParkAhead2026!"


def _seeded_admin_doc() -> dict[str, Any]:
    return {
        "name": DEFAULT_ADMIN_NAME,
        "email": DEFAULT_ADMIN_EMAIL,
        "role": "admin",
        "organization": DEFAULT_ADMIN_ORG,
        "purpose": DEFAULT_ADMIN_PURPOSE,
        "created_at_utc": "2026-12-01T00:00:00+00:00",
    }

PUBLIC_MAP_ITEM_FIELDS = (
    "carpark_number",
    "address",
    "lat",
    "lon",
    "car_park_type",
    "total_lots",
    "lots_available",
    "occupancy_rate",
    "event_time_utc",
    "data_quality_flag",
    "data_quality_detail",
)


def _signing_secret() -> bytes:
    secret = os.environ.get("HDB_ACCESS_TOKEN_SECRET", "").strip()
    return (secret or DEFAULT_DEV_SECRET).encode("utf-8")


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def _normalize_email(email: Any) -> str:
    return str(email or "").strip().lower()


def _user_blob_name(email_norm: str) -> str:
    digest = hashlib.sha256(email_norm.encode("utf-8")).hexdigest()
    return f"{USERS_PREFIX}{digest}.json"


def hash_password(password: str, *, salt_hex: str | None = None) -> str:
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, iter_str, salt_hex, expected_hex = stored_hash.split("$", 3)
        if algo != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        salt = bytes.fromhex(salt_hex)
        dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(dk.hex(), expected_hex)
    except Exception:
        return False


def issue_session_token(
    user_doc: dict[str, Any],
    *,
    now_ts: float | None = None,
) -> dict[str, Any]:
    now_int = int(now_ts if now_ts is not None else datetime.now(timezone.utc).timestamp())
    exp_int = now_int + SESSION_TTL_SECONDS
    jti = secrets.token_hex(12)
    role = "admin" if (user_doc.get("role") == "admin" or _normalize_email(user_doc.get("email")) in _admin_emails()) else "user"
    payload = {
        "jti": jti,
        "sub": user_doc["email"],
        "name": user_doc["name"],
        "role": role,
        "org": user_doc.get("organization", ""),
        "purpose": user_doc.get("purpose", ""),
        "iat": now_int,
        "exp": exp_int,
    }
    payload_bytes = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    payload_b64 = _b64url_encode(payload_bytes)
    sig = hmac.new(_signing_secret(), payload_b64.encode("ascii"), hashlib.sha256).digest()
    token = f"{payload_b64}.{_b64url_encode(sig)}"

    issued_iso = datetime.fromtimestamp(now_int, tz=timezone.utc).isoformat()
    expires_iso = datetime.fromtimestamp(exp_int, tz=timezone.utc).isoformat()
    return {
        "token": token,
        "token_type": "Bearer",
        "jti": jti,
        "issued_at_utc": issued_iso,
        "expires_at_utc": expires_iso,
        "ttl_seconds": SESSION_TTL_SECONDS,
        "remaining_seconds": SESSION_TTL_SECONDS,
        "user": {
            "name": user_doc["name"],
            "email": user_doc["email"],
            "role": role,
            "organization": user_doc.get("organization", ""),
            "purpose": user_doc.get("purpose", ""),
        },
    }


def _extract_raw_token(headers: dict[str, str] | None) -> str | None:
    if not headers:
        return None
    lowered = {str(k).lower(): str(v) for k, v in headers.items() if v is not None}
    auth = lowered.get("authorization", "").strip()
    if auth.lower().startswith("bearer "):
        tok = auth[7:].strip()
        if tok:
            return tok
    api_key = lowered.get("x-api-key", "").strip()
    return api_key or None


def verify_access_token(
    headers: dict[str, str] | None,
    *,
    now_ts: float | None = None,
) -> tuple[bool, dict[str, Any], int]:
    token = _extract_raw_token(headers)
    if not token:
        return (
            False,
            {
                "error": "missing_token",
                "message": "Akses fitur ini memerlukan login (sesi maksimal 12 jam). Silakan masuk atau daftar terlebih dahulu.",
            },
            401,
        )

    parts = token.split(".")
    if len(parts) != 2:
        return (
            False,
            {"error": "invalid_token", "message": "Format token tidak valid."},
            401,
        )

    payload_b64, sig_b64 = parts
    expected_sig = _b64url_encode(
        hmac.new(_signing_secret(), payload_b64.encode("ascii"), hashlib.sha256).digest()
    )
    if not hmac.compare_digest(sig_b64, expected_sig):
        return (
            False,
            {"error": "invalid_token", "message": "Tanda tangan token tidak valid."},
            401,
        )

    try:
        payload = json.loads(_b64url_decode(payload_b64).decode("utf-8"))
        iat = int(payload["iat"])
        exp = int(payload["exp"])
    except Exception:
        return (
            False,
            {"error": "invalid_token", "message": "Payload token rusak."},
            401,
        )

    if exp <= iat or (exp - iat) > SESSION_TTL_SECONDS:
        return (
            False,
            {"error": "invalid_token", "message": "Durasi token melebihi batas maksimal 12 jam."},
            401,
        )

    now_int = int(now_ts if now_ts is not None else datetime.now(timezone.utc).timestamp())
    if now_int >= exp:
        return (
            False,
            {
                "error": "token_expired",
                "message": "Sesi akses 12 jam Anda telah berakhir. Silakan login ulang dengan email & password terdaftar.",
                "expired_at_utc": datetime.fromtimestamp(exp, tz=timezone.utc).isoformat(),
            },
            401,
        )

    remaining = max(0, exp - now_int)
    return (
        True,
        {
            "valid": True,
            "jti": payload.get("jti"),
            "issued_at_utc": datetime.fromtimestamp(iat, tz=timezone.utc).isoformat(),
            "expires_at_utc": datetime.fromtimestamp(exp, tz=timezone.utc).isoformat(),
            "ttl_seconds": SESSION_TTL_SECONDS,
            "remaining_seconds": remaining,
            "user": {
                "name": payload.get("name", ""),
                "email": payload.get("sub", ""),
                "role": payload.get("role", "user"),
                "organization": payload.get("org", ""),
                "purpose": payload.get("purpose", ""),
            },
        },
        200,
    )


def verify_admin_token(
    headers: dict[str, str] | None,
    *,
    now_ts: float | None = None,
) -> tuple[bool, dict[str, Any], int]:
    ok, info, status = verify_access_token(headers, now_ts=now_ts)
    if not ok:
        return False, info, status
    if (info.get("user") or {}).get("role") != "admin":
        return (
            False,
            {
                "error": "admin_required",
                "message": "Akses ditolak. Endpoint ini khusus untuk akun Admin MLOps.",
            },
            403,
        )
    return True, info, 200


def register_user(
    serving: ContainerClient,
    payload: dict[str, Any],
    *,
    now_ts: float | None = None,
) -> tuple[int, dict[str, Any]]:
    if not isinstance(payload, dict):
        return 400, {"error": "invalid_payload", "message": "Body JSON tidak valid."}

    name = str(payload.get("name") or "").strip()
    email = _normalize_email(payload.get("email"))
    password = str(payload.get("password") or "")
    organization = str(payload.get("organization") or "").strip()[:120]
    purpose = str(payload.get("purpose") or "").strip()[:240]

    if len(name) < 2 or len(name) > 80:
        return 400, {"error": "invalid_name", "message": "Nama harus 2–80 karakter."}
    if not EMAIL_RE.match(email) or len(email) > 160:
        return 400, {"error": "invalid_email", "message": "Format email tidak valid."}
    if len(password) < 6 or len(password) > 128:
        return 400, {"error": "invalid_password", "message": "Password minimal 6 karakter."}

    now_dt = datetime.fromtimestamp(
        now_ts if now_ts is not None else datetime.now(timezone.utc).timestamp(),
        tz=timezone.utc,
    )
    user_doc = {
        "name": name,
        "email": email,
        "role": "admin" if email in _admin_emails() else "user",
        "organization": organization,
        "purpose": purpose,
        "password_hash": hash_password(password),
        "created_at_utc": now_dt.isoformat(),
    }
    blob_client = serving.get_blob_client(_user_blob_name(email))
    raw_bytes = json.dumps(user_doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        blob_client.upload_blob(raw_bytes, overwrite=False, content_settings=JSON_CONTENT)
    except ResourceExistsError:
        return (
            409,
            {
                "error": "email_already_registered",
                "message": "Email ini sudah terdaftar. Silakan langsung login untuk memulai sesi 12 jam baru.",
            },
        )

    session = issue_session_token(user_doc, now_ts=now_dt.timestamp())
    return 201, {
        "status": "registered",
        "message": "Pendaftaran berhasil. Sesi akses penuh 12 jam telah aktif.",
        **session,
    }


def login_user(
    serving: ContainerClient,
    payload: dict[str, Any],
    *,
    now_ts: float | None = None,
) -> tuple[int, dict[str, Any]]:
    if not isinstance(payload, dict):
        return 400, {"error": "invalid_payload", "message": "Body JSON tidak valid."}

    email = _normalize_email(payload.get("email"))
    password = str(payload.get("password") or "")
    if not email or not password:
        return 400, {"error": "missing_credentials", "message": "Email dan password wajib diisi."}

    blob_client = serving.get_blob_client(_user_blob_name(email))
    try:
        raw = blob_client.download_blob().readall()
        user_doc = json.loads(raw)
    except ResourceNotFoundError:
        if email == DEFAULT_ADMIN_EMAIL and hmac.compare_digest(password, _default_admin_password()):
            admin_doc = _seeded_admin_doc()
            session = issue_session_token(admin_doc, now_ts=now_ts)
            return 200, {
                "status": "authenticated",
                "message": "Login Admin berhasil. Sesi akses MLOps 12 jam telah aktif.",
                **session,
            }
        return 401, {"error": "invalid_credentials", "message": "Email atau password salah."}

    if not verify_password(password, str(user_doc.get("password_hash") or "")):
        return 401, {"error": "invalid_credentials", "message": "Email atau password salah."}

    session = issue_session_token(user_doc, now_ts=now_ts)
    return 200, {
        "status": "authenticated",
        "message": "Login berhasil. Sesi akses penuh 12 jam telah aktif.",
        **session,
    }


def list_registered_users(serving: ContainerClient) -> dict[str, Any]:
    """Return sanitized user directory (excluding password hashes) for Admin MLOps panel."""
    users_by_email: dict[str, dict[str, Any]] = {
        DEFAULT_ADMIN_EMAIL: _seeded_admin_doc(),
    }
    list_fn = getattr(serving, "list_blobs", None)
    if callable(list_fn):
        for blob in list_fn(name_starts_with=USERS_PREFIX):
            blob_name = getattr(blob, "name", "")
            if not blob_name.endswith(".json"):
                continue
            try:
                raw = serving.get_blob_client(blob_name).download_blob().readall()
                doc = json.loads(raw)
                email = _normalize_email(doc.get("email"))
                if not email:
                    continue
                users_by_email[email] = {
                    "name": doc.get("name", ""),
                    "email": email,
                    "role": "admin" if (doc.get("role") == "admin" or email in _admin_emails()) else "user",
                    "organization": doc.get("organization", ""),
                    "purpose": doc.get("purpose", ""),
                    "created_at_utc": doc.get("created_at_utc"),
                }
            except Exception:
                continue
    users = sorted(
        users_by_email.values(),
        key=lambda u: (0 if u.get("role") == "admin" else 1, str(u.get("created_at_utc") or "")),
    )
    return {
        "total_users": len(users),
        "admin_count": sum(1 for u in users if u.get("role") == "admin"),
        "users": users,
    }


def project_public_map_carparks(body: dict[str, Any]) -> dict[str, Any]:
    """Strip forecast & heavy detail fields for unauthenticated public map classification view."""
    public_items: list[dict[str, Any]] = []
    for item in body.get("items") or []:
        slim = {field: item.get(field) for field in PUBLIC_MAP_ITEM_FIELDS}
        slim["forecast"] = None
        slim["lots_by_type"] = None
        public_items.append(slim)
    return {
        "access_tier": "public_map",
        "source_time_utc": body.get("source_time_utc"),
        "forecast_meta": None,
        "total": body.get("total", len(public_items)),
        "offset": body.get("offset", 0),
        "limit": body.get("limit", len(public_items)),
        "items": public_items,
    }


def build_bulk_export(
    serving: ContainerClient,
    *,
    fmt: str = "json",
) -> tuple[bytes, str, str]:
    """Generate full-island bulk dataset export (JSON or CSV) for authenticated 12h sessions."""
    from api_handlers import handle_list_carparks

    data = handle_list_carparks(serving, {"limit": "2500", "sort": "available_desc"})
    items = data.get("items") or []
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    fmt_norm = (fmt or "json").strip().lower()

    if fmt_norm == "csv":
        buf = io.StringIO()
        fieldnames = [
            "carpark_number",
            "address",
            "lat",
            "lon",
            "car_park_type",
            "type_of_parking_system",
            "free_parking",
            "night_parking",
            "car_park_decks",
            "gantry_height",
            "total_lots",
            "lots_available",
            "occupancy_rate",
            "data_quality_flag",
            "event_time_utc",
            "pred_1h_occ_rate",
            "pred_1h_avail_lots",
            "pred_2h_occ_rate",
            "pred_3h_occ_rate",
        ]
        writer = csv.DictWriter(buf, fieldnames=fieldnames)
        writer.writeheader()
        for cp in items:
            fc = cp.get("forecast") or {}
            horizons = fc.get("horizons") or {}
            h1 = horizons.get("1h") or {}
            h2 = horizons.get("2h") or {}
            h3 = horizons.get("3h") or {}
            writer.writerow({
                "carpark_number": cp.get("carpark_number"),
                "address": cp.get("address"),
                "lat": cp.get("lat"),
                "lon": cp.get("lon"),
                "car_park_type": cp.get("car_park_type"),
                "type_of_parking_system": cp.get("type_of_parking_system"),
                "free_parking": cp.get("free_parking"),
                "night_parking": cp.get("night_parking"),
                "car_park_decks": cp.get("car_park_decks"),
                "gantry_height": cp.get("gantry_height"),
                "total_lots": cp.get("total_lots"),
                "lots_available": cp.get("lots_available"),
                "occupancy_rate": cp.get("occupancy_rate"),
                "data_quality_flag": cp.get("data_quality_flag"),
                "event_time_utc": cp.get("event_time_utc"),
                "pred_1h_occ_rate": h1.get("predicted_occupancy_rate", fc.get("predicted_occupancy_rate")),
                "pred_1h_avail_lots": h1.get("estimated_available_lots", fc.get("estimated_available_lots")),
                "pred_2h_occ_rate": h2.get("predicted_occupancy_rate"),
                "pred_3h_occ_rate": h3.get("predicted_occupancy_rate"),
            })
        return (
            buf.getvalue().encode("utf-8"),
            "text/csv; charset=utf-8",
            f"parkahead-bulk-{stamp}.csv",
        )

    export_doc = {
        "exported_at_utc": datetime.now(timezone.utc).isoformat(),
        "source_time_utc": data.get("source_time_utc"),
        "forecast_meta": data.get("forecast_meta"),
        "total_carparks": len(items),
        "items": items,
    }
    raw = json.dumps(export_doc, allow_nan=False, separators=(",", ":")).encode("utf-8")
    return raw, "application/json; charset=utf-8", f"parkahead-bulk-{stamp}.json"
