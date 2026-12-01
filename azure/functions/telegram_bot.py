"""Telegram Companion Bot webhook handler for ParkAhead (`/api/telegram/webhook`).

Supports:
- `/start` or `/help`: quick usage instructions
- `/park <query> [sheltered] [1h|2h|3h] [cheap]` (or plain text query):
  Resolves carpark codes, curated Singapore MRT/mall/hospital landmarks, or HDB street/block
  substrings, ranks the top 3 HDB carparks with ML forecast + P10-P90 confidence verdict +
  official HDB 2h parking fee estimate, and returns Google Maps directions links.

Environment variables (optional until bot activation via @BotFather):
- `TELEGRAM_BOT_TOKEN`: enables live outbound `sendMessage` delivery to Telegram Bot API
- `TELEGRAM_WEBHOOK_SECRET`: enforces constant-time `X-Telegram-Bot-Api-Secret-Token` validation
"""

from __future__ import annotations

import hmac
import json
import os
import re
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING, Any
from urllib.request import Request, urlopen

from api_handlers import handle_list_carparks
from enrichment import SG_PUBLIC_HOLIDAYS, SGT
from geo import haversine_meters

if TYPE_CHECKING:
    from azure.storage.blob import ContainerClient

PARKAHEAD_PWA_URL = "https://green-flower-0c6bb4600.4.azurestaticapps.net"

# Curated high-frequency Singapore destinations (MRT, malls, hospitals, towns) for instant /park lookup
SG_BOT_LANDMARKS: list[tuple[str, float, float, tuple[str, ...]]] = [
    ("Tampines", 1.3533, 103.9451, ("ew2", "dt32", "oth", "tampines mall", "our tampines hub")),
    ("Bedok", 1.3240, 103.9300, ("ew5", "bedok mall", "heartbeat", "460218")),
    ("Jurong East", 1.3332, 103.7423, ("ns1", "ew24", "jem", "westgate", "imm", "ntfgh")),
    ("Ang Mo Kio", 1.3700, 103.8496, ("ns16", "amk", "amk hub")),
    ("Bugis / Rochor", 1.3005, 103.8557, ("ew12", "dt14", "bugis", "rochor", "bugis junction")),
    ("Toa Payoh", 1.3326, 103.8476, ("ns19", "tpy")),
    ("Woodlands", 1.4368, 103.7861, ("ns9", "te2", "causeway point", "cwp")),
    ("Clementi", 1.3151, 103.7652, ("ew23", "clementi mall")),
    ("Punggol", 1.4046, 103.9021, ("ne17", "waterway point", "wwp")),
    ("Sengkang", 1.3917, 103.8955, ("ne16", "compass one", "skh")),
    ("Chinatown / Hong Lim", 1.2844, 103.8434, ("ne4", "dt19", "chinatown", "hong lim")),
    ("Orchard", 1.3043, 103.8318, ("ns22", "te14", "ion", "ion orchard")),
    ("Bishan", 1.3513, 103.8491, ("ns17", "cc15", "junction 8", "j8")),
    ("Serangoon", 1.3497, 103.8736, ("ne12", "cc13", "nex")),
    ("Yishun", 1.4294, 103.8350, ("ns13", "northpoint", "ktph")),
    ("Choa Chu Kang", 1.3854, 103.7444, ("ns4", "cck", "lot one")),
    ("Pasir Ris", 1.3730, 103.9493, ("ew1",)),
    ("Paya Lebar", 1.3182, 103.8931, ("ew8", "cc9", "plq")),
    ("Hougang", 1.3713, 103.8924, ("ne14", "hougang mall")),
    ("Bukit Batok", 1.3490, 103.7496, ("ns2",)),
    ("Bukit Panjang", 1.3790, 103.7615, ("dt1", "hillion")),
    ("Tiong Bahru", 1.2861, 103.8274, ("ew17", "tiong bahru plaza")),
    ("Queenstown", 1.2946, 103.8061, ("ew19",)),
    ("HarbourFront / VivoCity", 1.2644, 103.8223, ("ne1", "cc29", "vivocity", "harbourfront")),
    ("Suntec City", 1.2935, 103.8572, ("cc4", "promenade", "suntec")),
    ("Marina Bay Sands", 1.2834, 103.8607, ("ce1", "mbs", "bayfront")),
    ("Marine Parade / Parkway Parade", 1.3014, 103.9052, ("te26", "parkway parade", "marine parade")),
    ("Little India / Mustafa", 1.3099, 103.8556, ("ne7", "ne8", "mustafa", "farrer park")),
    ("Singapore General Hospital (SGH)", 1.2795, 103.8359, ("sgh", "outram", "ew16", "ne3")),
    ("Tan Tock Seng Hospital (TTSH)", 1.3215, 103.8458, ("ttsh", "novena", "ns20")),
    ("Changi General Hospital (CGH)", 1.3404, 103.9495, ("cgh", "simei", "ew3")),
    ("National University Hospital (NUH)", 1.2937, 103.7831, ("nuh", "kent ridge", "cc24")),
    ("KK Women's & Children's Hospital (KKH)", 1.3106, 103.8467, ("kkh",)),
    ("Khoo Teck Puat Hospital (KTPH)", 1.4242, 103.8382, ("ktph",)),
    ("Sengkang General Hospital (SKH)", 1.3951, 103.8936, ("skh",)),
    ("Woodlands Health Campus (WHC)", 1.4242, 103.7906, ("whc",)),
]


