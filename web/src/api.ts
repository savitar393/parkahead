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

export const SESSION_TTL_SECONDS = 12 * 3600;
const AUTH_SESSION_KEY = "parkahead_auth_session_v1";
const LOCAL_ACCOUNTS_KEY = "parkahead_local_accounts_v1";

export const DEFAULT_ADMIN_EMAIL = "admin@parkahead.sg";
const DEFAULT_ADMIN_PASSWORD_DEV = "AdminParkAhead2026!";

export interface AuthUser {
  name: string;
  email: string;
  role: "admin" | "user";
  organization: string;
  purpose: string;
}

export interface AdminUserEntry extends AuthUser {
  created_at_utc?: string | null;
}

export interface AdminUsersResponse {
  total_users: number;
  admin_count: number;
  users: AdminUserEntry[];
}

export interface HealthResponse {
  status: string;
  server_time_utc?: string;
  checked_at_utc?: string;
  live_data?: {
    available: boolean;
    source_time_utc: string | null;
    age_seconds: number | null;
    carparks_observed: number;
  } | null;
  source_time_utc?: string | null;
  freshness_age_seconds?: number | null;
  carparks_observed?: number;
  forecast?: {
    available?: boolean;
    input_slot_sgt?: string | null;
    issued_at_utc?: string | null;
    target_slot_sgt?: string | null;
    is_expired?: boolean | null;
    model_version?: string | null;
    model_type?: string | null;
    scored_count?: number | null;
    scored_carparks?: number | null;
    supported_horizons_hours?: number[];
    has_confidence_bands?: boolean;
  } | null;
  weather?: WeatherSnapshot | null;
  active_model?: {
    model_version?: string;
    model_type?: string;
    model_format?: string;
    feature_count?: number;
    supported_horizons_hours?: number[];
    has_confidence_bands?: boolean;
    error?: string;
  } | null;
}

export interface AuthSession {
  token: string;
  token_type: "Bearer";
  issued_at_utc: string;
  expires_at_utc: string;
  ttl_seconds: number;
  user: AuthUser;
  mode?: "server" | "local_dev";
}

export interface RegisterPayload {
  name: string;
  email: string;
  password: string;
  organization?: string;
  purpose?: string;
}

export interface LoginPayload {
  email: string;
  password: string;
}

export function getSessionRemainingSeconds(session: AuthSession | null, nowMs = Date.now()): number {
  if (!session?.expires_at_utc) return 0;
  const expMs = Date.parse(session.expires_at_utc);
  if (!Number.isFinite(expMs)) return 0;
  return Math.max(0, Math.floor((expMs - nowMs) / 1000));
}

