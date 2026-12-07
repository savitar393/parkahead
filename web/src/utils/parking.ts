import type {
  CarparkItem,
  ConfidenceBand,
  ForecastHorizon,
  HorizonForecast,
  VehicleLotType,
} from "../api";
import { estimateHdbFee } from "./fees";

export interface DestinationAnchor {
  label: string;
  lat: number;
  lon: number;
  kind: "area" | "carpark" | "user" | "block" | "landmark";
}

export interface RecommendationWeights {
  availabilityRate: number; // default 40
  distance: number;         // default 35
  availableLots: number;    // default 25
}

export type WeightPreset = "balanced" | "nearest" | "most_available" | "cheapest";

export const WEIGHT_PRESETS: Record<WeightPreset, RecommendationWeights> = {
  balanced: { availabilityRate: 40, distance: 35, availableLots: 25 },
  nearest: { availabilityRate: 20, distance: 65, availableLots: 15 },
  most_available: { availabilityRate: 50, distance: 15, availableLots: 35 },
  cheapest: { availabilityRate: 35, distance: 40, availableLots: 25 },
};

export const POPULAR_AREAS: DestinationAnchor[] = [
  { label: "Tampines", lat: 1.3539, lon: 103.9447, kind: "area" },
  { label: "Bedok", lat: 1.324, lon: 103.9301, kind: "area" },
  { label: "Jurong East", lat: 1.3331, lon: 103.7423, kind: "area" },
  { label: "Ang Mo Kio", lat: 1.3691, lon: 103.8454, kind: "area" },
  { label: "Bugis / Rochor", lat: 1.301, lon: 103.8541, kind: "area" },
  { label: "Toa Payoh", lat: 1.3343, lon: 103.8563, kind: "area" },
  { label: "Woodlands", lat: 1.436, lon: 103.786, kind: "area" },
  { label: "Clementi", lat: 1.3151, lon: 103.7652, kind: "area" },
  { label: "Punggol", lat: 1.4043, lon: 103.9025, kind: "area" },
  { label: "Chinatown / Hong Lim", lat: 1.2848, lon: 103.8455, kind: "area" },
];

export interface SavedPlace {
  carpark_number: string;
  tag: string;
  savedAt: string;
}

export const SAVED_TAGS = ["Near home", "Work", "Shopping", "Other"] as const;

export function haversineMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) * Math.sin(dp / 2) +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function isShelteredCarpark(cp: CarparkItem): boolean {
  const ct = (cp.car_park_type ?? "").toUpperCase();
  return ct.includes("COVERED") || ct.includes("BASEMENT") || ct.includes("MULTI-STOREY");
}

export function isStuckSensor(cp: CarparkItem): boolean {
  return cp.data_quality_flag === "constant_full" || cp.data_quality_flag === "constant_empty";
}

export function horizonForecast(
  cp: CarparkItem,
  horizon: ForecastHorizon = 1
): HorizonForecast | null {
  const key = `${horizon}h` as "1h" | "2h" | "3h";
  const entry = cp.forecast?.horizons?.[key];
  if (entry) return entry;
  if (
    horizon === 1 &&
    cp.forecast &&
    cp.forecast.predicted_occupancy_rate !== null &&
    cp.forecast.estimated_available_lots !== null
  ) {
    return {
      horizon_hours: 1,
      target_slot_sgt: "",
      predicted_occupancy_rate: cp.forecast.predicted_occupancy_rate,
      estimated_available_lots: cp.forecast.estimated_available_lots,
      predicted_delta_lots: cp.forecast.predicted_delta_lots ?? 0,
      confidence_band: cp.forecast.confidence_band ?? null,
    };
  }
  return null;
}

/** Availability fraction = 1 - occupancy_rate (higher is better for drivers). */
export function currentAvailabilityRate(cp: CarparkItem): number | null {
  if (cp.occupancy_rate === null || cp.occupancy_rate === undefined) return null;
  return Math.max(0, Math.min(1, 1 - cp.occupancy_rate));
}

export interface VehicleLotView {
  total_lots: number | null;
  lots_available: number | null;
  availability_rate: number | null;
}