def estimate_hdb_fee_2h(cp: dict[str, Any], arrival_utc: datetime) -> tuple[float, str]:
    """Compute official HDB 2-hour car parking fee estimate (S$0.60/30m std, S$1.20/30m Central peak, Sun/PH free)."""
    lat = cp.get("lat")
    lon = cp.get("lon")
    is_central = (
        lat is not None
        and lon is not None
        and 1.27 <= float(lat) <= 1.312
        and 103.825 <= float(lon) <= 103.865
    )
    free_raw = str(cp.get("free_parking") or "").strip().upper()
    free_win: tuple[int, int] | None = None
    if free_raw and free_raw != "NO":
        if "1PM" in free_raw and "10.30PM" in free_raw:
            free_win = (13 * 60, 22 * 60 + 30)
        else:
            free_win = (7 * 60, 22 * 60 + 30)

    total = 0.0
    start_sgt = arrival_utc.astimezone(SGT)
    for i in range(4):  # 4 x 30 min = 2h
        slot = start_sgt + timedelta(minutes=30 * i)
        iso_day = slot.date().isoformat()
        dow = slot.weekday()  # 0=Mon .. 6=Sun
        minute_of_day = slot.hour * 60 + slot.minute
        is_sun_or_ph = dow == 6 or iso_day in SG_PUBLIC_HOLIDAYS
        if free_win and is_sun_or_ph and free_win[0] <= minute_of_day < free_win[1]:
            continue
        is_central_peak = is_central and not is_sun_or_ph and 0 <= dow <= 5 and 7 * 60 <= minute_of_day < 17 * 60
        total += 1.20 if is_central_peak else 0.60

    rounded = round(total, 2)
    return rounded, ("FREE (Sun/PH)" if rounded == 0.0 else f"~S${rounded:.2f}/2h")


def _verdict_badge(cp: dict[str, Any], horizon: int) -> str:
    fc = cp.get("forecast") or {}
    h_key = f"{horizon}h"
    hf = (fc.get("horizons") or {}).get(h_key)
    pred_lots = hf.get("estimated_available_lots") if hf else (fc.get("estimated_available_lots") if horizon == 1 else None)
    pred_occ = hf.get("predicted_occupancy_rate") if hf else (fc.get("predicted_occupancy_rate") if horizon == 1 else None)
    band = hf.get("confidence_band") if hf else (fc.get("confidence_band") if horizon == 1 else None)

    eff_lots = pred_lots if pred_lots is not None else cp.get("lots_available")
    eff_occ = pred_occ if pred_occ is not None else cp.get("occupancy_rate")
    if eff_lots is None or eff_occ is None:
        return "⚪ No signal"
    eff_free = max(0.0, 1.0 - float(eff_occ))
    worst_lots = int(band["available_lots_low"]) if band else int(eff_lots)
    worst_free = max(0.0, 1.0 - float(band["occupancy_p90"])) if band else eff_free

    if int(eff_lots) <= 5 or eff_free < 0.05:
        return "🔴 Likely Full"
    if worst_lots >= 20 and worst_free >= 0.15:
        return "🟢 Safe Bet"
    if worst_lots < 8 or worst_free < 0.08 or eff_free < 0.15:
        return "🟡 Filling Risk"
    return "🔵 Moderate"


def parse_park_command(text: str) -> dict[str, Any]:
    """Parse `/park <query> [sheltered] [1h|2h|3h] [cheap]` into structured query options."""
    cleaned = text.strip()
    if cleaned.lower().startswith("/start") or cleaned.lower().startswith("/help"):
        return {"command": "help"}

    if cleaned.lower().startswith("/park"):
        # Handle optional Telegram @botname suffix (e.g. /park@ParkAheadBot Bedok)
        parts = cleaned.split(None, 1)
        body = parts[1].strip() if len(parts) > 1 else ""
    else:
        body = cleaned

    tokens = body.split()
    sheltered = False
    cheapest = False
    horizon = 1
    query_tokens: list[str] = []

    for tok in tokens:
        low = tok.lower()
        if low in ("sheltered", "covered", "rain", "roof"):
            sheltered = True
        elif low in ("cheap", "cheapest", "free"):
            cheapest = True
        elif re.fullmatch(r"\+?[123]h", low):
            horizon = int(low.lstrip("+")[0])
        else:
            query_tokens.append(tok)

    return {
        "command": "park",
        "query": " ".join(query_tokens).strip(),
        "sheltered": sheltered,
        "cheapest": cheapest,
        "horizon": horizon,
    }


