export const API_BASE = (
  import.meta.env.VITE_API_BASE_URL ||
  "https://func-hdb-parking-hyh8ghazbjgzfnab.eastasia-01.azurewebsites.net/api"
).replace(/\/$/, "");

export type ForecastHorizon = 1 | 2 | 3;
export type VehicleLotType = "C" | "Y" | "H";

export interface LotTypeSnapshot {
  total_lots: number;
  lots_available: number;
  occupancy_rate: number | null;
  forecast?: ForecastFields | null;
}

export interface ConfidenceBand {
  occupancy_p10: number;
  occupancy_p90: number;
  available_lots_low: number;
  available_lots_high: number;
  interval_width_pp: number;
}

export interface HorizonForecast {
  horizon_hours: ForecastHorizon;
  target_slot_sgt: string;
  predicted_occupancy_rate: number;
  estimated_available_lots: number;
  predicted_delta_lots: number;
  confidence_band: ConfidenceBand | null;
}

export interface ExplanationFactor {
  feature: string;
  label: string;
  impact_pp: number;
  direction: "tighter" | "more_available" | string;
}

export interface ForecastExplanation {
  base_occupancy_pct: number | null;
  summary: string;
  top_factors: ExplanationFactor[];
}

export interface ForecastFields {
  eligibility: "eligible" | "out_of_cohort_scored" | "insufficient_history" | string;
  in_trained_cohort: boolean;
  predicted_occupancy_rate: number | null;
  estimated_available_lots: number | null;
  predicted_delta_lots?: number | null;
  confidence_band?: ConfidenceBand | null;
  horizons?: Partial<Record<"1h" | "2h" | "3h", HorizonForecast>> | null;
  explanation?: ForecastExplanation | null;
}

export interface DataQualityDetail {
  flag: "constant_full" | "constant_empty" | string;
  observed_hours_checked: number;
  min_occupancy: number;
  max_occupancy: number;
  reason?: string;
}

export interface WeatherSnapshot {
  timestamp_sgt: string | null;
  fetched_at_utc?: string | null;
  station_count?: number;
  raining_stations?: number;
  rainfall_island_mean_mm: number;
  rainfall_max_mm?: number;
  is_raining: number;
}

export interface CarparkItem {
  carpark_number: string;
  address: string | null;
  lat: number | null;
  lon: number | null;
  car_park_type: string | null;
  type_of_parking_system: string | null;
  short_term_parking: string | null;
  free_parking: string | null;
  night_parking: string | null;
  car_park_decks: number | null;
  gantry_height: number | null;
  total_lots: number | null;
  lots_available: number | null;
  occupancy_rate: number | null;
  event_time_utc: string | null;
  data_quality_flag?: "ok" | "constant_full" | "constant_empty" | string;
  data_quality_detail?: DataQualityDetail | null;
  lots_by_type?: Partial<Record<"Y" | "H", LotTypeSnapshot>> | null;
  forecast: ForecastFields | null;
  distance_m?: number;
  ranking_score?: number;
  ranking_basis?: string;
}

export interface ForecastMeta {
  input_slot_sgt: string | null;
  target_slot_sgt: string | null;
  issued_at_utc: string | null;
  is_expired: boolean | null;
  model_version: string | null;
  model_type: string | null;
  supported_horizons_hours?: number[];
  has_confidence_bands?: boolean;
}

export interface CarparksResponse {
  source_time_utc: string | null;
  forecast_meta: ForecastMeta | null;
  total: number;
  offset: number;
  limit: number;
  items: CarparkItem[];
}

export interface HistoryPoint {
  hour_slot_sgt: string;
  total_lots: number | null;
  lots_available: number | null;
  occupancy_rate: number | null;
  missing: boolean;
  predicted_occupancy_rate?: number | null;
  predicted_available_lots?: number | null;
}

export interface ForecastAccuracySummary {
  paired_hours: number;
  mae_lots: number | null;
  mae_pp: number | null;
}