/** Return live lot counts and availability rate for the selected vehicle type (C, Y, or H). */
export function vehicleLotView(cp: CarparkItem, vehicle: VehicleLotType = "C"): VehicleLotView | null {
  if (vehicle === "C") {
    return {
      total_lots: cp.total_lots,
      lots_available: cp.lots_available,
      availability_rate: currentAvailabilityRate(cp),
    };
  }
  const snap = cp.lots_by_type?.[vehicle];
  if (!snap) return null;
  const occ =
    snap.occupancy_rate !== null && snap.occupancy_rate !== undefined
      ? snap.occupancy_rate
      : snap.total_lots > 0
      ? 1 - snap.lots_available / snap.total_lots
      : null;
  return {
    total_lots: snap.total_lots,
    lots_available: snap.lots_available,
    availability_rate: occ !== null ? Math.max(0, Math.min(1, 1 - occ)) : null,
  };
}

/** Project a carpark onto the selected vehicle lot type (C, Y, or H), swapping live counts and ML forecast cleanly. */
export function projectCarparkForVehicle(
  cp: CarparkItem,
  vehicle: VehicleLotType = "C"
): CarparkItem | null {
  if (vehicle === "C") return cp;
  const snap = cp.lots_by_type?.[vehicle];
  if (!snap) return null;
  const occ =
    snap.occupancy_rate !== null && snap.occupancy_rate !== undefined
      ? snap.occupancy_rate
      : snap.total_lots > 0
      ? 1 - snap.lots_available / snap.total_lots
      : null;
  return {
    ...cp,
    total_lots: snap.total_lots,
    lots_available: snap.lots_available,
    occupancy_rate: occ,
    data_quality_flag: "ok",
    forecast: snap.forecast ?? null,
  };
}

export function forecastAvailabilityRate(
  cp: CarparkItem,
  horizon: ForecastHorizon = 1
): number | null {
  const hf = horizonForecast(cp, horizon);
  const predOcc = hf ? hf.predicted_occupancy_rate : horizon === 1 ? cp.forecast?.predicted_occupancy_rate : null;
  if (predOcc === null || predOcc === undefined) return null;
  return Math.max(0, Math.min(1, 1 - predOcc));
}

export function forecastAvailableLots(
  cp: CarparkItem,
  horizon: ForecastHorizon = 1
): number | null {
  const hf = horizonForecast(cp, horizon);
  if (hf) return hf.estimated_available_lots;
  if (horizon === 1) return cp.forecast?.estimated_available_lots ?? null;
  return null;
}

export function forecastConfidenceBand(
  cp: CarparkItem,
  horizon: ForecastHorizon = 1
): ConfidenceBand | null {
  const hf = horizonForecast(cp, horizon);
  if (hf?.confidence_band) return hf.confidence_band;
  if (horizon === 1) return cp.forecast?.confidence_band ?? null;
  return null;
}

/** Expected lot change relative to the latest displayed observation (`In Nh - Now`). */
export function expectedDeltaFromNow(
  cp: CarparkItem,
  horizon: ForecastHorizon = 1
): number | null {
  const est = forecastAvailableLots(cp, horizon);
  if (est === null || est === undefined) return null;
  if (cp.lots_available !== null && cp.lots_available !== undefined) {
    return est - cp.lots_available;
  }
  const hf = horizonForecast(cp, horizon);
  return hf?.predicted_delta_lots ?? (horizon === 1 ? cp.forecast?.predicted_delta_lots ?? null : null);
}

/** Pick the forecast horizon best matching a driving ETA (or return 1h for short drives). */
export function recommendedHorizonForEta(durationMin: number): ForecastHorizon {
  if (durationMin >= 135) return 3;
  if (durationMin >= 75) return 2;
  return 1;
}

export function addHoursIso(iso: string | null | undefined, addHours: number): string | null {
  if (!iso) return null;
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return null;
    return new Date(dt.getTime() + addHours * 3600_000).toISOString();
  } catch {
    return null;
  }
}

export type AvailabilityTier = "high" | "moderate" | "low" | "unavailable";

export function availabilityTier(availRate: number | null): AvailabilityTier {
  if (availRate === null) return "unavailable";
  if (availRate > 0.5) return "high";
  if (availRate >= 0.2) return "moderate";
  return "low";
}

export function tierColor(tier: AvailabilityTier): string {
  switch (tier) {
    case "high":
      return "#4ADE80";
    case "moderate":
      return "#FBBF24";
    case "low":
      return "#FB7185";
    default:
      return "#94A3B8";
  }
}

