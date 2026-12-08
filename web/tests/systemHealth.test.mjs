import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
  appType: "custom",
});
after(() => server.close());

const sh = await server.ssrLoadModule("/src/utils/systemHealth.ts");

const NOW_MS = Date.parse("2026-12-08T10:00:00Z");

function makeHealthyPayload() {
  return {
    nowMs: NOW_MS,
    health: {
      status: "ok",
      server_time_utc: "2026-12-08T10:00:00+00:00",
      live_data: {
        available: true,
        source_time_utc: "2026-12-08T09:56:00+00:00",
        age_seconds: 240,
        carparks_observed: 1995,
      },
      forecast: {
        available: true,
        input_slot_sgt: "2026-12-08T17:00:00+08:00",
        target_slot_sgt: "2026-12-08T18:00:00+08:00",
        is_expired: false,
        scored_count: 1960,
        supported_horizons_hours: [1, 2, 3],
        has_confidence_bands: true,
      },
      weather: {
        timestamp_sgt: "2026-12-08T17:55:00+08:00",
        fetched_at_utc: "2026-12-08T09:55:00+00:00",
        station_count: 62,
        raining_stations: 0,
        rainfall_island_mean_mm: 0.0,
        is_raining: 0,
      },
    },
    summary: {
      source_time_utc: "2026-12-08T09:56:00+00:00",
      carparks_observed: 1995,
      total_lots: 320000,
      lots_available: 190000,
      capacity_weighted_occupancy: 0.406,
      near_full_carparks: 80,
      ample_availability_carparks: 1200,
      data_quality: {
        window_hours: 72,
        min_observed_hours: 48,
        constant_full_carparks: 14,
        constant_empty_carparks: 6,
        sample_constant_full_ids: ["A1", "B2"],
      },
      forecast_summary: null,
      recent_24h_trend: Array.from({ length: 24 }, (_, idx) => ({
        hour_slot_sgt: `2026-12-08T${String(idx).padStart(2, "0")}:00:00+08:00`,
        carparks_observed: 1990,
        total_lots: 320000,
        lots_available: 185000,
        occupancy_rate: 0.42,
      })),
      gold_analytics: null,
    },
    modelHealth: {
      active_model: {
        model_version: "v2",
        model_type: "LightGBM",
        model_format: "joblib",
        model_blob: "models/latest.joblib",
        registered_at_utc: "2026-12-01T00:00:00Z",
        features: ["a", "b"],
        cohort_size: 1960,
        supported_horizons_hours: [1, 2, 3],
        validation: null,
        test: null,
        model_comparison: null,
        promotion_decision: null,
      },
      aux_models: {
        lot_types: {
          Y: { live_scored_count: 640, live_total_carparks: 680, cohort_size: 640 },
          H: { live_scored_count: 250, live_total_carparks: 270, cohort_size: 250 },
        },
      },
      drift_report: {
        evaluated_at_utc: "2026-12-08T09:05:00Z",
        validation_baseline_mae_pp: 2.34,
        model_age_hours: 120,
        feature_completeness_ratio: 0.992,
        performance: {
          status: "healthy",
          evaluated_hours: 24,
          scored_pairs: 45000,
          live_mae_pp: 2.41,
          live_rmse_pp: 3.9,
          live_persistence_mae_pp: 3.2,
          beats_persistence: true,
        },
        input_drift: { psi_by_feature: {}, critical_features: [], warning_features: [] },
        prediction_drift: { psi: 0.04, status: "stable" },
        cooldown: { in_cooldown: false, last_attempt_utc: null, cooldown_hours: 48 },
        priority_tier: "none",
        trigger_reasons: [],
        retrain_recommended: false,
      },
    },
    traffic: {
      lta_enabled: true,
      fetched_at_utc: "2026-12-08T09:57:00+00:00",
      sampled_links: 2400,
      congested_links_pct: 6.2,
      overall_avg_kmh: 48.5,
      expressway_avg_kmh: 72.1,
      arterial_avg_kmh: 39.4,
      incidents_count: 3,
      incidents: [],
      congested_segments: [],
      taxi_count_island: 2800,
    },
  };
}