export interface HistoryResponse {
  carpark_number: string;
  hours_requested: number;
  observed_hours: number;
  missing_hours: number;
  latest_slot_sgt: string;
  forecast_accuracy?: ForecastAccuracySummary | null;
  series: HistoryPoint[];
}

export interface AlternativesResponse {
  origin: { carpark_number: string | null; lat: number; lon: number };
  radius_m: number;
  source_time_utc: string | null;
  excluded_constant_full_count?: number;
  note: string;
  alternatives: CarparkItem[];
}

export interface DataQualitySummary {
  window_hours: number;
  min_observed_hours: number;
  constant_full_carparks: number;
  constant_empty_carparks: number;
  sample_constant_full_ids: string[];
}

export interface SummaryResponse {
  source_time_utc: string | null;
  carparks_observed: number;
  total_lots: number;
  lots_available: number;
  capacity_weighted_occupancy: number | null;
  near_full_carparks: number;
  ample_availability_carparks: number;
  weather?: WeatherSnapshot | null;
  data_quality?: DataQualitySummary | null;
  forecast_summary: {
    input_slot_sgt: string | null;
    target_slot_sgt: string | null;
    is_expired: boolean | null;
    scored_count: number;
    cohort_scored_count: number;
    model_version: string | null;
    model_type: string | null;
    supported_horizons_hours?: number[];
    has_confidence_bands?: boolean;
  } | null;
  recent_24h_trend: Array<{
    hour_slot_sgt: string;
    carparks_observed: number;
    total_lots: number;
    lots_available: number;
    occupancy_rate: number | null;
  }>;
  gold_analytics: {
    generated_at_utc: string;
    source: string;
    cetas_version: string;
    overview: {
      total_hours: number;
      first_slot_sgt: string;
      last_slot_sgt: string;
      avg_island_occupancy_pct: number;
    };
    diurnal_profile: Array<{
      day_of_week: number;
      is_weekend: boolean | number;
      hour_of_day_sgt: number;
      sample_rows: number;
      avg_occupancy_pct: number;
    }>;
    top_high_pressure_carparks: Array<{
      carpark_number: string;
      address: string;
      car_park_type: string;
      avg_total_lots: number;
      avg_occupancy_pct: number;
      peak_occupancy_pct: number;
      pct_hours_near_full: number;
    }>;
    top_low_pressure_carparks: Array<{
      carpark_number: string;
      address: string;
      car_park_type: string;
      avg_total_lots: number;
      avg_occupancy_pct: number;
      peak_occupancy_pct: number;
      pct_hours_near_full: number;
    }>;
    parking_type_summary: Array<{
      car_park_type: string;
      unique_carparks: number;
      observed_rows: number;
      avg_occupancy_pct: number;
    }>;
  } | null;
}

export interface MultiHorizonMetricBlock {
  val?: {
    rows: number;
    occupancy_mae_pp: number;
    occupancy_rmse_pp: number;
    r2: number;
    available_lots_mae: number;
  };
  test?: {
    rows: number;
    occupancy_mae_pp: number;
    occupancy_rmse_pp: number;
    r2: number;
    available_lots_mae: number;
  };
  test_persistence?: {
    occupancy_mae_pp: number;
    occupancy_rmse_pp: number;
    r2: number;
    available_lots_mae: number;
  };
  test_quantiles?: {
    rows: number;
    empirical_coverage_80_pct: number;
    mean_interval_width_pp: number;
  };
}

