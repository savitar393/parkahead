import type { CarparkItem, VehicleLotType } from "../api";

// Official Singapore MOM Public Holidays (2025-2027), synced with azure/functions/enrichment.py
export const SG_PUBLIC_HOLIDAYS = new Set<string>([
  // 2025
  "2025-01-01", "2025-01-29", "2025-01-30", "2025-03-31", "2025-04-18",
  "2025-05-01", "2025-05-12", "2025-06-07", "2025-08-09", "2025-10-20",
  "2025-12-25",
  // 2026
  "2026-01-01", "2026-02-17", "2026-02-18", "2026-03-21", "2026-04-03",
  "2026-05-01", "2026-05-27", "2026-05-31", "2026-06-01", "2026-08-09",
  "2026-08-10", "2026-11-08", "2026-11-09", "2026-12-25",
  // 2027
  "2027-01-01", "2027-02-06", "2027-02-07", "2027-02-08", "2027-03-10",
  "2027-03-26", "2027-05-01", "2027-05-17", "2027-05-20", "2027-08-09",
  "2027-10-28", "2027-12-25",
]);

export interface HdbFeeEstimate {
  totalSgd: number;
  isFreeEntireStay: boolean;
  hasFreeWindow: boolean;
  isCentralArea: boolean;
  isSunOrPh: boolean;
  freeRuleLabel: string | null;
  formatted: string;
  rateHint: string;
}

/** Approximate HDB Central Area zone (Orchard, Bugis, Rochor, Chinatown, Tanjong Pagar, Outram). */
export function isCentralAreaCarpark(cp: Pick<CarparkItem, "lat" | "lon">): boolean {
  if (cp.lat === null || cp.lon === null) return false;
  return cp.lat >= 1.27 && cp.lat <= 1.312 && cp.lon >= 103.825 && cp.lon <= 103.865;
}

function sgtParts(ms: number): { isoDate: string; dow: number; minuteOfDay: number } {
  const sgt = new Date(ms + 8 * 3600_000);
  const isoDate = sgt.toISOString().slice(0, 10);
  // 0 = Sunday .. 6 = Saturday
  const dow = sgt.getUTCDay();
  const minuteOfDay = sgt.getUTCHours() * 60 + sgt.getUTCMinutes();
  return { isoDate, dow, minuteOfDay };
}

function parseFreeParkingWindow(freeParking: string | null | undefined): {
  startMin: number;
  endMin: number;
  label: string;
} | null {
  const raw = (freeParking ?? "").trim().toUpperCase();
  if (!raw || raw === "NO") return null;
  if (raw.includes("1PM") && raw.includes("10.30PM")) {
    return { startMin: 13 * 60, endMin: 22 * 60 + 30, label: "Free Sun & PH 1pm–10:30pm" };
  }
  return { startMin: 7 * 60, endMin: 22 * 60 + 30, label: "Free Sun & PH 7am–10:30pm" };
}

/**
 * Estimate official HDB short-term parking fee in SGD by vehicle lot type:
 * - Car (C): S$0.60 / 30 min outside Central Area; S$1.20 / 30 min in Central Area
 *   (Mon-Sat 07:00-17:00 SGT); S$5.00 overnight cap (22:30-07:00 SGT); Sun/PH free window.
 * - Motorcycle (Y): S$0.65 per session (Day 07:00-22:30 SGT; Night 22:30-07:00 SGT);
 *   Sun/PH free window at eligible carparks.
 * - Heavy Vehicle (H): S$1.20 / 30 min at all times at selected heavy vehicle parks
 *   (no Sun/PH free parking scheme and no S$5.00 car night cap).
 */
