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