def _match_landmark(query: str) -> tuple[str, float, float] | None:
    q = query.strip().lower()
    if len(q) < 2:
        return None
    for name, lat, lon, aliases in SG_BOT_LANDMARKS:
        if q == name.lower() or q in aliases:
            return name, lat, lon
    for name, lat, lon, aliases in SG_BOT_LANDMARKS:
        if q in name.lower() or any(q in a for a in aliases):
            return name, lat, lon
    return None


def build_park_reply(
    serving: ContainerClient,
    text: str,
    *,
    now_utc: datetime | None = None,
) -> str:
    """Resolve a user Telegram command/message into a concise Markdown ParkAhead recommendation."""
    parsed = parse_park_command(text)
    if parsed["command"] == "help" or not parsed.get("query"):
        return (
            "🅿️ *ParkAhead — Singapore HDB Parking Forecast Bot*\n\n"
            "Send `/park <place or code> [sheltered] [1h|2h|3h] [cheap]`:\n"
            "• `/park Bedok`\n"
            "• `/park SGH sheltered`\n"
            "• `/park Tampines 2h`\n"
            "• `/park CSM`\n\n"
            f"Live map & heatmap: {PARKAHEAD_PWA_URL}"
        )

    now = now_utc or datetime.now(timezone.utc)
    query: str = parsed["query"]
    horizon: int = parsed["horizon"]
    sheltered: bool = parsed["sheltered"]
    cheapest: bool = parsed["cheapest"]
    arrival_utc = now + timedelta(hours=horizon)

    list_params: dict[str, str] = {
        "limit": "2500",
        "exclude_constant_full": "true",
    }
    if sheltered:
        list_params["sheltered_only"] = "true"
    resp = handle_list_carparks(serving, list_params)
    items: list[dict[str, Any]] = resp.get("items", [])

    q_upper = query.upper()
    q_lower = query.lower()

    # 1. Exact carpark code lookup
    exact = next((c for c in items if str(c.get("carpark_number", "")).upper() == q_upper), None)
    anchor: tuple[str, float, float] | None = None
    candidates: list[tuple[float, float | None, dict[str, Any]]] = []

    if exact is not None:
        anchor_label = f"{exact['carpark_number']} ({exact.get('address') or 'HDB Car Park'})"
        candidates.append((100.0, 0.0, exact))
        if exact.get("lat") is not None and exact.get("lon") is not None:
            anchor = (anchor_label, float(exact["lat"]), float(exact["lon"]))
    else:
        anchor = _match_landmark(query)

    if anchor is not None:
        anchor_label, alat, alon = anchor
        seen_ids = {c["carpark_number"] for _, _, c in candidates}
        for cp in items:
            if cp["carpark_number"] in seen_ids:
                continue
            if cp.get("lat") is None or cp.get("lon") is None:
                continue
            dist = haversine_meters(alat, alon, float(cp["lat"]), float(cp["lon"]))
            if dist > 1500.0:
                continue
            fc = cp.get("forecast") or {}
            hf = (fc.get("horizons") or {}).get(f"{horizon}h")
            pred_occ = hf.get("predicted_occupancy_rate") if hf else (fc.get("predicted_occupancy_rate") if horizon == 1 else None)
            pred_lots = hf.get("estimated_available_lots") if hf else (fc.get("estimated_available_lots") if horizon == 1 else None)
            eff_occ = pred_occ if pred_occ is not None else cp.get("occupancy_rate")
            eff_lots = pred_lots if pred_lots is not None else (cp.get("lots_available") or 0)
            free_rate = max(0.0, 1.0 - float(eff_occ)) if eff_occ is not None else 0.0
            dist_score = max(0.0, 1.0 - dist / 1500.0)
            lots_score = min(1.0, float(eff_lots) / 120.0)
            fee_val, _ = estimate_hdb_fee_2h(cp, arrival_utc)
            fee_bonus = (0.30 if fee_val == 0.0 else (0.10 if fee_val <= 2.40 else -0.10)) if cheapest else 0.0
            score = free_rate * 0.40 + dist_score * 0.35 + lots_score * 0.25 + fee_bonus
            candidates.append((score, dist, cp))
        candidates.sort(key=lambda row: (-row[0], row[1] if row[1] is not None else 99999.0))
    else:
        anchor_label = query
        for cp in items:
            code = str(cp.get("carpark_number") or "").lower()
            addr = str(cp.get("address") or "").lower()
            if q_lower in code or q_lower in addr:
                eff_lots = cp.get("lots_available") or 0
                candidates.append((float(eff_lots), None, cp))
        candidates.sort(key=lambda row: -row[0])

    top3 = candidates[:3]
    if not top3:
        return (
            f"No matching HDB carparks found for *{query}*.\n"
            "Try a town/MRT/hospital name (e.g. `/park Bedok`, `/park SGH`, `/park Tampines`) "
            "or a carpark code (e.g. `/park CSM`)."
        )

    flags: list[str] = [f"+{horizon}h forecast"]
    if sheltered:
        flags.append("sheltered only")
    if cheapest:
        flags.append("cheapest first")

    lines = [f"🅿️ *ParkAhead near {anchor_label}* ({', '.join(flags)})\n"]
    for idx, (_, dist, cp) in enumerate(top3, start=1):
        cid = cp["carpark_number"]
        addr = cp.get("address") or "HDB Car Park"
        now_lots = cp.get("lots_available")
        tot_lots = cp.get("total_lots")
        fc = cp.get("forecast") or {}
        hf = (fc.get("horizons") or {}).get(f"{horizon}h")
        pred_lots = hf.get("estimated_available_lots") if hf else (fc.get("estimated_available_lots") if horizon == 1 else None)
        band = hf.get("confidence_band") if hf else (fc.get("confidence_band") if horizon == 1 else None)

        verdict = _verdict_badge(cp, horizon)
        _, fee_label = estimate_hdb_fee_2h(cp, arrival_utc)

        dist_str = ""
        if dist is not None and dist > 0:
            walk_m = max(1, int(round(dist / 75.0)))
            dist_str = f" · {int(round(dist))}m (~{walk_m}m walk)"

        fc_str = (
            f" | +{horizon}h: *{pred_lots}*"
            + (f" ({band['available_lots_low']}–{band['available_lots_high']})" if band else "")
            if pred_lots is not None
            else ""
        )
        maps_url = (
            f"https://maps.google.com/?q={cp['lat']},{cp['lon']}"
            if cp.get("lat") is not None and cp.get("lon") is not None
            else PARKAHEAD_PWA_URL
        )
        lines.append(
            f"*{idx}. {cid}* — {addr}{dist_str}\n"
            f"   Now: *{now_lots if now_lots is not None else '—'}*/{tot_lots if tot_lots is not None else '—'}{fc_str}\n"
            f"   {verdict} · {fee_label} · [Navigate]({maps_url})"
        )

    lines.append(f"\nMap & live heatmap: {PARKAHEAD_PWA_URL}")
    return "\n".join(lines)