export interface AuxLotModelSummary {
  lot_type: "Y" | "H" | string;
  lot_type_label: string;
  promoted: boolean;
  model_version: string;
  winning_candidate: string;
  feature_count: number;
  cohort_size: number;
  total_observed_carparks?: number;
  dynamic_sensor_share_pct?: number;
  cohort_sample?: string[];
  excluded_static_sensors?: {
    constant_full_count?: number;
    constant_empty_count?: number;
    static_season_count?: number;
  };
  val_mae_pp: number;
  test_mae_pp: number;
  test_r2: number;
  test_available_lots_mae: number;
  test_persistence_mae_pp: number;
  test_mae_gain_vs_persistence_pct: number;
  ablation_val_27f_mae_pp?: number;
  ablation_val_29f_local_rain_mae_pp?: number;
  rainfall_gain_share_pct: number;
  multi_horizon_test_mae_pp?: Record<string, number>;
  coverage_80_test_pct?: Record<string, number>;
  top_features?: Array<[string, number]>;
  live_scored_count?: number | null;
  live_total_carparks?: number | null;
}

export interface ModelHealthResponse {
  active_model: {
    model_version: string;
    model_type: string;
    model_format: string;
    model_blob: string;
    registered_at_utc: string | null;
    features: string[];
    cohort_size: number;
    cohort_scope?: string | null;
    supported_horizons_hours?: number[];
    enrichment_sources?: {
      hdb_catalog_carparks?: number;
      sg_public_holidays_enabled?: boolean;
      nea_rainfall_hours_loaded?: number;
    } | null;
    live_compaction?: {
      total_date_partitions?: number;
      rows_written_this_run?: number;
      available_dates_sgt?: string[];
    } | null;
    excluded_static_carparks?: {
      constant_full_count?: number;
      constant_empty_count?: number;
    } | null;
    feature_importance_gain_pct?: Record<string, number> | null;
    multi_horizon?: Partial<Record<"1h" | "2h" | "3h", MultiHorizonMetricBlock>> | null;
    legacy_200_benchmark?: Record<string, any> | null;
    validation: Record<string, any> | null;
    test: Record<string, any> | null;
    model_comparison: Record<string, any> | null;
    promotion_decision: Record<string, any> | null;
  };
  aux_models?: {
    updated_at_utc?: string | null;
    run_uuid?: string | null;
    live_input_slot_sgt?: string | null;
    lot_types: Record<string, AuxLotModelSummary>;
  } | null;
  drift_report: {
    schema_version?: number;
    evaluated_at_utc: string;
    validation_baseline_mae_pp: number | null;
    model_age_hours: number | null;
    feature_completeness_ratio: number;
    performance: {
      status: string;
      evaluated_hours: number;
      scored_pairs: number;
      live_mae_pp: number | null;
      live_rmse_pp: number | null;
      live_persistence_mae_pp: number | null;
      beats_persistence: boolean | null;
      mae_gain_vs_persistence_pct?: number | null;
    };
    input_drift: {
      window_mode?: string;
      window_hours_used?: number;
      psi_by_feature: Record<string, number | null>;
      single_hour_psi_by_feature?: Record<string, number | null>;
      sample_count_by_feature?: Record<string, number>;
      critical_features: string[];
      warning_features: string[];
    };
    prediction_drift: {
      psi: number | null;
      status: string;
    };
    cooldown: {
      in_cooldown: boolean;
      last_attempt_utc: string | null;
      cooldown_hours: number;
    };
    priority_tier?: string;
    tier_triggers?: Record<string, string[]>;
    decision_summary?: string;
    trigger_reasons: string[];
    retrain_recommended: boolean;
  } | null;
}

export interface DrivingRouteInfo {
  distanceM: number;
  durationMin: number;
  source: "osrm" | "estimate";
}

const _ROUTE_CACHE = new Map<string, DrivingRouteInfo>();

function haversineApproxMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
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

/**
 * Fetch road-network driving ETA & distance via public OSRM Singapore road graph,
 * with deterministic urban-speed fallback if offline or rate-limited.
 */