test("formatAgeSeconds formats seconds, minutes, hours, and handles nulls", () => {
  assert.equal(sh.formatAgeSeconds(null), "N/A");
  assert.equal(sh.formatAgeSeconds(42), "42s");
  assert.equal(sh.formatAgeSeconds(245), "4m 5s");
  assert.equal(sh.formatAgeSeconds(3720), "1h 2m");
});

test("reports All Systems Operational when all 8 subsystems meet SLA", () => {
  const checks = sh.buildSubsystemChecks(makeHealthyPayload());
  const overall = sh.computeOverallHealth(checks);
  assert.equal(checks.length, 8);
  assert.equal(overall.level, "healthy");
  assert.equal(overall.healthyCount, 8);
  assert.equal(overall.warningCount, 0);
  assert.equal(overall.criticalCount, 0);
  assert.equal(overall.label, "All Systems Operational");
});

test("flags warning when live feed is delayed or forecast slot is expired", () => {
  const payload = makeHealthyPayload();
  payload.health.live_data.age_seconds = 900; // 15m > 10m SLA
  payload.health.forecast.is_expired = true;
  const checks = sh.buildSubsystemChecks(payload);
  const overall = sh.computeOverallHealth(checks);
  assert.equal(checks.find((c) => c.id === "hdb-ingest").state, "warning");
  assert.equal(checks.find((c) => c.id === "ml-inference-car").state, "warning");
  assert.equal(overall.level, "warning");
  assert.equal(overall.label, "Attention Needed");
});

test("flags critical when drift monitor recommends retraining", () => {
  const payload = makeHealthyPayload();
  payload.modelHealth.drift_report.retrain_recommended = true;
  payload.modelHealth.drift_report.priority_tier = "tier1_performance";
  const checks = sh.buildSubsystemChecks(payload);
  const overall = sh.computeOverallHealth(checks);
  assert.equal(checks.find((c) => c.id === "drift-gate").state, "critical");
  assert.equal(overall.level, "critical");
  assert.equal(overall.label, "Action Required");
});

test("handles null loading telemetry cleanly as standby", () => {
  const checks = sh.buildSubsystemChecks({
    health: null,
    summary: null,
    modelHealth: null,
    traffic: null,
    nowMs: NOW_MS,
  });
  const overall = sh.computeOverallHealth(checks);
  assert.equal(checks.length, 8);
  assert.equal(overall.level, "standby");
  assert.equal(overall.standbyCount, 8);
});

test("keeps KPI drift label consistent with SLA table during 48h cooldown", () => {
  const payload = makeHealthyPayload();
  payload.modelHealth.drift_report.priority_tier = "tier1_performance";
  payload.modelHealth.drift_report.cooldown.in_cooldown = true;
  const label = sh.resolveDriftSummaryLabel(payload.modelHealth.drift_report);
  const checks = sh.buildSubsystemChecks(payload);
  assert.equal(label.label, "Cooldown watch");
  assert.equal(label.level, "warning");
  assert.equal(checks.find((c) => c.id === "drift-gate").stateLabel, "Cooldown Watch");
});

test("evaluates auxiliary Y/H health against trained dynamic cohort size", () => {
  const payload = makeHealthyPayload();
  payload.modelHealth.aux_models.lot_types = {
    Y: { live_scored_count: 11, live_total_carparks: 206, cohort_size: 10 },
    H: { live_scored_count: 4, live_total_carparks: 207, cohort_size: 4 },
  };
  const okChecks = sh.buildSubsystemChecks(payload);
  assert.equal(okChecks.find((c) => c.id === "ml-inference-aux").state, "healthy");

  payload.modelHealth.aux_models.lot_types.Y.live_scored_count = 3;
  const partialChecks = sh.buildSubsystemChecks(payload);
  assert.equal(partialChecks.find((c) => c.id === "ml-inference-aux").state, "warning");
});
