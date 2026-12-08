import type {
  HealthResponse,
  ModelHealthResponse,
  SummaryResponse,
  TrafficLiveResponse,
} from "../api";

export type HealthLevel = "healthy" | "warning" | "critical" | "standby";

export interface SubsystemCheck {
  id: string;
  subsystem: string;
  component: string;
  metric: string;
  slaTarget: string;
  state: HealthLevel;
  stateLabel: string;
}

export interface OverallHealthSummary {
  level: HealthLevel;
  label: string;
  healthyCount: number;
  warningCount: number;
  criticalCount: number;
  standbyCount: number;
  totalChecks: number;
}

export function computeIsoAgeSeconds(
  iso: string | null | undefined,
  nowMs = Date.now()
): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.round((nowMs - parsed) / 1000));
}

export function formatAgeSeconds(ageSeconds: number | null | undefined): string {
  if (ageSeconds === null || ageSeconds === undefined || !Number.isFinite(ageSeconds)) {
    return "N/A";
  }
  const sec = Math.max(0, Math.round(ageSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  if (hrs < 48) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h`;
}

export function resolveFeedAgeSeconds(
  health: HealthResponse | null,
  summary: SummaryResponse | null,
  nowMs = Date.now()
): number | null {
  if (typeof health?.live_data?.age_seconds === "number") {
    return Math.max(0, Math.round(health.live_data.age_seconds));
  }
  if (typeof health?.freshness_age_seconds === "number") {
    return Math.max(0, Math.round(health.freshness_age_seconds));
  }
  const sourceIso =
    health?.live_data?.source_time_utc ??
    health?.source_time_utc ??
    summary?.source_time_utc;
  return computeIsoAgeSeconds(sourceIso, nowMs);
}

export function resolveObservedCarparks(
  health: HealthResponse | null,
  summary: SummaryResponse | null
): number {
  return (
    health?.live_data?.carparks_observed ??
    health?.carparks_observed ??
    summary?.carparks_observed ??
    0
  );
}

export function resolveDriftSummaryLabel(
  drift: ModelHealthResponse["drift_report"] | null | undefined
): { label: string; level: HealthLevel } {
  if (!drift) return { label: "Checking gate", level: "standby" };
  if (drift.retrain_recommended) {
    return { label: "Retrain flagged", level: "critical" };
  }
  const predPsi = drift.prediction_drift?.psi;
  const completenessPct =
    typeof drift.feature_completeness_ratio === "number"
      ? drift.feature_completeness_ratio * 100
      : null;
  if (
    (drift.priority_tier && drift.priority_tier !== "none") ||
    (typeof predPsi === "number" && predPsi >= 0.15) ||
    (completenessPct !== null && completenessPct < 95)
  ) {
    return {
      label: drift.cooldown?.in_cooldown ? "Cooldown watch" : "Drift warning",
      level: "warning",
    };
  }
  return { label: "Drift gate clear", level: "healthy" };
}

export function buildSubsystemChecks(params: {
  health: HealthResponse | null;
  summary: SummaryResponse | null;
  modelHealth: ModelHealthResponse | null;
  traffic: TrafficLiveResponse | null;
  nowMs?: number;
}): SubsystemCheck[] {
  const { health, summary, modelHealth, traffic, nowMs = Date.now() } = params;
  const checks: SubsystemCheck[] = [];

  // 1. Live HDB Availability Ingest (5m Timer → ADLS Bronze)
  const feedAge = resolveFeedAgeSeconds(health, summary, nowMs);
  const observedCp = resolveObservedCarparks(health, summary);
  const liveAvailable =
    health?.live_data?.available ?? (observedCp > 0 || summary?.source_time_utc != null);

  let ingestState: HealthLevel = "standby";
  let ingestLabel = "Checking";
  if (health || summary) {
    if (!liveAvailable || (feedAge !== null && feedAge > 1200) || observedCp < 1000) {
      ingestState = "critical";
      ingestLabel = "Degraded";
    } else if ((feedAge !== null && feedAge > 600) || observedCp < 1800) {
      ingestState = "warning";
      ingestLabel = "Delayed";
    } else {
      ingestState = "healthy";
      ingestLabel = "Healthy";
    }
  }
  checks.push({
    id: "hdb-ingest",
    subsystem: "Live HDB Availability Ingest",
    component: "Azure Functions Timer (5m) → ADLS Bronze",
    metric:
      observedCp > 0
        ? `${observedCp.toLocaleString()} sites · age ${formatAgeSeconds(feedAge)}`
        : "Waiting for telemetry",
    slaTarget: "Age ≤ 10m · ≥ 1,800 sites",
    state: ingestState,
    stateLabel: ingestLabel,
  });

  // 2. Event-Driven Silver & Serving Pipeline (24h Continuity)
  const trend = summary?.recent_24h_trend ?? [];
  const observedCounts = trend
    .map((pt) => pt.carparks_observed)
    .filter((n) => typeof n === "number" && n > 0);
  const slots24 = observedCounts.length;
  const minCp24 = slots24 > 0 ? Math.min(...observedCounts) : 0;
  const maxCp24 = slots24 > 0 ? Math.max(...observedCounts) : 0;

  let pipelineState: HealthLevel = "standby";
  let pipelineLabel = "Checking";
  if (summary) {
    if (slots24 >= 23 && minCp24 >= 1800) {
      pipelineState = "healthy";
      pipelineLabel = "Healthy";
    } else if (slots24 >= 18 && minCp24 >= 1200) {
      pipelineState = "warning";
      pipelineLabel = "Partial Gaps";
    } else {
      pipelineState = "critical";
      pipelineLabel = "Degraded";
    }
  }
  checks.push({
    id: "silver-serving",
    subsystem: "Event-Driven Silver & Serving",
    component: "Event Grid → Storage Queue → 169h Cache",
    metric:
      slots24 > 0
        ? `${slots24}/24h slots · ${minCp24.toLocaleString()}–${maxCp24.toLocaleString()} cp/hr`
        : "No 24h series",
    slaTarget: "≥ 23/24h continuous slots",
    state: pipelineState,
    stateLabel: pipelineLabel,
  });

  // 3. Hourly ML Inference (Car C)
  const fcHealth = health?.forecast;
  const fcSummary = summary?.forecast_summary;
  const scoredCount =
    fcHealth?.scored_count ?? fcHealth?.scored_carparks ?? fcSummary?.scored_count ?? 0;
  const isExpired = fcHealth?.is_expired ?? fcSummary?.is_expired ?? null;
  const horizons = (
    fcHealth?.supported_horizons_hours ??
    fcSummary?.supported_horizons_hours ??
    modelHealth?.active_model?.supported_horizons_hours ??
    [1]
  )
    .map((h) => `+${h}h`)
    .join("/");
  const hasBands =
    fcHealth?.has_confidence_bands ?? fcSummary?.has_confidence_bands ?? false;

  let fcState: HealthLevel = "standby";
  let fcLabel = "Checking";
  if (fcHealth || fcSummary) {
    if (scoredCount === 0) {
      fcState = "critical";
      fcLabel = "Unavailable";
    } else if (isExpired === true || scoredCount < 1800) {
      fcState = "warning";
      fcLabel = isExpired ? "Slot Expired" : "Low Coverage";
    } else {
      fcState = "healthy";
      fcLabel = "Healthy";
    }
  }
  checks.push({
    id: "ml-inference-car",
    subsystem: "Hourly ML Inference (Car\u00A0C)",
    component: "LightGBM v2 Ensemble + P10–P90 Quantiles",
    metric:
      scoredCount > 0
        ? `${scoredCount.toLocaleString()} scored · ${horizons}${hasBands ? " · P10–P90" : ""}`
        : "No active batch forecast",
    slaTarget: "Active · ≥ 1,800 scored",
    state: fcState,
    stateLabel: fcLabel,
  });

  // 4. Multi-Vehicle Auxiliary Scoring (Motorcycle Y & Heavy H dynamic cohorts)
  const auxTypes = modelHealth?.aux_models?.lot_types;
  const moto = auxTypes?.Y;
  const heavy = auxTypes?.H;
  const motoScored = moto?.live_scored_count ?? 0;
  const motoCohort = moto?.cohort_size ?? moto?.live_total_carparks ?? 0;
  const heavyScored = heavy?.live_scored_count ?? 0;
  const heavyCohort = heavy?.cohort_size ?? heavy?.live_total_carparks ?? 0;

  let auxState: HealthLevel = "standby";
  let auxLabel = "Standby";
  if (auxTypes && (moto || heavy)) {
    const motoOk = motoCohort > 0 && motoScored >= motoCohort;
    const heavyOk = heavyCohort > 0 && heavyScored >= heavyCohort;
    if (motoOk && heavyOk) {
      auxState = "healthy";
      auxLabel = "Healthy";
    } else if (motoScored > 0 || heavyScored > 0) {
      auxState = "warning";
      auxLabel = "Partial Cohort";
    } else {
      auxState = "warning";
      auxLabel = "Warming Up";
    }
  }
  checks.push({
    id: "ml-inference-aux",
    subsystem: "Auxiliary Forecasts (Y\u00A0/\u00A0H)",
    component: "Dedicated LightGBM Moto & Heavy Models",
    metric:
      moto || heavy
        ? `Y: ${motoScored}/${motoCohort} dynamic · H: ${heavyScored}/${heavyCohort} dynamic`
        : "Awaiting aux registry",
    slaTarget: "100% dynamic cohort",
    state: auxState,
    stateLabel: auxLabel,
  });

  // 5. Closed-Loop 3-Tier Drift Gate
  const drift = modelHealth?.drift_report;
  const predPsi = drift?.prediction_drift?.psi;
  const completenessPct =
    typeof drift?.feature_completeness_ratio === "number"
      ? drift.feature_completeness_ratio * 100
      : null;
  const evalHours = drift?.performance?.evaluated_hours ?? 0;
  const driftSummary = resolveDriftSummaryLabel(drift);

  checks.push({
    id: "drift-gate",
    subsystem: "Closed-Loop 3-Tier Drift Gate",
    component: "ADLS Drift Monitor + ADF Daily Gate",
    metric: drift
      ? `PSI ${typeof predPsi === "number" ? predPsi.toFixed(3) : "-"} · ${
          completenessPct !== null ? `${completenessPct.toFixed(1)}%` : "-"
        } complete · ${evalHours}h`
      : "No drift report loaded",
    slaTarget: "PSI < 0.20 · ≥ 95% complete",
    state: driftSummary.level,
    stateLabel:
      driftSummary.level === "healthy"
        ? "All Tiers Clear"
        : driftSummary.label === "Cooldown watch"
        ? "Cooldown Watch"
        : driftSummary.label === "Retrain flagged"
        ? "Retrain Flagged"
        : driftSummary.label === "Drift warning"
        ? "Drift Warning"
        : "Standby",
  });

  // 6. NEA Rainfall Enrichment Feed
  const weather = health?.weather ?? summary?.weather;
  const weatherAge = computeIsoAgeSeconds(weather?.fetched_at_utc, nowMs);
  let weatherState: HealthLevel = "standby";
  let weatherLabel = "Standby";
  if (weather) {
    if (weatherAge !== null && weatherAge > 2400) {
      weatherState = "warning";
      weatherLabel = "Stale Cache";
    } else {
      weatherState = "healthy";
      weatherLabel = "Healthy";
    }
  }
  checks.push({
    id: "nea-weather",
    subsystem: "NEA Rainfall Enrichment Feed",
    component: "data.gov.sg Rainfall → Serving Cache",
    metric: weather
      ? `${weather.station_count ?? 0} stn · ${weather.rainfall_island_mean_mm.toFixed(1)} mm/h (${
          weather.is_raining ? "Rain" : "Dry"
        })`
      : "Weather cache unavailable",
    slaTarget: "Active · age ≤ 30m",
    state: weatherState,
    stateLabel: weatherLabel,
  });

  // 7. LTA DataMall Traffic & Taxi Feed
  const trafficAge = computeIsoAgeSeconds(traffic?.fetched_at_utc, nowMs);
  let trafficState: HealthLevel = "standby";
  let trafficLabel = "Standby";
  if (traffic) {
    if (!traffic.lta_enabled) {
      trafficState = "standby";
      trafficLabel = "Disabled";
    } else if (traffic.sampled_links === 0) {
      trafficState = "warning";
      trafficLabel = "No Links";
    } else if (trafficAge !== null && trafficAge > 2400) {
      trafficState = "warning";
      trafficLabel = "Stale Feed";
    } else {
      trafficState = "healthy";
      trafficLabel = "Healthy";
    }
  }
  checks.push({
    id: "lta-traffic",
    subsystem: "LTA DataMall Traffic & Taxi",
    component: "Speedbands v3 + Incidents → Serving",
    metric:
      traffic && traffic.lta_enabled
        ? `${traffic.sampled_links.toLocaleString()} links · ${
            traffic.overall_avg_kmh !== null ? `${traffic.overall_avg_kmh.toFixed(1)} km/h` : "-"
          } · ${traffic.incidents_count} inc.`
        : traffic
        ? "LTA feed not configured"
        : "Loading traffic telemetry",
    slaTarget: "Enabled · age ≤ 30m",
    state: trafficState,
    stateLabel: trafficLabel,
  });

  // 8. 72h Sensor Data Quality Guard
  const dq = summary?.data_quality;
  const stuckFull = dq?.constant_full_carparks ?? 0;
  const stuckEmpty = dq?.constant_empty_carparks ?? 0;
  const okSensors = Math.max(0, observedCp - stuckFull - stuckEmpty);
  const okPct = observedCp > 0 ? (okSensors / observedCp) * 100 : null;

  let dqState: HealthLevel = "standby";
  let dqLabel = "Checking";
  if (dq && observedCp > 0 && okPct !== null) {
    if (okPct >= 95) {
      dqState = "healthy";
      dqLabel = "Healthy";
    } else if (okPct >= 85) {
      dqState = "warning";
      dqLabel = "Elevated Noise";
    } else {
      dqState = "critical";
      dqLabel = "High Fault Rate";
    }
  }
  checks.push({
    id: "sensor-dq",
    subsystem: "Live Sensor Quality Guard (72h)",
    component: "Rolling Static-Sensor Quarantine Filter",
    metric:
      dq && observedCp > 0 && okPct !== null
        ? `${okSensors.toLocaleString()} ok (${okPct.toFixed(1)}%) · ${stuckFull} full · ${stuckEmpty} empty`
        : "Waiting for 72h quality audit",
    slaTarget: "≥ 95% dynamic sensors",
    state: dqState,
    stateLabel: dqLabel,
  });

  return checks;
}

export function computeOverallHealth(checks: SubsystemCheck[]): OverallHealthSummary {
  let healthyCount = 0;
  let warningCount = 0;
  let criticalCount = 0;
  let standbyCount = 0;

  for (const c of checks) {
    if (c.state === "healthy") healthyCount += 1;
    else if (c.state === "warning") warningCount += 1;
    else if (c.state === "critical") criticalCount += 1;
    else standbyCount += 1;
  }

  let level: HealthLevel = "standby";
  let label = "Checking Telemetry";
  if (criticalCount > 0) {
    level = "critical";
    label = "Action Required";
  } else if (warningCount > 0) {
    level = "warning";
    label = "Attention Needed";
  } else if (healthyCount > 0) {
    level = "healthy";
    label = "All Systems Operational";
  }

  return {
    level,
    label,
    healthyCount,
    warningCount,
    criticalCount,
    standbyCount,
    totalChecks: checks.length,
  };
}
