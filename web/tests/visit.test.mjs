import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  appType: "custom",
});
after(() => server.close());
const parking = await server.ssrLoadModule("/src/utils/parking.ts");
const building = { label: "Block 218", lat: 1.326, lon: 103.933, kind: "block" };
const now = Date.parse("2026-09-13T12:10:00+08:00");
const target = "2026-09-13T13:00:00+08:00";

function carpark(id, changes = {}) {
  return {
    carpark_number: id, lat: building.lat, lon: building.lon, short_term_parking: "WHOLE DAY",
    night_parking: "YES", total_lots: 100, lots_available: 20, occupancy_rate: 0.8,
    event_time_utc: "2026-09-13T04:08:00Z", forecast: null, ...changes,
  };
}

function choices(items, mode = "now", targetTime = target, clock = now) {
  return parking.planVisit(items, building, mode, 1, targetTime, clock)
    .map(({ carpark }) => carpark.carpark_number);
}

test("resolves the Bedok example by its real building footprint", () => {
  const file = new URL("../src/data/hdb-blocks.json", import.meta.url);
  const index = JSON.parse(readFileSync(file));
  const entry = index["460218"];
  assert.equal(entry?.[0], "218");
  assert.ok(entry[1] > 1.32 && entry[1] < 1.33);
  assert.ok(entry[2] > 103.93 && entry[2] < 103.94);
});

test("returns at most two available visitor car parks inside the visit radius", () => {
  assert.deepEqual(choices([
    carpark("closed", { short_term_parking: "NO" }), carpark("full", { lots_available: 0 }),
    carpark("stuck", { data_quality_flag: "constant_empty" }), carpark("far", { lon: 103.98 }),
    carpark("old", { event_time_utc: "2026-09-13T03:30:00Z" }), carpark("first"),
    carpark("backup", { lat: 1.327 }), carpark("third", { lat: 1.328 }),
  ]), ["first", "backup"]);
});

test("uses the selected forecast and never fills a vacant backup with live-only data", () => {
  const predicted = carpark("predicted", { lots_available: 0, forecast: {
    estimated_available_lots: 8, predicted_occupancy_rate: 0.92,
  } });
  assert.deepEqual(choices([carpark("live only"), predicted], "forecast"), ["predicted"]);
  assert.deepEqual(choices([predicted], "forecast", "2026-09-13T12:00:00+08:00"), []);
});

test("uses Singapore visitor hours at arrival, including the closing minute", () => {
  const evening = "2026-09-13T19:00:00+08:00";
  const forecast = { estimated_available_lots: 5, predicted_occupancy_rate: 0.95 };
  const items = ["7AM-7PM", "7AM-10.30PM", "WHOLE DAY", null].map((hours, i) =>
    carpark(String(i), { short_term_parking: hours, forecast }));
  assert.deepEqual(choices(items, "forecast", evening), ["1", "2"]);
  assert.deepEqual(choices([carpark("daytime", { night_parking: "NO", forecast })],
    "forecast", "2026-09-13T22:30:00+08:00"), []);
});

test("group recommendations require enough spaces and check hours at the exact event time", () => {
  const items = [
    carpark("too small", { lots_available: 3 }),
    carpark("closes at seven", { short_term_parking: "7AM-7PM" }),
    carpark("fits four", { lots_available: 4 }),
  ];
  const clock = Date.parse("2026-09-13T18:55:00+08:00");
  const fresh = items.map(cp => ({ ...cp, event_time_utc: new Date(clock).toISOString() }));
  assert.deepEqual(parking.planVisit(fresh, building, "now", 1, null, clock,
    { cars: 4, arrival: clock + 5 * 60_000 }).map(r => r.carpark.carpark_number), ["fits four"]);
});