export async function fetchDrivingRoute(
  fromLat: number,
  fromLon: number,
  toLat: number,
  toLon: number,
  signal?: AbortSignal
): Promise<DrivingRouteInfo> {
  const key = `${fromLat.toFixed(4)},${fromLon.toFixed(4)}->${toLat.toFixed(4)},${toLon.toFixed(4)}`;
  const hit = _ROUTE_CACHE.get(key);
  if (hit) return hit;

  const fallback = (): DrivingRouteInfo => {
    const roadMeters = haversineApproxMeters(fromLat, fromLon, toLat, toLon) * 1.28;
    const mins = Math.max(1, Math.round((roadMeters / 1000 / 32) * 60));
    return { distanceM: Math.round(roadMeters), durationMin: mins, source: "estimate" };
  };

  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${fromLon.toFixed(6)},${fromLat.toFixed(6)};${toLon.toFixed(6)},${toLat.toFixed(6)}?overview=false`;
    const timeoutCtrl = new AbortController();
    const timer = window.setTimeout(() => timeoutCtrl.abort(), 5500);
    const onAbort = () => timeoutCtrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await fetch(url, { signal: timeoutCtrl.signal });
      if (!res.ok) return fallback();
      const data = await res.json();
      const route = data?.routes?.[0];
      if (!route || typeof route.duration !== "number" || typeof route.distance !== "number") {
        return fallback();
      }
      const info: DrivingRouteInfo = {
        distanceM: Math.round(route.distance),
        durationMin: Math.max(1, Math.round(route.duration / 60)),
        source: "osrm",
      };
      if (_ROUTE_CACHE.size > 64) _ROUTE_CACHE.clear();
      _ROUTE_CACHE.set(key, info);
      return info;
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  } catch {
    return fallback();
  }
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, { signal });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${path}`);
  }
  return (await res.json()) as T;
}

export interface TrafficIncident {
  type: string;
  lat: number;
  lon: number;
  message: string;
}

export interface CongestedRoadCorridor {
  road_name: string;
  road_category: string;
  avg_speed_kmh: number;
  min_speed_band: number;
  congested_pct: number;
  link_count: number;
  lat: number;
  lon: number;
  nearby_hdb_count?: number;
  nearby_hdb_avg_occ_pct?: number | null;
}

export type CongestedSegmentTuple = [number, number, number, number, number, string, string];

export interface TrafficLiveResponse {
  lta_enabled: boolean;
  fetched_at_utc: string | null;
  sampled_links: number;
  congested_links_count?: number;
  congested_links_pct: number | null;
  overall_avg_kmh: number | null;
  expressway_avg_kmh: number | null;
  arterial_avg_kmh: number | null;
  speedband_counts?: Record<string, number> | null;
  incidents_count: number;
  incidents: TrafficIncident[];
  top_congested_roads?: CongestedRoadCorridor[];
  congested_segments: CongestedSegmentTuple[];
  taxi_count_island: number;
  taxi_timestamp_sgt?: string | null;
}