export function estimateHdbFee(
  cp: Pick<CarparkItem, "lat" | "lon" | "free_parking" | "night_parking">,
  startMs: number,
  durationMinutes = 120,
  vehicle: VehicleLotType = "C"
): HdbFeeEstimate {
  const isCentral = isCentralAreaCarpark(cp);
  const freeWin = vehicle === "H" ? null : parseFreeParkingWindow(cp.free_parking);
  const hasNightCap = (cp.night_parking ?? "").trim().toUpperCase() === "YES";
  const blocks = Math.max(1, Math.ceil(durationMinutes / 30));

  const startInfo = sgtParts(startMs);
  const startIsSunOrPh = startInfo.dow === 0 || SG_PUBLIC_HOLIDAYS.has(startInfo.isoDate);

  // Heavy Vehicle (H): flat official HDB rate S$1.20 / 30 min at all times
  if (vehicle === "H") {
    const rounded = Math.round(blocks * 1.2 * 100) / 100;
    return {
      totalSgd: rounded,
      isFreeEntireStay: false,
      hasFreeWindow: false,
      isCentralArea: isCentral,
      isSunOrPh: startIsSunOrPh,
      freeRuleLabel: null,
      formatted: `S$${rounded.toFixed(2)}`,
      rateHint: "S$1.20 / 30 min (HDB heavy vehicle)",
    };
  }

  // Motorcycle (Y): official HDB per-session rate S$0.65 (Day 07:00-22:30, Night 22:30-07:00)
  if (vehicle === "Y") {
    const paidSessions = new Set<string>();
    let anyFreeBlock = false;
    for (let i = 0; i < blocks; i++) {
      const slotMs = startMs + i * 30 * 60_000;
      const { isoDate, dow, minuteOfDay } = sgtParts(slotMs);
      const isSunOrPh = dow === 0 || SG_PUBLIC_HOLIDAYS.has(isoDate);
      if (freeWin && isSunOrPh && minuteOfDay >= freeWin.startMin && minuteOfDay < freeWin.endMin) {
        anyFreeBlock = true;
        continue;
      }
      if (minuteOfDay >= 7 * 60 && minuteOfDay < 22 * 60 + 30) {
        paidSessions.add(`${isoDate}:day`);
      } else if (minuteOfDay >= 22 * 60 + 30) {
        paidSessions.add(`${isoDate}:night`);
      } else {
        // 00:00-06:59 belongs to the previous calendar date's overnight session
        const prevDate = sgtParts(slotMs - 12 * 3600_000).isoDate;
        paidSessions.add(`${prevDate}:night`);
      }
    }
    const rounded = Math.round(paidSessions.size * 0.65 * 100) / 100;
    const isFreeEntireStay = rounded === 0;
    return {
      totalSgd: rounded,
      isFreeEntireStay,
      hasFreeWindow: anyFreeBlock,
      isCentralArea: isCentral,
      isSunOrPh: startIsSunOrPh,
      freeRuleLabel: freeWin?.label ?? null,
      formatted: isFreeEntireStay ? "FREE" : `S$${rounded.toFixed(2)}`,
      rateHint: isFreeEntireStay
        ? freeWin?.label ?? "Free parking window"
        : paidSessions.size > 1
        ? `S$0.65 / session (${paidSessions.size} sessions)`
        : "S$0.65 / session (HDB motorcycle)",
    };
  }

  let dayTotal = 0;
  let nightSessionTotal = 0;
  let total = 0;
  let anyFreeBlock = false;
  let anyCentralPeakBlock = false;

  const flushNight = () => {
    if (nightSessionTotal > 0) {
      total += hasNightCap ? Math.min(5.0, nightSessionTotal) : nightSessionTotal;
      nightSessionTotal = 0;
    }
  };

  for (let i = 0; i < blocks; i++) {
    const slotMs = startMs + i * 30 * 60_000;
    const { isoDate, dow, minuteOfDay } = sgtParts(slotMs);
    const isSunOrPh = dow === 0 || SG_PUBLIC_HOLIDAYS.has(isoDate);
    const isNight = minuteOfDay >= 22 * 60 + 30 || minuteOfDay < 7 * 60;

    if (freeWin && isSunOrPh && minuteOfDay >= freeWin.startMin && minuteOfDay < freeWin.endMin) {
      flushNight();
      anyFreeBlock = true;
      continue;
    }

    const isCentralPeak =
      isCentral && !isSunOrPh && dow >= 1 && dow <= 6 && minuteOfDay >= 7 * 60 && minuteOfDay < 17 * 60;
    if (isCentralPeak) anyCentralPeakBlock = true;
    const blockCost = isCentralPeak ? 1.2 : 0.6;

    if (isNight) {
      nightSessionTotal += blockCost;
    } else {
      flushNight();
      dayTotal += blockCost;
    }
  }
  flushNight();
  total += dayTotal;

  const rounded = Math.round(total * 100) / 100;
  const isFreeEntireStay = rounded === 0;
  const formatted = isFreeEntireStay ? "FREE" : `S$${rounded.toFixed(2)}`;
  const rateHint = isFreeEntireStay
    ? freeWin?.label ?? "Free parking window"
    : anyCentralPeakBlock
    ? "S$1.20 / 30 min (Central peak est.)"
    : "S$0.60 / 30 min (HDB standard)";

  return {
    totalSgd: rounded,
    isFreeEntireStay,
    hasFreeWindow: anyFreeBlock,
    isCentralArea: isCentral,
    isSunOrPh: startIsSunOrPh,
    freeRuleLabel: freeWin?.label ?? null,
    formatted,
    rateHint,
  };
}

export interface OvernightFeeEstimate {
  allowed: boolean;
  estimate: HdbFeeEstimate;
}

/** Estimate the official HDB overnight session (22:30 SGT -> 07:00 SGT next morning) by vehicle lot type. */
export function estimateOvernightHdbFee(
  cp: Pick<CarparkItem, "lat" | "lon" | "free_parking" | "night_parking">,
  referenceMs: number,
  vehicle: VehicleLotType = "C"
): OvernightFeeEstimate {
  const allowed = (cp.night_parking ?? "").trim().toUpperCase() === "YES";
  const sgt = new Date(referenceMs + 8 * 3600_000);
  const yyyy = sgt.getUTCFullYear();
  const mm = String(sgt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(sgt.getUTCDate()).padStart(2, "0");
  const nightStartMs = Date.parse(`${yyyy}-${mm}-${dd}T22:30:00+08:00`);
  const base = estimateHdbFee(cp, nightStartMs, 510, vehicle);
  const allowedHint =
    vehicle === "Y"
      ? "Whole night 10:30pm–7:00am SGT (S$0.65 / session)"
      : vehicle === "H"
      ? "Selected HVPs · S$1.20 / 30 min (no car S$5 cap)"
      : "Night cap 10:30pm–7:00am SGT (S$5.00 max)";
  return {
    allowed,
    estimate: allowed
      ? { ...base, rateHint: allowedHint }
      : {
          ...base,
          formatted: "Not allowed",
          rateHint: "HDB catalog lists night parking as NO for this car park",
        },
  };
}