def _send_telegram_message(bot_token: str, chat_id: int | str, text: str, timeout: int = 8) -> bool:
    url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
    body = json.dumps({
        "chat_id": chat_id,
        "text": text,
        "parse_mode": "Markdown",
        "disable_web_page_preview": True,
    }).encode("utf-8")
    req = Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    with urlopen(req, timeout=timeout) as resp:
        return resp.status == 200


def handle_telegram_webhook(
    serving: ContainerClient,
    payload: dict[str, Any] | None,
    *,
    headers: dict[str, str] | None = None,
    send_reply: bool = True,
    now_utc: datetime | None = None,
) -> tuple[int, dict[str, Any]]:
    """Process an incoming Telegram Bot API webhook update."""
    expected_secret = os.environ.get("TELEGRAM_WEBHOOK_SECRET", "").strip()
    if expected_secret:
        norm_headers = {k.lower(): v for k, v in (headers or {}).items()}
        provided = norm_headers.get("x-telegram-bot-api-secret-token", "")
        if not hmac.compare_digest(provided, expected_secret):
            return 401, {"ok": False, "error": "invalid_webhook_secret"}

    if not isinstance(payload, dict):
        return 400, {"ok": False, "error": "invalid_payload"}

    msg = payload.get("message") or payload.get("edited_message")
    if not isinstance(msg, dict) or not msg.get("text"):
        return 200, {"ok": True, "action": "ignored"}

    chat = msg.get("chat") or {}
    chat_id = chat.get("id")
    if chat_id is None:
        return 200, {"ok": True, "action": "ignored_no_chat"}

    reply_text = build_park_reply(serving, str(msg["text"]), now_utc=now_utc)
    bot_token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()

    if send_reply and bot_token:
        try:
            delivered = _send_telegram_message(bot_token, chat_id, reply_text)
        except Exception as exc:
            return 200, {
                "ok": False,
                "delivered": False,
                "error": str(exc),
                "chat_id": chat_id,
            }
        return 200, {"ok": True, "delivered": delivered, "chat_id": chat_id}

    return 200, {
        "ok": True,
        "delivered": False,
        "reason": "bot_token_not_configured",
        "chat_id": chat_id,
        "reply_text": reply_text,
    }