export interface UrbanAnalyticsResponse {
  generated_at_utc: string | null;
  history_hours_analyzed: number;
  weather: WeatherSnapshot | null;
  traffic_summary: {
    lta_enabled: boolean;
    fetched_at_utc: string | null;
    sampled_links: number;
    congested_links_pct: number | null;
    overall_avg_kmh: number | null;
    expressway_avg_kmh: number | null;
    arterial_avg_kmh: number | null;
    speedband_counts: Record<string, number> | null;
    incidents_count: number;
    incidents: TrafficIncident[];
    top_congested_roads: CongestedRoadCorridor[];
    taxi_count_island: number;
    taxi_timestamp_sgt: string | null;
  };
  traffic_parking_correlation: {
    paired_carparks: number;
    pearson_r_speed_vs_occ: number | null;
    congested_zone_avg_occ_pct: number | null;
    congested_zone_count: number;
    freeflow_zone_avg_occ_pct: number | null;
    freeflow_zone_count: number;
    occ_gap_pp: number | null;
    near_full_carparks_now: number;
    cruising_hotspots: Array<{
      carpark_number: string;
      address: string;
      occupancy_pct: number;
      lots_available: number;
      total_lots: number;
      nearby_speed_kmh: number;
      nearby_congested_pct: number;
      nearby_taxis: number;
      cruising_risk_score: number;
    }>;
  };
  ev_charger_siting: {
    overnight_slow_candidates: Array<{
      carpark_number: string;
      address: string;
      car_park_type: string;
      total_lots: number;
      overnight_occ_pct: number;
      overnight_std_pp: number;
      readiness_score: number;
    }>;
    daytime_fast_candidates: Array<{
      carpark_number: string;
      address: string;
      car_park_type: string;
      total_lots: number;
      daytime_occ_pct: number;
      daytime_turnover_std_pp: number;
      readiness_score: number;
    }>;
  };
  land_capacity_audit: {
    total_idle_lots_now: number;
    underutilized_count: number;
    chronic_bottleneck_count: number;
    underutilized_candidates: Array<{
      carpark_number: string;
      address: string;
      car_park_type: string;
      is_surface: boolean;
      total_lots: number;
      avg_occ_pct: number;
      peak_occ_pct: number;
      idle_lots_at_peak: number;
    }>;
    chronic_bottlenecks: Array<{
      carpark_number: string;
      address: string;
      car_park_type: string;
      total_lots: number;
      avg_occ_pct: number;
      peak_occ_pct: number;
      pct_hours_above_90: number;
    }>;
  };
  surge_pricing_candidates: Array<{
    congested_id: string;
    congested_address: string;
    congested_pred_occ_pct: number;
    congested_pred_avail: number;
    relief_id: string;
    relief_address: string;
    relief_pred_occ_pct: number;
    relief_pred_avail: number;
    distance_m: number;
    occ_gap_pp: number;
  }>;
  iot_maintenance_queue: Array<{
    carpark_number: string;
    address: string;
    car_park_type: string;
    flag: string;
    observed_hours_checked: number;
    total_lots: number | null;
    lots_available: number | null;
    lat: number | null;
    lon: number | null;
  }>;
  commercial_fleet_summary: {
    motorcycle_carparks: number;
    motorcycle_total_lots: number;
    motorcycle_available_lots: number;
    heavy_carparks: number;
    heavy_total_lots: number;
    heavy_available_lots: number;
    high_clearance_carparks: number;
  };
}

export const api = {
  summary: (signal?: AbortSignal) => getJson<SummaryResponse>("/summary", signal),
  carparks: (params: Record<string, string | number | boolean | undefined>, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== "") qs.set(k, String(v));
    });
    return getJson<CarparksResponse>(`/carparks?${qs.toString()}`, signal);
  },
  carparkDetail: (id: string, signal?: AbortSignal) =>
    getJson<CarparkItem>(`/carparks/${encodeURIComponent(id)}`, signal),
  history: (id: string, hours = 48, signal?: AbortSignal, lotType: VehicleLotType = "C") => {
    const ltParam = lotType && lotType !== "C" ? `&lot_type=${encodeURIComponent(lotType)}` : "";
    return getJson<HistoryResponse>(
      `/carparks/${encodeURIComponent(id)}/history?hours=${hours}${ltParam}`,
      signal
    );
  },
  alternatives: (carparkId: string, radiusM = 1200, signal?: AbortSignal) =>
    getJson<AlternativesResponse>(
      `/alternatives?carpark_id=${encodeURIComponent(carparkId)}&radius_m=${radiusM}&limit=5`,
      signal
    ),
  modelHealth: (signal?: AbortSignal) => getJson<ModelHealthResponse>("/model-health", signal),
  traffic: (signal?: AbortSignal) => getJson<TrafficLiveResponse>("/traffic", signal),
  urbanAnalytics: (signal?: AbortSignal) => getJson<UrbanAnalyticsResponse>("/urban-analytics", signal),
};
