import type { ForecastHorizon, ForecastMeta } from "../api";
import { addHoursIso } from "./parking";

export interface ParkingEvent {
  title: string;
  postal: string;
  arrival: string;
  cars: number;
}

export function eventInstant(arrival: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(arrival)) return NaN;
  const instant = Date.parse(arrival + ":00+08:00");
  if (!Number.isFinite(instant)) return NaN;
  // Date.parse normalises impossible dates such as February 31.
  const local = new Date(instant + 8 * 3600_000).toISOString().slice(0, 16);
  return local === arrival ? instant : NaN;
}

export function eventHash(event: ParkingEvent): string {
  const params = new URLSearchParams({
    postal: event.postal, arrival: event.arrival, cars: String(event.cars),
  });
  if (event.title) params.set("title", event.title);
  return "#event?" + params.toString();
}

export function readEvent(hash: string): ParkingEvent | null {
  if (!hash.startsWith("#event?")) return null;
  const params = new URLSearchParams(hash.slice(7));
  const postal = params.get("postal") ?? "";
  const arrival = params.get("arrival") ?? "";
  const carCount = params.get("cars") ?? "1";
  const title = (params.get("title") ?? "").trim();
  if (!/^\d{6}$/.test(postal) || !Number.isFinite(eventInstant(arrival)) ||
      !/^[1-9]\d{0,2}$/.test(carCount) || title.length > 100) return null;
  return { postal, title, arrival, cars: Number(carCount) };
}

type EventWindow =
  | { kind: "early" | "live" | "past" | "unavailable" }
  | { kind: "forecast"; horizon: ForecastHorizon; target: string };

export function eventWindow(arrival: number, meta: ForecastMeta | null, now: number): EventWindow {
  const minutes = (arrival - now) / 60_000;
  if (minutes <= 0) return { kind: "past" };
  if (minutes <= 15) return { kind: "live" };
  if (minutes > 180) return { kind: "early" };

  let closest: EventWindow = { kind: "unavailable" };
  let gap = Infinity;
  for (const horizon of [1, 2, 3] as const) {
    if (meta?.supported_horizons_hours && !meta.supported_horizons_hours.includes(horizon)) continue;
    const target = addHoursIso(meta?.input_slot_sgt, horizon) ?? addHoursIso(meta?.target_slot_sgt, horizon - 1);
    if (!target || Date.parse(target) <= now) continue;
    const distance = Math.abs(arrival - Date.parse(target));
    if (distance <= 30 * 60_000 && distance < gap) {
      closest = { kind: "forecast", horizon, target };
      gap = distance;
    }
  }
  return closest;
}
