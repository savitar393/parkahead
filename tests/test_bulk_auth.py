"""Unit tests for serverless Register + Login + 12-hour session token auth & bulk export."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FUNCTIONS_DIR = ROOT / "azure" / "functions"
if str(FUNCTIONS_DIR) not in sys.path:
    sys.path.insert(0, str(FUNCTIONS_DIR))

from bulk_auth import (  # noqa: E402
    DEFAULT_ADMIN_EMAIL,
    ResourceExistsError,
    ResourceNotFoundError,
    SESSION_TTL_SECONDS,
    build_bulk_export,
    list_registered_users,
    login_user,
    project_public_map_carparks,
    register_user,
    verify_access_token,
    verify_admin_token,
)


class _FakeBlob:
    def __init__(self, store: dict[str, bytes], name: str) -> None:
        self._store = store
        self._name = name

    def upload_blob(self, data: bytes | str, overwrite: bool = False, **_kwargs) -> None:
        if not overwrite and self._name in self._store:
            raise ResourceExistsError(f"Blob already exists: {self._name}")
        self._store[self._name] = data.encode("utf-8") if isinstance(data, str) else bytes(data)

    def download_blob(self):
        if self._name not in self._store:
            raise ResourceNotFoundError(f"Blob not found: {self._name}")
        raw = self._store[self._name]

        class _Downloader:
            def readall(self) -> bytes:
                return raw

        return _Downloader()


class _FakeContainer:
    container_name = "serving"

    def __init__(self, initial: dict[str, bytes] | None = None) -> None:
        self.store: dict[str, bytes] = dict(initial or {})

    def get_blob_client(self, name: str) -> _FakeBlob:
        return _FakeBlob(self.store, name)

    def list_blobs(self, name_starts_with: str = ""):
        class _BlobRef:
            def __init__(self, name: str) -> None:
                self.name = name

        return [_BlobRef(k) for k in sorted(self.store) if k.startswith(name_starts_with)]


def test_register_login_and_12h_session_expiry_then_relogin():
    container = _FakeContainer()
    t0 = 1_765_000_000.0

    # 1. Register new account -> 201 + 12-hour token
    status, reg = register_user(
        container,
        {
            "name": "Lois Ryannareta",
            "email": "Lois@Example.com",
            "password": "secret-password",
            "organization": "UNS",
            "purpose": "Penelitian parkir",
        },
        now_ts=t0,
    )
    assert status == 201
    assert reg["ttl_seconds"] == SESSION_TTL_SECONDS == 12 * 3600
    token = reg["token"]

    # 2. Duplicate registration with same email -> 409
    dup_status, dup_body = register_user(
        container,
        {"name": "Lois", "email": "lois@example.com", "password": "secret-password"},
        now_ts=t0 + 5,
    )
    assert dup_status == 409
    assert dup_body["error"] == "email_already_registered"

    # 3. Token valid within 12 hours (11h 59m 59s later)
    ok, info, code = verify_access_token(
        {"Authorization": f"Bearer {token}"},
        now_ts=t0 + SESSION_TTL_SECONDS - 1,
    )
    assert ok is True
    assert code == 200
    assert info["remaining_seconds"] == 1
    assert info["user"]["email"] == "lois@example.com"

    # 4. Token expires strictly at 12 hours -> 401 token_expired
    ok_exp, exp_body, exp_code = verify_access_token(
        {"Authorization": f"Bearer {token}"},
        now_ts=t0 + SESSION_TTL_SECONDS,
    )
    assert ok_exp is False
    assert exp_code == 401
    assert exp_body["error"] == "token_expired"

    # 5. Wrong password rejected -> 401
    bad_status, _ = login_user(
        container,
        {"email": "lois@example.com", "password": "wrong-password"},
        now_ts=t0 + SESSION_TTL_SECONDS + 10,
    )
    assert bad_status == 401

    # 6. Re-login with same account after 12h expiry -> fresh 12-hour session without re-registering
    re_status, re_body = login_user(
        container,
        {"email": "lois@example.com", "password": "secret-password"},
        now_ts=t0 + SESSION_TTL_SECONDS + 60,
    )
    assert re_status == 200
    assert re_body["token"] != token
    ok_new, info_new, code_new = verify_access_token(
        {"X-API-Key": re_body["token"]},
        now_ts=t0 + SESSION_TTL_SECONDS + 120,
    )
    assert ok_new is True
    assert code_new == 200
    assert info_new["remaining_seconds"] == SESSION_TTL_SECONDS - 60


def test_tampered_and_missing_tokens_rejected():
    ok_missing, body_missing, code_missing = verify_access_token({})
    assert ok_missing is False
    assert code_missing == 401
    assert body_missing["error"] == "missing_token"

    ok_bad, body_bad, code_bad = verify_access_token({"Authorization": "Bearer fake.signature"})
    assert ok_bad is False
    assert code_bad == 401
    assert body_bad["error"] == "invalid_token"


def test_project_public_map_strips_forecasts():
    full = {
        "source_time_utc": "2026-12-04T09:00:00+00:00",
        "forecast_meta": {"model_type": "LightGBM", "supported_horizons_hours": [1, 2, 3]},
        "total": 1,
        "offset": 0,
        "limit": 2500,
        "items": [
            {
                "carpark_number": "HE12",
                "address": "BLK 12",
                "lat": 1.35,
                "lon": 103.82,
                "car_park_type": "MULTI-STOREY CAR PARK",
                "total_lots": 200,
                "lots_available": 80,
                "occupancy_rate": 0.6,
                "event_time_utc": "2026-12-04T08:59:00+00:00",
                "data_quality_flag": "ok",
                "data_quality_detail": None,
                "forecast": {"predicted_occupancy_rate": 0.65, "estimated_available_lots": 70},
                "lots_by_type": {"Y": {"total_lots": 50, "lots_available": 20}},
            }
        ],
    }
    slim = project_public_map_carparks(full)
    assert slim["access_tier"] == "public_map"
    assert slim["forecast_meta"] is None
    assert slim["items"][0]["carpark_number"] == "HE12"
    assert slim["items"][0]["lots_available"] == 80
    assert slim["items"][0]["forecast"] is None
    assert slim["items"][0]["lots_by_type"] is None


def test_build_bulk_export_json_and_csv():
    from api_handlers import clear_caches

    clear_caches()
    state_blob = "current_availability/state_test.json"
    pointer_doc = {
        "source_time_utc": "2026-12-04T09:00:00+00:00",
        "version_blob": state_blob,
        "carparks": 1,
    }
    state_doc = {
        "carparks": {
            "HE12": {
                "total_lots": 200,
                "lots_available": 80,
                "event_time_utc": "2026-12-04T08:59:00+00:00",
            }
        },
    }
    catalog_doc = {
        "carparks": {
            "HE12": {
                "address": "BLK 12 TEST",
                "lat": 1.35,
                "lon": 103.82,
                "car_park_type": "MULTI-STOREY CAR PARK",
                "type_of_parking_system": "ELECTRONIC PARKING",
                "free_parking": "NO",
                "night_parking": "YES",
                "car_park_decks": 4,
                "gantry_height": 2.15,
            }
        }
    }
    container = _FakeContainer({
        "current_availability/latest.json": json.dumps(pointer_doc).encode("utf-8"),
        state_blob: json.dumps(state_doc).encode("utf-8"),
        "metadata/carparks_catalog.json": json.dumps(catalog_doc).encode("utf-8"),
    })

    raw_json, ct_json, fn_json = build_bulk_export(container, fmt="json")
    assert ct_json.startswith("application/json")
    assert fn_json.endswith(".json")
    parsed = json.loads(raw_json.decode("utf-8"))
    assert parsed["total_carparks"] == 1
    assert parsed["items"][0]["carpark_number"] == "HE12"

    raw_csv, ct_csv, fn_csv = build_bulk_export(container, fmt="csv")
    assert ct_csv.startswith("text/csv")
    assert fn_csv.endswith(".csv")
    csv_text = raw_csv.decode("utf-8")
    assert "carpark_number,address,lat,lon" in csv_text
    assert "HE12,BLK 12 TEST" in csv_text


def test_seeded_admin_login_rbac_and_user_directory():
    container = _FakeContainer()
    t0 = 1_765_100_000.0

    # Regular user cannot pass admin gate (403)
    u_status, u_body = register_user(
        container,
        {"name": "Regular Driver", "email": "driver@example.com", "password": "password123"},
        now_ts=t0,
    )
    assert u_status == 201
    assert u_body["user"]["role"] == "user"
    ok_u, err_u, code_u = verify_admin_token({"Authorization": f"Bearer {u_body['token']}"}, now_ts=t0 + 5)
    assert ok_u is False
    assert code_u == 403
    assert err_u["error"] == "admin_required"

    # Pre-seeded admin logs in directly without registering first
    a_status, a_body = login_user(
        container,
        {"email": DEFAULT_ADMIN_EMAIL, "password": "AdminParkAhead2026!"},
        now_ts=t0 + 10,
    )
    assert a_status == 200
    assert a_body["user"]["role"] == "admin"
    ok_a, info_a, code_a = verify_admin_token({"Authorization": f"Bearer {a_body['token']}"}, now_ts=t0 + 20)
    assert ok_a is True
    assert code_a == 200
    assert info_a["user"]["email"] == DEFAULT_ADMIN_EMAIL

    # User directory returns admin + registered user without password_hash
    directory = list_registered_users(container)
    assert directory["total_users"] == 2
    assert directory["admin_count"] == 1
    assert all("password_hash" not in u for u in directory["users"])