test("shared events round-trip names and Singapore wall time in a fresh browser", async () => {
  const { eventHash, readEvent, eventInstant } = await server.ssrLoadModule("/src/utils/event.ts");
  const invitation = { title: "R&D / Bakti sosial #2", postal: "460218", arrival: "2026-12-05T09:20", cars: 4 };
  assert.deepEqual(readEvent(eventHash(invitation)), invitation);
  assert.equal(eventInstant(invitation.arrival), Date.parse("2026-12-05T01:20:00Z"));
  assert.equal(readEvent("#event?postal=460218&arrival=2026-02-31T09:00&cars=4"), null);
  assert.equal(readEvent("#event?postal=460218&arrival=2026-12-05T09:00&cars=-1"), null);
});

test("an invitation moves from advance planning to a matching forecast and then live parking", async () => {
  const { eventWindow } = await server.ssrLoadModule("/src/utils/event.ts");
  const meta = { input_slot_sgt: "2026-09-13T12:00:00+08:00", supported_horizons_hours: [1,2,3] };
  const eventAt = Date.parse("2026-09-13T14:15:00+08:00");
  assert.equal(eventWindow(eventAt, null, now - 24 * 3600_000).kind, "early");
  assert.deepEqual(eventWindow(eventAt, meta, now), {
    kind: "forecast", horizon: 2, target: "2026-09-13T06:00:00.000Z",
  });
  assert.equal(eventWindow(eventAt, { ...meta, supported_horizons_hours: [1] }, now).kind, "unavailable");
  assert.equal(eventWindow(eventAt, meta, eventAt - 5 * 60_000).kind, "live");
  assert.equal(eventWindow(eventAt, meta, eventAt + 60_000).kind, "past");
});

test("estimates official HDB fees for standard, central peak, Sun/PH free, and overnight cap", async () => {
  const { estimateHdbFee, estimateOvernightHdbFee } = await server.ssrLoadModule("/src/utils/fees.ts");
  const bedok = carpark("B84", { lat: 1.326, lon: 103.933, free_parking: "SUN & PH FR 7AM-10.30PM", night_parking: "YES" });
  const bugis = carpark("ACB", { lat: 1.301, lon: 103.854, free_parking: "NO", night_parking: "YES" });

  // Tuesday 10:00 SGT (2h stay = 4 blocks)
  const tueMorning = Date.parse("2026-12-01T10:00:00+08:00");
  assert.equal(estimateHdbFee(bedok, tueMorning, 120).totalSgd, 2.4);
  assert.equal(estimateHdbFee(bugis, tueMorning, 120).totalSgd, 4.8);

  // Sunday 10:00 SGT -> FREE at Bedok, standard S$2.40 at Bugis (no free_parking, off-peak Sunday)
  const sunMorning = Date.parse("2026-12-06T10:00:00+08:00");
  assert.equal(estimateHdbFee(bedok, sunMorning, 120).isFreeEntireStay, true);
  assert.equal(estimateHdbFee(bedok, sunMorning, 120).formatted, "FREE");
  assert.equal(estimateHdbFee(bugis, sunMorning, 120).totalSgd, 2.4);

  // Christmas Day 2026 (Fri, MOM PH) -> FREE at Bedok
  const xmas = Date.parse("2026-12-25T11:00:00+08:00");
  assert.equal(estimateHdbFee(bedok, xmas, 120).isFreeEntireStay, true);

  // Overnight cap (22:30-07:00 SGT = S$5.00 max when night_parking === YES)
  const night = estimateOvernightHdbFee(bedok, tueMorning);
  assert.equal(night.allowed, true);
  assert.equal(night.estimate.totalSgd, 5.0);
  const noNight = estimateOvernightHdbFee(carpark("D1", { night_parking: "NO" }), tueMorning);
  assert.equal(noNight.allowed, false);
  assert.equal(noNight.estimate.formatted, "Not allowed");

  // Motorcycle (Y): official HDB S$0.65 / session (day 07:00-22:30, night 22:30-07:00), Sun/PH free window
  assert.equal(estimateHdbFee(bedok, tueMorning, 120, "Y").totalSgd, 0.65);
  assert.equal(estimateHdbFee(bugis, tueMorning, 180, "Y").totalSgd, 0.65);
  assert.equal(estimateHdbFee(bedok, sunMorning, 120, "Y").isFreeEntireStay, true);
  assert.equal(estimateOvernightHdbFee(bedok, tueMorning, "Y").estimate.totalSgd, 0.65);
  // Crossing day into night (21:30-23:30 SGT) charges 2 sessions = S$1.30
  const tueLateEvening = Date.parse("2026-12-01T21:30:00+08:00");
  assert.equal(estimateHdbFee(bedok, tueLateEvening, 120, "Y").totalSgd, 1.3);

  // Heavy Vehicle (H): official HDB S$1.20 / 30 min at all times (no Sun/PH free window, no S$5 car cap)
  assert.equal(estimateHdbFee(bedok, tueMorning, 120, "H").totalSgd, 4.8);
  assert.equal(estimateHdbFee(bedok, sunMorning, 120, "H").isFreeEntireStay, false);
  assert.equal(estimateHdbFee(bedok, sunMorning, 120, "H").totalSgd, 4.8);
  assert.equal(estimateOvernightHdbFee(bedok, tueMorning, "H").estimate.totalSgd, 20.4);
});