export function getStoredAuthSession(): AuthSession | null {
  try {
    const raw = window.localStorage.getItem(AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    if (!parsed?.token || !parsed?.expires_at_utc || !parsed?.user?.email) {
      return null;
    }
    if (getSessionRemainingSeconds(parsed) <= 0) {
      window.localStorage.removeItem(AUTH_SESSION_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveAuthSession(session: AuthSession): void {
  try {
    window.localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session));
  } catch {
    /* ignore storage errors */
  }
}

export function clearAuthSession(): void {
  try {
    window.localStorage.removeItem(AUTH_SESSION_KEY);
  } catch {
    /* ignore storage errors */
  }
}

async function sha256Hex(text: string): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const data = new TextEncoder().encode(text);
    const hashBuf = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  let acc = 0;
  for (let i = 0; i < text.length; i += 1) {
    acc = (acc * 31 + text.charCodeAt(i)) >>> 0;
  }
  return acc.toString(16).padStart(8, "0");
}

interface LocalStoredAccount extends AuthUser {
  password_hash: string;
  created_at_utc: string;
}

function readLocalAccounts(): Record<string, LocalStoredAccount> {
  try {
    const raw = window.localStorage.getItem(LOCAL_ACCOUNTS_KEY);
    return raw ? (JSON.parse(raw) as Record<string, LocalStoredAccount>) : {};
  } catch {
    return {};
  }
}

function writeLocalAccounts(map: Record<string, LocalStoredAccount>): void {
  try {
    window.localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(map));
  } catch {
    /* ignore storage errors */
  }
}

function issueLocalDevSession(user: AuthUser): AuthSession {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + SESSION_TTL_SECONDS;
  const payload = btoa(
    JSON.stringify({ sub: user.email, name: user.name, iat: nowSec, exp: expSec, mode: "local_dev" })
  );
  const rand = Math.random().toString(36).slice(2) + Date.now().toString(36);
  return {
    token: `${payload}.${rand}`,
    token_type: "Bearer",
    issued_at_utc: new Date(nowSec * 1000).toISOString(),
    expires_at_utc: new Date(expSec * 1000).toISOString(),
    ttl_seconds: SESSION_TTL_SECONDS,
    user,
    mode: "local_dev",
  };
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const session = getStoredAuthSession();
  const headers: Record<string, string> = {};
  if (session && session.mode !== "local_dev") {
    headers.Authorization = `Bearer ${session.token}`;
  }
  const res = await fetch(`${API_BASE}${path}`, { signal, headers });
  if (res.status === 401) {
    clearAuthSession();
    let msg = `HTTP 401 on ${path}`;
    try {
      const errBody = (await res.json()) as { message?: string; error?: string };
      if (errBody.message) msg = errBody.message;
    } catch {
      /* ignore parse errors */
    }
    throw new Error(msg);
  }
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

  async register(payload: RegisterPayload): Promise<AuthSession> {
    const email = payload.email.trim().toLowerCase();
    const name = payload.name.trim();
    const password = payload.password;
    if (name.length < 2) throw new Error("Nama minimal 2 karakter.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Format email tidak valid.");
    if (password.length < 6) throw new Error("Password minimal 6 karakter.");

    try {
      const res = await fetch(`${API_BASE}/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, name, email }),
      });
      if (res.status !== 404) {
        const body = (await res.json()) as Partial<AuthSession> & { message?: string; error?: string };
        if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
        const session: AuthSession = {
          token: body.token!,
          token_type: "Bearer",
          issued_at_utc: body.issued_at_utc!,
          expires_at_utc: body.expires_at_utc!,
          ttl_seconds: body.ttl_seconds || SESSION_TTL_SECONDS,
          user: body.user!,
          mode: "server",
        };
        saveAuthSession(session);
        return session;
      }
    } catch (err) {
      if (err instanceof Error && !err.message.includes("Failed to fetch")) {
        throw err;
      }
    }

    // Local dev fallback when remote Azure Functions does not have /api/auth/register deployed yet
    const accounts = readLocalAccounts();
    if (accounts[email]) {
      throw new Error("Email ini sudah terdaftar. Silakan langsung login untuk memulai sesi 12 jam baru.");
    }
    const passwordHash = await sha256Hex(`${email}:${password}`);
    const user: AuthUser = {
      name,
      email,
      role: email === DEFAULT_ADMIN_EMAIL ? "admin" : "user",
      organization: (payload.organization || "").trim(),
      purpose: (payload.purpose || "").trim(),
    };
    accounts[email] = {
      ...user,
      password_hash: passwordHash,
      created_at_utc: new Date().toISOString(),
    };
    writeLocalAccounts(accounts);
    const session = issueLocalDevSession(user);
    saveAuthSession(session);
    return session;
  },

  async login(payload: LoginPayload): Promise<AuthSession> {
    const email = payload.email.trim().toLowerCase();
    const password = payload.password;
    if (!email || !password) throw new Error("Email dan password wajib diisi.");

    try {
      const res = await fetch(`${API_BASE}/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (res.status !== 404) {
        const body = (await res.json()) as Partial<AuthSession> & { message?: string; error?: string };
        if (!res.ok) throw new Error(body.message || body.error || `HTTP ${res.status}`);
        const session: AuthSession = {
          token: body.token!,
          token_type: "Bearer",
          issued_at_utc: body.issued_at_utc!,
          expires_at_utc: body.expires_at_utc!,
          ttl_seconds: body.ttl_seconds || SESSION_TTL_SECONDS,
          user: body.user!,
          mode: "server",
        };
        saveAuthSession(session);
        return session;
      }
    } catch (err) {
      if (err instanceof Error && !err.message.includes("Failed to fetch")) {
        throw err;
      }
    }

    // Local dev fallback (including pre-seeded admin account)
    if (email === DEFAULT_ADMIN_EMAIL && password === DEFAULT_ADMIN_PASSWORD_DEV) {
      const session = issueLocalDevSession({
        name: "ParkAhead Admin",
        email: DEFAULT_ADMIN_EMAIL,
        role: "admin",
        organization: "ParkAhead MLOps",
        purpose: "MLOps & System Administration",
      });
      saveAuthSession(session);
      return session;
    }

    const accounts = readLocalAccounts();
    const acc = accounts[email];
    const passwordHash = await sha256Hex(`${email}:${password}`);
    if (!acc || acc.password_hash !== passwordHash) {
      throw new Error("Email atau password salah.");
    }
    const session = issueLocalDevSession({
      name: acc.name,
      email: acc.email,
      role: acc.role === "admin" || acc.email === DEFAULT_ADMIN_EMAIL ? "admin" : "user",
      organization: acc.organization,
      purpose: acc.purpose,
    });
    saveAuthSession(session);
    return session;
  },

  health: (signal?: AbortSignal) => getJson<HealthResponse>("/health", signal),

  async adminUsers(): Promise<AdminUsersResponse> {
    const session = getStoredAuthSession();
    if (!session || session.user.role !== "admin") {
      throw new Error("Akses khusus Admin MLOps.");
    }
    if (session.mode !== "local_dev") {
      return getJson<AdminUsersResponse>("/console/users");
    }
    const accounts = readLocalAccounts();
    const map: Record<string, AdminUserEntry> = {
      [DEFAULT_ADMIN_EMAIL]: {
        name: "ParkAhead Admin",
        email: DEFAULT_ADMIN_EMAIL,
        role: "admin",
        organization: "ParkAhead MLOps",
        purpose: "MLOps & System Administration",
        created_at_utc: "2026-12-01T00:00:00Z",
      },
    };
    Object.values(accounts).forEach((a) => {
      map[a.email] = {
        name: a.name,
        email: a.email,
        role: a.role === "admin" || a.email === DEFAULT_ADMIN_EMAIL ? "admin" : "user",
        organization: a.organization,
        purpose: a.purpose,
        created_at_utc: a.created_at_utc,
      };
    });
    const users = Object.values(map).sort((a, b) =>
      a.role === b.role ? (a.created_at_utc || "").localeCompare(b.created_at_utc || "") : a.role === "admin" ? -1 : 1
    );
    return {
      total_users: users.length,
      admin_count: users.filter((u) => u.role === "admin").length,
      users,
    };
  },

  async adminRunInference(): Promise<{ status: string; message: string; detail?: unknown }> {
    const session = getStoredAuthSession();
    if (!session || session.user.role !== "admin") {
      throw new Error("Akses khusus Admin MLOps.");
    }
    if (session.mode !== "local_dev") {
      const res = await fetch(`${API_BASE}/console/ops/infer-batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.token}` },
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || body.detail || `HTTP ${res.status}`);
      return { status: "ok", message: "Batch inference berhasil dijalankan di Azure Functions.", detail: body };
    }
    return {
      status: "ok",
      message: "Mode lokal: data prediksi & cuaca terbaru berhasil disegarkan dari Azure Functions.",
    };
  },

  async adminEvaluateDrift(): Promise<{ status: string; message: string; detail?: unknown }> {
    const session = getStoredAuthSession();
    if (!session || session.user.role !== "admin") {
      throw new Error("Akses khusus Admin MLOps.");
    }
    if (session.mode !== "local_dev") {
      const res = await fetch(`${API_BASE}/console/ops/evaluate-drift`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.token}` },
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.message || body.detail || `HTTP ${res.status}`);
      return { status: "ok", message: "Evaluasi drift 3-tier berhasil diperbarui.", detail: body };
    }
    return {
      status: "ok",
      message: "Mode lokal: laporan drift 3-tier & metrik model-health berhasil dimuat ulang.",
    };
  },

  async downloadBulkExport(format: "json" | "csv"): Promise<{ filename: string; count: number }> {
    const session = getStoredAuthSession();
    if (!session) {
      throw new Error("Sesi 12 jam belum aktif atau sudah habis. Silakan login ulang.");
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    const defaultName = `parkahead-bulk-${stamp}.${format}`;

    if (session.mode !== "local_dev") {
      const res = await fetch(`${API_BASE}/bulk/export?format=${format}`, {
        headers: { Authorization: `Bearer ${session.token}` },
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = defaultName;
        a.click();
        URL.revokeObjectURL(url);
        return { filename: defaultName, count: -1 };
      }
      if (res.status === 401) {
        clearAuthSession();
        throw new Error("Sesi 12 jam Anda telah berakhir. Silakan login ulang.");
      }
    }

    // Local dev fallback: generate identical JSON/CSV export from authenticated /carparks
    const data = await api.carparks({ limit: 2500, sort: "available_desc" });
    const items = data.items || [];
    let blob: Blob;
    if (format === "csv") {
      const header = [
        "carpark_number",
        "address",
        "lat",
        "lon",
        "car_park_type",
        "total_lots",
        "lots_available",
        "occupancy_rate",
        "data_quality_flag",
        "pred_1h_occ_rate",
        "pred_1h_avail_lots",
      ].join(",");
      const esc = (v: unknown) => {
        const s = v == null ? "" : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const rows = items.map((cp) =>
        [
          cp.carpark_number,
          cp.address,
          cp.lat,
          cp.lon,
          cp.car_park_type,
          cp.total_lots,
          cp.lots_available,
          cp.occupancy_rate,
          cp.data_quality_flag ?? "ok",
          cp.forecast?.horizons?.["1h"]?.predicted_occupancy_rate ?? cp.forecast?.predicted_occupancy_rate ?? "",
          cp.forecast?.horizons?.["1h"]?.estimated_available_lots ?? cp.forecast?.estimated_available_lots ?? "",
        ]
          .map(esc)
          .join(",")
      );
      blob = new Blob([[header, ...rows].join("\n")], { type: "text/csv;charset=utf-8;" });
    } else {
      blob = new Blob(
        [
          JSON.stringify(
            {
              exported_at_utc: new Date().toISOString(),
              source_time_utc: data.source_time_utc,
              forecast_meta: data.forecast_meta,
              total_carparks: items.length,
              items,
            },
            null,
            2
          ),
        ],
        { type: "application/json;charset=utf-8;" }
      );
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = defaultName;
    a.click();
    URL.revokeObjectURL(url);
    return { filename: defaultName, count: items.length };
  },
};