export function formatFacilityLabel(raw: string | null | undefined): string {
  if (!raw) return "—";
  const norm = raw.trim().toUpperCase();
  const map: Record<string, string> = {
    "MULTI-STOREY CAR PARK": "Multi-storey",
    "SURFACE CAR PARK": "Surface",
    "BASEMENT CAR PARK": "Basement",
    "COVERED CAR PARK": "Covered",
    "MECHANISED CAR PARK": "Mechanised",
    "SURFACE/MULTI-STOREY CAR PARK": "Surface & Multi-storey",
    "MECHANISED AND SURFACE CAR PARK": "Mechanised & Surface",
    "ELECTRONIC PARKING": "Electronic",
    "COUPON PARKING": "Coupon",
    "WHOLE DAY": "All day",
    YES: "Yes",
    NO: "No",
  };
  if (map[norm]) return map[norm];
  return raw
    .trim()
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function tierLabel(tier: AvailabilityTier): string {
  switch (tier) {
    case "high":
      return "High availability";
    case "moderate":
      return "Moderate";
    case "low":
      return "Low availability";
    default:
      return "Unavailable";
  }
}

export type ConfidenceLevel = "safe" | "moderate" | "risk" | "full" | "caution";

export interface ConfidenceVerdict {
  level: ConfidenceLevel;
  label: string;
  detail: string;
}

/**
 * Convert raw P10-P90 quantile confidence bands and lot counts into a clear, actionable driver verdict.
 */
export function parkingConfidenceVerdict(
  cp: CarparkItem,
  horizon: ForecastHorizon = 1,
  mode: "now" | "forecast" = "forecast"
): ConfidenceVerdict {
  if (isStuckSensor(cp)) {
    return {
      level: "caution",
      label: "Stuck sensor",
      detail: "No sensor movement in 48h+ — check a nearby backup before driving.",
    };
  }

  const band = mode === "forecast" ? forecastConfidenceBand(cp, horizon) : null;
  const predLots = mode === "forecast" ? forecastAvailableLots(cp, horizon) : null;
  const predRate = mode === "forecast" ? forecastAvailabilityRate(cp, horizon) : null;

  const effLots = predLots ?? cp.lots_available;
  const effRate = predRate ?? currentAvailabilityRate(cp);

  if (effLots === null || effRate === null) {
    return {
      level: "caution",
      label: "No live signal",
      detail: "Live lot telemetry is temporarily unavailable.",
    };
  }

  const worstLots = band ? band.available_lots_low : effLots;
  const worstFreeRate = band ? Math.max(0, 1 - band.occupancy_p90) : effRate;
  const tag = mode === "forecast" && predLots !== null ? `in +${horizon}h` : "now";

  if (effLots <= 5 || effRate < 0.05) {
    return {
      level: "full",
      label: "Likely Full",
      detail: `Only ~${effLots} free lots expected ${tag}${
        band ? ` (worst case ${worstLots})` : ""
      }. Pick a backup.`,
    };
  }

  if (worstLots >= 20 && worstFreeRate >= 0.15) {
    return {
      level: "safe",
      label: "Safe Bet",
      detail: band
        ? `Even at P90 peak demand, at least ${worstLots} lots should remain free ${tag}.`
        : `${effLots} lots free (${Math.round(effRate * 100)}%) ${tag}.`,
    };
  }

  if (worstLots < 8 || worstFreeRate < 0.08 || effRate < 0.15) {
    return {
      level: "risk",
      label: "Filling Risk",
      detail: band
        ? `Tight buffer: could dip to ${worstLots} free lots ${tag} (80% range ${band.available_lots_low}–${band.available_lots_high}).`
        : `Low buffer (~${effLots} lots free ${tag}) — consider a nearby backup.`,
    };
  }

  return {
    level: "moderate",
    label: "Moderate",
    detail: band
      ? `Expected ${effLots} lots free ${tag} (80% range ${band.available_lots_low}–${band.available_lots_high}).`
      : `${effLots} lots free (${Math.round(effRate * 100)}%) ${tag}.`,
  };
}

export interface ScoredCarpark {
  carpark: CarparkItem;
  distanceM: number | null;
  score: number;
  reason: string;
  usedForecast: boolean;
}

export function rankCarparks(
  items: CarparkItem[],
  options: {
    anchor: DestinationAnchor | null;
    mode: "now" | "forecast";
    horizon?: ForecastHorizon;
    radiusM: number;
    weights: RecommendationWeights;
    prioritizeCheapest?: boolean;
    arrivalMs?: number;
    vehicle?: VehicleLotType;
  }
): ScoredCarpark[] {
  const { anchor, mode, radiusM, weights, prioritizeCheapest = false, vehicle = "C" } = options;
  const horizon: ForecastHorizon = options.horizon ?? 1;
  const evalArrivalMs = options.arrivalMs ?? Date.now() + (mode === "forecast" ? horizon * 3600_000 : 0);
  const wSum = Math.max(1, weights.availabilityRate + weights.distance + weights.availableLots);
  const wRate = weights.availabilityRate / wSum;
  const wDist = weights.distance / wSum;
  const wLots = weights.availableLots / wSum;

  const scored: ScoredCarpark[] = [];

  for (const rawCp of items) {
    const cp = projectCarparkForVehicle(rawCp, vehicle);
    if (!cp) continue;

    let distM: number | null = null;
    if (anchor) {
      if (cp.lat === null || cp.lon === null) continue;
      distM = haversineMeters(anchor.lat, anchor.lon, cp.lat, cp.lon);
      if (distM > radiusM) continue;
    }

    const isCar = vehicle === "C";
    const curRate = currentAvailabilityRate(cp);
    const predRate = forecastAvailabilityRate(cp, horizon);
    const predLots = forecastAvailableLots(cp, horizon);
    const hasForecast = predRate !== null && predLots !== null;
    const usePred = mode === "forecast" && hasForecast;

    const effRate = usePred ? predRate! : (curRate ?? 0);
    const effLots = usePred ? predLots! : (cp.lots_available ?? 0);

    const rateScore = Math.max(0, Math.min(1, effRate));
    const lotsCap = vehicle === "C" ? 120 : vehicle === "Y" ? 40 : 15;
    const lotsScore = Math.min(1, effLots / lotsCap);
    const distScore = distM !== null ? Math.max(0, 1 - distM / radiusM) : 0.5;

    // Optional fee preference when the "Cheapest" ranking preset is active
    let feeBonus = 0;
    let feeEstimate = null;
    if (prioritizeCheapest && (vehicle === "C" || vehicle === "Y")) {
      feeEstimate = estimateHdbFee(cp, evalArrivalMs, 120, vehicle);
      if (feeEstimate.isFreeEntireStay) {
        feeBonus = 0.30;
      } else if (vehicle === "C" && feeEstimate.totalSgd <= 2.4) {
        feeBonus = 0.10;
      } else if (vehicle === "C") {
        feeBonus = -0.10;
      }
    }

    // Slight penalty when forecast mode is requested without coverage, or when sensor is stuck
    const coverageBonus = mode === "forecast" && !hasForecast ? -0.08 : 0;
    const sensorPenalty = isCar && cp.data_quality_flag === "constant_full" ? -0.35 : 0;
    const totalScore = Math.max(
      0,
      Math.min(
        100,
        (rateScore * wRate + distScore * wDist + lotsScore * wLots + feeBonus + coverageBonus + sensorPenalty) * 100
      )
    );

    const delta = expectedDeltaFromNow(cp, horizon);
    let reason = "Balanced access & availability";
    if (!isCar && !usePred) {
      const vLabel = vehicle === "Y" ? "Bike" : "Heavy";
      reason = `${vLabel} live · ${cp.lots_available ?? 0}/${cp.total_lots ?? 0} free`;
    } else if (!isCar && usePred) {
      const vLabel = vehicle === "Y" ? "Bike" : "Heavy";
      reason = `${vLabel} +${horizon}h · ~${predLots} free (${Math.round((predRate ?? 0) * 100)}%)`;
    } else if (cp.data_quality_flag === "constant_full") {
      reason = "Sensor stuck at 0 lots · verify on site";
    } else if (feeEstimate?.isFreeEntireStay) {
      reason = `Free parking (${feeEstimate.freeRuleLabel ?? "Sun & PH"})`;
    } else if (feeEstimate && !feeEstimate.isCentralArea) {
      reason = `Standard HDB rate · ~${feeEstimate.formatted}/2h`;
    } else if (mode === "forecast" && !hasForecast) {
      reason = "Live count only · no forecast yet";
    } else if (delta !== null && delta >= 10) {
      reason = `Opening up · +${delta} lots in ${horizon}h`;
    } else if (distM !== null && distM <= 450 && effRate >= 0.35) {
      reason = `Close by (${Math.round(distM)}m) · steady spaces`;
    } else if (effRate >= 0.6) {
      reason = `Plenty of spaces · ${Math.round(effRate * 100)}% free`;
    } else if (effRate < 0.2) {
      reason = "Tight availability · consider a backup";
    } else if (delta !== null && delta <= -10) {
      reason = `Filling fast · ${delta} lots in ${horizon}h`;
    }

    scored.push({
      carpark: cp,
      distanceM: distM,
      score: Number(totalScore.toFixed(1)),
      reason,
      usedForecast: usePred,
    });
  }

  scored.sort((a, b) => b.score - a.score || (a.distanceM ?? 99999) - (b.distanceM ?? 99999));
  return scored;
}

export const VISIT_RADIUS_M = 800;

function visitorParkingOpen(cp: CarparkItem, minuteSgt: number): boolean {
  const hours = cp.short_term_parking?.trim().toUpperCase();
  if (minuteSgt < 7 * 60 || minuteSgt >= 22 * 60 + 30) {
    return hours === "WHOLE DAY" && cp.night_parking?.toUpperCase() === "YES";
  }
  return hours === "WHOLE DAY" || hours === "7AM-10.30PM" ||
    (hours === "7AM-7PM" && minuteSgt < 19 * 60);
}

export function planVisit(
  items: CarparkItem[],
  destination: DestinationAnchor,
  mode: "now" | "forecast",
  horizon: ForecastHorizon,
  targetTime: string | null,
  now: number,
  group?: { cars: number; arrival: number }
): ScoredCarpark[] {
  const arrival = mode === "now" ? now : Date.parse(targetTime ?? "");
  if (!Number.isFinite(arrival) || (mode === "forecast" && arrival <= now)) return [];
  const requiredLots = group?.cars ?? 1;
  const sgt = new Date((group?.arrival ?? arrival) + 8 * 3600_000);
  const minuteSgt = sgt.getUTCHours() * 60 + sgt.getUTCMinutes();
  const eligible = items.filter((cp) => {
    if (isStuckSensor(cp) || !visitorParkingOpen(cp, minuteSgt)) return false;
    if (mode === "forecast") {
      const prediction = horizonForecast(cp, horizon);
      return prediction !== null && prediction.estimated_available_lots >= requiredLots &&
        forecastAvailabilityRate(cp, horizon) !== null &&
        (!prediction.target_slot_sgt || Date.parse(prediction.target_slot_sgt) === arrival);
    }
    const age = now - Date.parse(cp.event_time_utc ?? "");
    return age >= 0 && age <= 20 * 60_000 && (cp.lots_available ?? 0) >= requiredLots;
  });
  return rankCarparks(eligible, {
    anchor: destination, mode, horizon, radiusM: VISIT_RADIUS_M, weights: WEIGHT_PRESETS.balanced,
  }).slice(0, 2);
}

export function formatSgtShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return (
      new Date(iso).toLocaleString("en-SG", {
        timeZone: "Asia/Singapore",
        month: "short",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }) + " SGT"
    );
  } catch {
    return iso;
  }
}

export function formatSgtHour(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return (
      new Date(iso).toLocaleString("en-SG", {
        timeZone: "Asia/Singapore",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }) + " SGT"
    );
  } catch {
    return iso;
  }
}

export function googleMapsDirectionsUrl(lat: number, lon: number): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${lat},${lon}`;
}

export function formatDistance(meters: number | null): string {
  if (meters === null) return "";
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(2)} km`;
}

export function loadSavedPlaces(): SavedPlace[] {
  try {
    const raw = localStorage.getItem("parkahead_saved_v1");
    return raw ? (JSON.parse(raw) as SavedPlace[]) : [];
  } catch {
    return [];
  }
}

export function persistSavedPlaces(list: SavedPlace[]): void {
  try {
    localStorage.setItem("parkahead_saved_v1", JSON.stringify(list));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem("parkahead_recent_v1");
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

export function persistRecentSearches(list: string[]): void {
  try {
    localStorage.setItem("parkahead_recent_v1", JSON.stringify(list.slice(0, 6)));
  } catch {
    // Ignore storage quota errors
  }
}