test("maps P10-P90 bands to plain-English confidence verdicts and ranks Cheapest accurately", () => {
  const safeCp = carpark("SAFE", {
    total_lots: 200, lots_available: 90, occupancy_rate: 0.55,
    forecast: {
      predicted_occupancy_rate: 0.58, estimated_available_lots: 84,
      confidence_band: { occupancy_p10: 0.50, occupancy_p90: 0.68, available_lots_low: 64, available_lots_high: 100, interval_width_pp: 18 },
    },
  });
  const riskCp = carpark("RISK", {
    total_lots: 100, lots_available: 14, occupancy_rate: 0.86,
    forecast: {
      predicted_occupancy_rate: 0.87, estimated_available_lots: 13,
      confidence_band: { occupancy_p10: 0.80, occupancy_p90: 0.94, available_lots_low: 6, available_lots_high: 20, interval_width_pp: 14 },
    },
  });
  const fullCp = carpark("FULL", {
    total_lots: 100, lots_available: 3, occupancy_rate: 0.97,
    forecast: { predicted_occupancy_rate: 0.98, estimated_available_lots: 2 },
  });
  const stuckCp = carpark("STUCK", { data_quality_flag: "constant_full" });

  assert.equal(parking.parkingConfidenceVerdict(safeCp, 1, "forecast").level, "safe");
  assert.equal(parking.parkingConfidenceVerdict(riskCp, 1, "forecast").level, "risk");
  assert.equal(parking.parkingConfidenceVerdict(fullCp, 1, "forecast").level, "full");
  assert.equal(parking.parkingConfidenceVerdict(stuckCp, 1, "forecast").level, "caution");

  // Cheapest preset puts FREE Sun/PH carpark ahead of paid carpark at same location on Sunday
  const sunNoon = Date.parse("2026-12-06T12:00:00+08:00");
  const paid = carpark("PAID", { free_parking: "NO", lots_available: 60, occupancy_rate: 0.4 });
  const free = carpark("FREE", { free_parking: "SUN & PH FR 7AM-10.30PM", lots_available: 55, occupancy_rate: 0.45 });
  const ranked = parking.rankCarparks([paid, free], {
    anchor: building, mode: "now", radiusM: 1500, weights: parking.WEIGHT_PRESETS.cheapest,
    prioritizeCheapest: true, arrivalMs: sunNoon,
  });
  assert.equal(ranked[0].carpark.carpark_number, "FREE");
});

test("searches Singapore MRT stations, malls, and hospitals by name, code, or acronym", async () => {
  const { searchLandmarks, walkingMinutes, SG_LANDMARKS } = await server.ssrLoadModule("/src/utils/landmarks.ts");
  assert.ok(SG_LANDMARKS.length >= 150);
  assert.equal(searchLandmarks("SGH", 3)[0]?.name, "Singapore General Hospital (SGH)");
  assert.equal(searchLandmarks("EW5", 3)[0]?.name, "Bedok MRT");
  assert.equal(searchLandmarks("OTH", 3)[0]?.name, "Our Tampines Hub");
  assert.equal(searchLandmarks("Jewel", 3)[0]?.kind, "mall");
  assert.equal(walkingMinutes(300), 4);
});

test("switches vehicle lot types cleanly between Car C, Motorcycle Y, and Heavy H", () => {
  const mixed = carpark("MIXED", {
    total_lots: 100, lots_available: 20, occupancy_rate: 0.8,
    lots_by_type: {
      Y: { total_lots: 40, lots_available: 32, occupancy_rate: 0.2 },
      H: { total_lots: 10, lots_available: 6, occupancy_rate: 0.4 },
    },
  });
  const carOnly = carpark("CARONLY", { total_lots: 200, lots_available: 150, occupancy_rate: 0.25 });

  assert.equal(parking.vehicleLotView(mixed, "Y")?.lots_available, 32);
  assert.equal(parking.vehicleLotView(carOnly, "Y"), null);

  const bikes = parking.rankCarparks([mixed, carOnly], {
    anchor: building, mode: "forecast", horizon: 1, radiusM: 1500,
    weights: parking.WEIGHT_PRESETS.balanced, vehicle: "Y",
  });
  assert.deepEqual(bikes.map((r) => r.carpark.carpark_number), ["MIXED"]);
  assert.equal(bikes[0].usedForecast, false);
});

test("projects Motorcycle Y and Heavy H ML forecasts cleanly across ranking and verdicts", () => {
  const forecastedBike = carpark("BK1", {
    total_lots: 100, lots_available: 10, occupancy_rate: 0.9,
    lots_by_type: {
      Y: {
        total_lots: 60, lots_available: 42, occupancy_rate: 0.3,
        forecast: {
          eligibility: "eligible",
          in_trained_cohort: true,
          predicted_occupancy_rate: 0.25,
          estimated_available_lots: 45,
          predicted_delta_lots: 3,
          confidence_band: {
            occupancy_p10: 0.20,
            occupancy_p90: 0.35,
            available_lots_low: 39,
            available_lots_high: 48,
            interval_width_pp: 15,
          },
          horizons: {
            "1h": { horizon_hours: 1, target_slot_sgt: "", predicted_occupancy_rate: 0.25, estimated_available_lots: 45, predicted_delta_lots: 3, confidence_band: null },
            "3h": { horizon_hours: 3, target_slot_sgt: "", predicted_occupancy_rate: 0.30, estimated_available_lots: 42, predicted_delta_lots: 0, confidence_band: null },
          },
        },
      },
    },
  });

  const proj = parking.projectCarparkForVehicle(forecastedBike, "Y");
  assert.ok(proj);
  assert.equal(proj.total_lots, 60);
  assert.equal(proj.lots_available, 42);
  assert.equal(parking.forecastAvailableLots(proj, 1), 45);
  assert.equal(parking.forecastAvailableLots(proj, 3), 42);
  assert.equal(parking.parkingConfidenceVerdict(proj, 1, "forecast").level, "safe");

  const ranked = parking.rankCarparks([forecastedBike], {
    anchor: building, mode: "forecast", horizon: 1, radiusM: 1500,
    weights: parking.WEIGHT_PRESETS.balanced, vehicle: "Y",
  });
  assert.equal(ranked[0].usedForecast, true);
  assert.equal(ranked[0].carpark.lots_available, 42);
});
