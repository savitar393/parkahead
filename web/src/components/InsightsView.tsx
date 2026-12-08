import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Building2,
  ChevronDown,
  Cpu,
  Info,
  Layers,
  RefreshCw,
  Server,
  ShieldCheck,
  Users,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { AnimatePresence, motion } from "framer-motion";
import {
  api,
  getStoredAuthSession,
  type AdminUsersResponse,
  type HealthResponse,
  type ModelHealthResponse,
  type SummaryResponse,
  type TrafficLiveResponse,
} from "../api";
import { formatSgtShort } from "../utils/parking";
import {
  buildSubsystemChecks,
  computeOverallHealth,
  resolveDriftSummaryLabel,
  type HealthLevel,
} from "../utils/systemHealth";
import {
  AnimatedNumber,
  SlidingSegmentButton,
  SlidingSegmentGroup,
} from "./MotionPrimitives";
import { SystemHealthPanel } from "./SystemHealthPanel";
import { UrbanPlannerPanel } from "./UrbanPlannerPanel";
import { isVisibleMonitoringText, SHOW_EXTERNAL_FEED_TELEMETRY, SHOW_URBAN_PLANNER } from "../featureVisibility";

interface Props {
  summary: SummaryResponse | null;
  modelHealth: ModelHealthResponse | null;
  onOpenCarpark: (id: string) => void;
  onRefreshCore?: () => Promise<void> | void;
}

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function freeHeatColor(roundedFreePct: number): string {
  if (roundedFreePct >= 68) return "#15803d";
  if (roundedFreePct >= 58) return "#0f766e";
  if (roundedFreePct >= 50) return "#0369a1";
  if (roundedFreePct >= 44) return "#b45309";
  return "#be123c";
}

function formatCarparkTypeLabel(raw: string): string {
  const upper = (raw || "").trim().toUpperCase();
  if (upper === "MULTI-STOREY CAR PARK") return "Multi-Storey";
  if (upper === "SURFACE CAR PARK") return "Surface";
  if (upper === "BASEMENT CAR PARK") return "Basement";
  if (upper === "COVERED CAR PARK") return "Covered";
  if (upper === "SURFACE/MULTI-STOREY CAR PARK") return "Surface / MSCP";
  if (upper === "MECHANISED CAR PARK") return "Mechanised";
  if (upper === "UNKNOWN" || !upper) return "Other";
  return raw
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
    .replace(/ Car Park$/i, "");
}

function shortVersion(ver: string | null | undefined): string {
  if (!ver) return "-";
  return ver.length > 12 ? ver.slice(0, 8) : ver;
}

function dotColorForLevel(level: HealthLevel): string {
  switch (level) {
    case "healthy":
      return "var(--avail-high)";
    case "warning":
      return "var(--avail-mod)";
    case "critical":
      return "var(--avail-low)";
    default:
      return "var(--text-muted)";
  }
}

function pillClassForLevel(level: HealthLevel): string {
  switch (level) {
    case "healthy":
      return "pill-high";
    case "warning":
      return "pill-mod";
    case "critical":
      return "pill-low";
    default:
      return "";
  }
}

const INSIGHT_TAB_ORDER = ["health", "methodology", "historical", "urban", "users"] as const;
type InsightSubTab = (typeof INSIGHT_TAB_ORDER)[number];

export function InsightsView({ summary, modelHealth, onOpenCarpark, onRefreshCore }: Props) {
  const [subTab, setSubTab] = useState<InsightSubTab>("health");
  const [tabDir, setTabDir] = useState<1 | -1>(1);
  const [refreshToken, setRefreshToken] = useState(0);
  const [vehicleTab, setVehicleTab] = useState<"C" | "Y" | "H">("C");

  const switchSubTab = (next: InsightSubTab) => {
    const prevIdx = INSIGHT_TAB_ORDER.indexOf(subTab);
    const nextIdx = INSIGHT_TAB_ORDER.indexOf(next);
    if (nextIdx !== prevIdx) setTabDir(nextIdx > prevIdx ? 1 : -1);
    setSubTab(next);
  };

  const [selectedDay, setSelectedDay] = useState(4); // Friday default
  const [selectedHour, setSelectedHour] = useState(18); // 18:00 SGT default

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [apiLatencyMs, setApiLatencyMs] = useState<number | null>(null);
  const [traffic, setTraffic] = useState<TrafficLiveResponse | null>(null);
  const [loadingTelemetry, setLoadingTelemetry] = useState(false);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);

  const [usersData, setUsersData] = useState<AdminUsersResponse | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);

  const loadTelemetry = useCallback(async (signal?: AbortSignal) => {
    setLoadingTelemetry(true);
    setTelemetryError(null);
    const t0 = performance.now();
    try {
      const [healthRes, trafficRes] = await Promise.allSettled([
        api.health(signal),
        api.traffic(signal),
      ]);
      if (signal?.aborted) return;

      if (healthRes.status === "fulfilled") {
        setHealth(healthRes.value);
        setApiLatencyMs(Math.max(1, Math.round(performance.now() - t0)));
      } else {
        setTelemetryError(
          healthRes.reason instanceof Error
            ? healthRes.reason.message
            : "Could not reach /api/health"
        );
      }

      if (trafficRes.status === "fulfilled") {
        setTraffic(trafficRes.value);
      }
    } finally {
      if (!signal?.aborted) setLoadingTelemetry(false);
    }
  }, []);

  const loadUsers = useCallback(() => {
    setLoadingUsers(true);
    void api
      .adminUsers()
      .then((res) => setUsersData(res))
      .catch(() => {})
      .finally(() => setLoadingUsers(false));
  }, []);

  const handleRefreshAll = useCallback(async () => {
    setRefreshToken((n) => n + 1);
    await Promise.all([
      loadTelemetry(),
      Promise.resolve(onRefreshCore?.()),
    ]);
    loadUsers();
  }, [loadTelemetry, onRefreshCore, loadUsers]);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadTelemetry(ctrl.signal);
    loadUsers();
    return () => ctrl.abort();
  }, [loadTelemetry, loadUsers]);

  const visibleChecks = useMemo(
    () =>
      buildSubsystemChecks({
        health,
        summary,
        modelHealth,
        traffic,
      }).filter(({ id }) => SHOW_EXTERNAL_FEED_TELEMETRY || (id !== "nea-weather" && id !== "lta-traffic")),
    [health, summary, modelHealth, traffic]
  );

  const overallHealth = useMemo(
    () => computeOverallHealth(visibleChecks),
    [visibleChecks]
  );

  const gold = summary?.gold_analytics;

  const diurnalFreeMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const cell of gold?.diurnal_profile ?? []) {
      const freePct = Math.max(0, Math.min(100, 100 - Number(cell.avg_occupancy_pct)));
      map.set(`${cell.day_of_week}-${cell.hour_of_day_sgt}`, freePct);
    }
    return map;
  }, [gold]);

  const diurnalExtremes = useMemo(() => {
    const cells = gold?.diurnal_profile ?? [];
    if (!cells.length) return null;
    let peak = cells[0];
    let trough = cells[0];
    for (const c of cells) {
      if (Number(c.avg_occupancy_pct) > Number(peak.avg_occupancy_pct)) peak = c;
      if (Number(c.avg_occupancy_pct) < Number(trough.avg_occupancy_pct)) trough = c;
    }
    return { peak, trough };
  }, [gold?.diurnal_profile]);

  const goldTypeChart = useMemo(
    () =>
      (gold?.parking_type_summary ?? []).slice(0, 6).map((row) => ({
        ...row,
        label: formatCarparkTypeLabel(row.car_park_type),
      })),
    [gold?.parking_type_summary]
  );

  const typicalFreeSelected = diurnalFreeMap.get(`${selectedDay}-${selectedHour}`);

  const trendData =
    summary?.recent_24h_trend.map((pt) => ({
      hour: pt.hour_slot_sgt.slice(11, 16),
      freePct: pt.occupancy_rate !== null ? Number(((1 - pt.occupancy_rate) * 100).toFixed(1)) : null,
    })) ?? [];

  const m = modelHealth?.active_model;
  const auxModels = modelHealth?.aux_models;
  const d = modelHealth?.drift_report;
  const driftStatus = resolveDriftSummaryLabel(d);
  const valModels = m?.validation?.models ?? {};
  const comparisonRows = Object.entries(valModels).map(([key, stats]: [string, any]) => ({
    model: key
      .replace("hist_gradient_boosting", "HistGB")
      .replace("gradient_boosting", "HistGB")
      .replace("lightgbm", "LightGBM v2")
      .replace("weekly_persistence", "Weekly Persist.")
      .replace("persistence", "Persistence"),
    mae_pp: Number((stats.occupancy_mae_pp ?? 0).toFixed(3)),
    rmse_pp: Number((stats.occupancy_rmse_pp ?? 0).toFixed(3)),
    lots_mae: Number((stats.available_lots_mae ?? 0).toFixed(2)),
    isWinner:
      (m?.model_type.toLowerCase().includes("lightgbm") && key === "lightgbm") ||
      (m?.model_type.toLowerCase().includes("hist") && key.includes("gradient_boosting")),
  }));

  const multiHorizonRows = (["1h", "2h", "3h"] as const)
    .map((key) => {
      const blk = m?.multi_horizon?.[key];
      if (!blk?.test) return null;
      const persMae =
        blk.test_persistence?.occupancy_mae_pp ??
        (key === "1h" ? m?.test?.models?.persistence?.occupancy_mae_pp : null);
      return {
        horizon: `+${key}`,
        mae_pp: blk.test.occupancy_mae_pp,
        pers_mae_pp: persMae,
        r2: blk.test.r2,
        lots_mae: blk.test.available_lots_mae,
        coverage_pct: blk.test_quantiles?.empirical_coverage_80_pct ?? null,
        width_pp: blk.test_quantiles?.mean_interval_width_pp ?? null,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const selectedAux = vehicleTab === "C" ? null : auxModels?.lot_types?.[vehicleTab] ?? null;

  const topGainFeatures = useMemo(() => {
    const raw = m?.feature_importance_gain_pct;
    if (!raw) return [];
    return Object.entries(raw)
      .filter(([feature]) => isVisibleMonitoringText(feature))
      .map(([feature, pct]) => ({ feature, pct: Number(pct) }))
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 6);
  }, [m?.feature_importance_gain_pct]);

  const psiEntries = Object.entries(d?.input_drift?.psi_by_feature ?? {})
    .filter(([feature]) => isVisibleMonitoringText(feature));
  const singleHourPsi = d?.input_drift?.single_hour_psi_by_feature ?? {};
  const standardUserCount = Math.max(
    0,
    (usersData?.total_users ?? 0) - (usersData?.admin_count ?? 0)
  );
  const authMode = getStoredAuthSession()?.mode ?? "server";

  return (
    <div className="pa-page">
      <div className="pa-container">
        {/* Clean Borderless Admin Header + Single Global Refresh */}
        <header className="insights-top-header">
          <div className="insights-header-top">
            <div>
              <h1 style={{ fontSize: 22, fontWeight: 800 }}>Insights &amp; Operations</h1>
              <p style={{ color: "var(--text-muted)", fontSize: 13, margin: "3px 0 0" }}>
                System health, MLOps drift controls, historical demand,{SHOW_URBAN_PLANNER && " urban analytics,"} and access.
              </p>
            </div>

            <div className="insights-header-actions">
              <button
                type="button"
                className={`pill num insights-pulse-pill ${pillClassForLevel(overallHealth.level)}`}
                onClick={() => switchSubTab("health")}
                title="View live Azure subsystem SLA checks"
              >
                <span
                  className={`pa-dot ${overallHealth.level === "healthy" ? "pa-dot-live" : ""}`}
                  style={{ background: dotColorForLevel(overallHealth.level) }}
                />
                <span>{overallHealth.label}</span>
                <span style={{ opacity: 0.8 }}>
                  ({overallHealth.healthyCount}/{overallHealth.totalChecks})
                </span>
              </button>

              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleRefreshAll()}
                disabled={loadingTelemetry || loadingUsers}
                title="Refresh monitoring data and users"
                aria-label="Refresh telemetry"
                style={{ padding: "6px 10px", fontSize: 12 }}
              >
                <RefreshCw size={13} className={loadingTelemetry || loadingUsers ? "spin" : ""} />
                Refresh
              </button>
            </div>
          </div>

          <div className="insights-tabs-wrap">
            <SlidingSegmentGroup
              activeKey={subTab}
              tone={subTab === "methodology" ? "violet" : "lime"}
              className="segmented insights-tabs"
              role="tablist"
              aria-label="Insights and operations sections"
            >
              <SlidingSegmentButton
                slideKey="health"
                role="tab"
                aria-selected={subTab === "health"}
                className={`seg-btn ${subTab === "health" ? "active-now" : ""}`}
                onClick={() => switchSubTab("health")}
              >
                <Server size={13} />
                System Health
              </SlidingSegmentButton>
              <SlidingSegmentButton
                slideKey="methodology"
                role="tab"
                aria-selected={subTab === "methodology"}
                className={`seg-btn ${subTab === "methodology" ? "active-forecast" : ""}`}
                onClick={() => switchSubTab("methodology")}
              >
                <Cpu size={13} />
                Model &amp; Drift
              </SlidingSegmentButton>
              <SlidingSegmentButton
                slideKey="historical"
                role="tab"
                aria-selected={subTab === "historical"}
                className={`seg-btn ${subTab === "historical" ? "active-now" : ""}`}
                onClick={() => switchSubTab("historical")}
              >
                <BarChart3 size={13} />
                Historical
              </SlidingSegmentButton>
              {SHOW_URBAN_PLANNER && (
                <SlidingSegmentButton
                  slideKey="urban"
                  role="tab"
                  aria-selected={subTab === "urban"}
                  className={`seg-btn ${subTab === "urban" ? "active-now" : ""}`}
                  onClick={() => switchSubTab("urban")}
                >
                  <Building2 size={13} />
                  Urban Planner
                </SlidingSegmentButton>
              )}
              <SlidingSegmentButton
                slideKey="users"
                role="tab"
                aria-selected={subTab === "users"}
                className={`seg-btn ${subTab === "users" ? "active-now" : ""}`}
                onClick={() => switchSubTab("users")}
              >
                <Users size={13} />
                Users ({usersData?.total_users ?? 0})
              </SlidingSegmentButton>
            </SlidingSegmentGroup>
          </div>
        </header>

        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={subTab}
            className="pa-subview-enter"
            initial={{ opacity: 0, x: tabDir * 16 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: tabDir * -12 }}
            transition={{
              x: { type: "spring", stiffness: 400, damping: 34, mass: 0.8 },
              opacity: { duration: 0.16 },
            }}
          >
            {subTab === "health" ? (
              <SystemHealthPanel
                health={health}
                apiLatencyMs={apiLatencyMs}
                telemetryError={telemetryError}
                summary={summary}
                modelHealth={modelHealth}
                traffic={traffic}
                checks={visibleChecks}
                overall={overallHealth}
                onRefreshAll={handleRefreshAll}
                onOpenCarpark={onOpenCarpark}
              />
            ) : subTab === "users" ? (
              <>
                <div className="three-col">
                  <div className="kpi-box">
                    <div className="kpi-label">Total Accounts</div>
                    <div className="kpi-value num">
                      <AnimatedNumber value={usersData?.total_users ?? 0} />
                    </div>
                  </div>
                  <div className="kpi-box">
                    <div className="kpi-label">Admin Operators</div>
                    <div className="kpi-value num" style={{ color: "var(--accent)" }}>
                      <AnimatedNumber value={usersData?.admin_count ?? 0} />
                    </div>
                    <div className="kpi-sub">MLOps &amp; system control access</div>
                  </div>
                  <div className="kpi-box">
                    <div className="kpi-label">Standard Users</div>
                    <div className="kpi-value num" style={{ color: "var(--historical)" }}>
                      <AnimatedNumber value={standardUserCount} />
                    </div>
                    <div className="kpi-sub">Forecast &amp; bulk export access</div>
                  </div>
                </div>

                <section className="pa-card">
                  <div className="pa-card-title">
                    <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <Users size={16} color="#BEF264" /> Registered Accounts
                    </span>
                    <span className={`pill ${authMode === "local_dev" ? "pill-mod" : "pill-high"}`}>
                      {authMode === "local_dev" ? "Local Fallback Mode" : "Azure ADLS Auth"}
                    </span>
                  </div>

                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Name</th>
                          <th>Email</th>
                          <th>Role</th>
                          <th>Organization</th>
                          <th>Use Case</th>
                          <th>Registered</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(usersData?.users ?? []).length === 0 ? (
                          <tr>
                            <td colSpan={6} style={{ textAlign: "center", color: "var(--text-muted)", padding: 24 }}>
                              {loadingUsers ? "Loading registered users..." : "No user accounts found."}
                            </td>
                          </tr>
                        ) : (
                          (usersData?.users ?? []).map((u) => (
                            <tr key={u.email}>
                              <td style={{ fontWeight: 600 }}>{u.name}</td>
                              <td><code>{u.email}</code></td>
                              <td>
                                <span className={`pill ${u.role === "admin" ? "pill-lime" : ""}`}>
                                  {u.role.toUpperCase()}
                                </span>
                              </td>
                              <td style={{ color: "var(--text-muted)" }}>{u.organization || "-"}</td>
                              <td style={{ color: "var(--text-muted)" }}>{u.purpose || "-"}</td>
                              <td className="num" style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                                {u.created_at_utc ? formatSgtShort(u.created_at_utc) : "-"}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            ) : SHOW_URBAN_PLANNER && subTab === "urban" ? (
              <UrbanPlannerPanel onOpenCarpark={onOpenCarpark} refreshToken={refreshToken} />
            ) : subTab === "historical" ? (
              <>
                {/* 4-KPI 7-Week Gold Historical Summary */}
                <div className="kpi-grid">
                  <div className="kpi-box">
                    <div className="kpi-label">7-Week Avg Free Lots</div>
                    <div className="kpi-value num" style={{ color: "var(--historical)" }}>
                      {gold?.overview?.avg_island_occupancy_pct !== undefined ? (
                        <>
                          <AnimatedNumber
                            value={Math.max(0, 100 - Number(gold.overview.avg_island_occupancy_pct))}
                            decimals={1}
                          />
                          %
                        </>
                      ) : (
                        "-"
                      )}
                    </div>
                    <div className="kpi-sub num">
                      Avg occupancy{" "}
                      {gold?.overview?.avg_island_occupancy_pct !== undefined
                        ? `${Number(gold.overview.avg_island_occupancy_pct).toFixed(1)}%`
                        : "-"}
                    </div>
                  </div>

                  <div className="kpi-box">
                    <div className="kpi-label">Verified Hourly Slots</div>
                    <div className="kpi-value num">
                      {gold?.overview?.total_hours ? (
                        <AnimatedNumber value={gold.overview.total_hours} />
                      ) : (
                        "-"
                      )}
                    </div>
                    <div className="kpi-sub num">
                      {gold?.overview?.first_slot_sgt?.slice(0, 10) ?? "-"} to{" "}
                      {gold?.overview?.last_slot_sgt?.slice(0, 10) ?? "-"}
                    </div>
                  </div>

                  <div className="kpi-box">
                    <div className="kpi-label">Peak Pressure Slot</div>
                    <div className="kpi-value num" style={{ color: "var(--avail-low)" }}>
                      {diurnalExtremes
                        ? `${Number(diurnalExtremes.peak.avg_occupancy_pct).toFixed(1)}%`
                        : "-"}
                    </div>
                    <div className="kpi-sub num">
                      {diurnalExtremes
                        ? `${DAY_SHORT[diurnalExtremes.peak.day_of_week]} ${String(
                            diurnalExtremes.peak.hour_of_day_sgt
                          ).padStart(2, "0")}:00 SGT occupied`
                        : "Computing peak"}
                    </div>
                  </div>

                  <div className="kpi-box">
                    <div className="kpi-label">Quietest Window</div>
                    <div className="kpi-value num" style={{ color: "var(--avail-high)" }}>
                      {diurnalExtremes
                        ? `${(100 - Number(diurnalExtremes.trough.avg_occupancy_pct)).toFixed(1)}%`
                        : "-"}
                    </div>
                    <div className="kpi-sub num">
                      {diurnalExtremes
                        ? `${DAY_SHORT[diurnalExtremes.trough.day_of_week]} ${String(
                            diurnalExtremes.trough.hour_of_day_sgt
                          ).padStart(2, "0")}:00 SGT free`
                        : "Computing trough"}
                    </div>
                  </div>
                </div>

                {/* Full 7x24 Interactive Heatmap with Inline Selected-Slot Readout */}
                <section className="pa-card">
                  <div className="pa-card-title" style={{ marginBottom: 12 }}>
                    <div>
                      <span>Weekly Availability Heatmap (% Free Lots, SGT)</span>
                      <div className="muted-meta-line num">
                        <span>Click any cell to inspect</span>
                        <span>·</span>
                        <span>
                          7-week historical average ({gold?.overview.total_hours?.toLocaleString() ?? "-"} verified slots)
                        </span>
                      </div>
                    </div>
                    <div className="pill pill-historical num">
                      {DAY_SHORT[selectedDay]} {String(selectedHour).padStart(2, "0")}:00 SGT:{" "}
                      <strong>
                        {typicalFreeSelected !== undefined ? `${typicalFreeSelected.toFixed(1)}% free` : "-"}
                      </strong>
                    </div>
                  </div>
                  {gold?.diurnal_profile?.length ? (
                    <div className="heatmap-wrap">
                      <div className="heatmap-grid num">
                        <div />
                        {Array.from({ length: 24 }, (_, h) => (
                          <div key={h} className="hm-label">
                            {String(h).padStart(2, "0")}
                          </div>
                        ))}
                        {DAY_SHORT.map((dayName, dIdx) => (
                          <div key={dayName} style={{ display: "contents" }}>
                            <div className="hm-label" style={{ textAlign: "left" }}>
                              {dayName}
                            </div>
                            {Array.from({ length: 24 }, (_, h) => {
                              const freePct = diurnalFreeMap.get(`${dIdx}-${h}`);
                              const rounded = freePct !== undefined ? Math.round(freePct) : undefined;
                              return (
                                <div
                                  key={h}
                                  className="hm-cell"
                                  style={{
                                    background:
                                      rounded !== undefined ? freeHeatColor(rounded) : "#1c273b",
                                    outline:
                                      dIdx === selectedDay && h === selectedHour
                                        ? "2px solid #BEF264"
                                        : "none",
                                    cursor: "pointer",
                                  }}
                                  onClick={() => {
                                    setSelectedDay(dIdx);
                                    setSelectedHour(h);
                                  }}
                                  title={`${DAY_NAMES[dIdx]} ${String(h).padStart(2, "0")}:00 SGT: ${
                                    freePct !== undefined ? `${freePct.toFixed(1)}% free` : "N/A"
                                  }`}
                                >
                                  {rounded !== undefined ? rounded : ""}
                                </div>
                              );
                            })}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                      Gold diurnal analytics are loading...
                    </div>
                  )}
                </section>

                {/* Rolling 24h Live Trend + By Carpark Type */}
                <div className="two-col">
                  <section className="pa-card">
                    <div className="pa-card-title">
                      <span>Recent 24-Hour Free-Lot Trend (%)</span>
                      <span className="muted-meta-inline">169h Feature Cache</span>
                    </div>
                    <div style={{ width: "100%", height: 220 }}>
                      <ResponsiveContainer>
                        <AreaChart data={trendData} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                          <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                          <XAxis dataKey="hour" tick={{ fill: "#94A3B8", fontSize: 11 }} />
                          <YAxis domain={[0, 100]} tick={{ fill: "#94A3B8", fontSize: 11 }} unit="%" />
                          <Tooltip
                            contentStyle={{
                              background: "#0B1120",
                              border: "1px solid #344763",
                              borderRadius: 8,
                              fontSize: 12,
                            }}
                          />
                          <Area
                            type="monotone"
                            dataKey="freePct"
                            name="Free Lots %"
                            stroke="#38BDF8"
                            fill="rgba(56, 189, 248, 0.18)"
                            strokeWidth={2}
                          />
                        </AreaChart>
                      </ResponsiveContainer>
                    </div>
                  </section>

                  <section className="pa-card">
                    <div className="pa-card-title">
                      <span>Avg Occupancy by Car Park Type</span>
                      <span className="muted-meta-inline num">7-week Gold</span>
                    </div>
                    <div style={{ width: "100%", height: 220 }}>
                      <ResponsiveContainer>
                        <BarChart
                          data={goldTypeChart}
                          layout="vertical"
                          margin={{ top: 4, right: 16, left: 6, bottom: 0 }}
                        >
                          <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                          <XAxis type="number" domain={[0, 100]} tick={{ fill: "#94A3B8", fontSize: 11 }} unit="%" />
                          <YAxis
                            type="category"
                            dataKey="label"
                            width={108}
                            tick={{ fill: "#CBD5E1", fontSize: 11 }}
                          />
                          <Tooltip
                            contentStyle={{
                              background: "#0B1120",
                              border: "1px solid #344763",
                              borderRadius: 8,
                              fontSize: 12,
                            }}
                          />
                          <Bar dataKey="avg_occupancy_pct" name="Avg Occupancy %" fill="#38BDF8" radius={[0, 4, 4, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </section>
                </div>

                {/* Collapsible Raw Gold Extreme Site Lists (avoids 380px of static 0%/100% noise by default) */}
                <details className="pa-accordion">
                  <summary>
                    <span>Raw 7-Week Extreme Occupancy Sites (Gold CETAS)</span>
                    <span className="muted-meta-inline" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      Includes static 0%/100% sensors <ChevronDown size={14} />
                    </span>
                  </summary>
                  <div className="two-col">
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
                        Highest Avg Occupancy
                      </div>
                      <div className="table-scroll">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Code</th>
                              <th>Address</th>
                              <th>Avg Occ</th>
                              <th>Near Full</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(gold?.top_high_pressure_carparks ?? []).slice(0, 8).map((r) => (
                              <tr key={r.carpark_number} style={{ cursor: "pointer" }} onClick={() => onOpenCarpark(r.carpark_number)}>
                                <td><strong className="num">{r.carpark_number}</strong></td>
                                <td style={{ color: "var(--text-muted)" }}>{r.address}</td>
                                <td className="num" style={{ color: "var(--avail-low)", fontWeight: 600 }}>
                                  {Number(r.avg_occupancy_pct).toFixed(1)}%
                                </td>
                                <td className="num">{Number(r.pct_hours_near_full).toFixed(1)}%</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>

                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
                        Lowest Avg Occupancy
                      </div>
                      <div className="table-scroll">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Code</th>
                              <th>Address</th>
                              <th>Avg Free</th>
                              <th>Capacity</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(gold?.top_low_pressure_carparks ?? []).slice(0, 8).map((r) => (
                              <tr key={r.carpark_number} style={{ cursor: "pointer" }} onClick={() => onOpenCarpark(r.carpark_number)}>
                                <td><strong className="num">{r.carpark_number}</strong></td>
                                <td style={{ color: "var(--text-muted)" }}>{r.address}</td>
                                <td className="num" style={{ color: "var(--avail-high)", fontWeight: 600 }}>
                                  {(100 - Number(r.avg_occupancy_pct)).toFixed(1)}%
                                </td>
                                <td className="num">{Math.round(r.avg_total_lots)} lots</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                </details>
              </>
            ) : (
              <>
                {/* Compact Active Production Model Card (Zero Pill Soup) */}
                <section className="pa-card">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                        <h2 style={{ fontSize: 18, fontWeight: 800 }}>
                          {m?.model_type ? `${m.model_type} v2 Ensemble` : "Loading model..."}
                        </h2>
                        <span
                          className="muted-meta-inline num"
                          title={m?.model_version ?? undefined}
                        >
                          v{shortVersion(m?.model_version)}
                        </span>
                      </div>
                      <div className="muted-meta-line num">
                        <span>{m?.features?.length ?? "-"} features</span>
                        <span>·</span>
                        <span>{m?.cohort_size?.toLocaleString() ?? "-"} dynamic carparks</span>
                        <span>·</span>
                        <span>
                          Horizons {(m?.supported_horizons_hours ?? [1]).map((h) => `+${h}h`).join("/")}
                        </span>
                        {m?.enrichment_sources?.nea_rainfall_hours_loaded ? (
                          <>
                            <span>·</span>
                            <span>
                              HDB{SHOW_EXTERNAL_FEED_TELEMETRY && ` + NEA (${m.enrichment_sources.nea_rainfall_hours_loaded.toLocaleString()}h)`} + MOM Holidays
                            </span>
                          </>
                        ) : null}
                      </div>
                    </div>

                    <span className={`pill ${pillClassForLevel(driftStatus.level)}`}>
                      {driftStatus.level === "healthy" ? (
                        <ShieldCheck size={12} />
                      ) : (
                        <AlertTriangle size={12} />
                      )}
                      {driftStatus.label}
                    </span>
                  </div>

                  {d?.decision_summary && isVisibleMonitoringText(d.decision_summary) && (
                    <div
                      style={{
                        marginTop: 10,
                        paddingTop: 10,
                        borderTop: "1px solid var(--border)",
                        fontSize: 12,
                        color: "var(--text-muted)",
                      }}
                    >
                      <strong style={{ color: "var(--text)" }}>Gate decision:</strong> {d.decision_summary}
                    </div>
                  )}
                </section>

                {/* Consolidated Multi-Horizon & Multi-Vehicle Accuracy Card */}
                <section className="pa-card">
                  <div className="pa-card-title">
                    <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                      <Layers size={15} color="#A78BFA" /> Multi-Horizon Test Accuracy &amp; P10–P90 Calibration
                    </span>

                    <SlidingSegmentGroup
                      activeKey={vehicleTab}
                      tone={vehicleTab === "C" ? "lime" : "violet"}
                      className="segmented"
                      role="group"
                      aria-label="Vehicle lot type model"
                    >
                      <SlidingSegmentButton
                        slideKey="C"
                        className={`seg-btn ${vehicleTab === "C" ? "active-now" : ""}`}
                        onClick={() => setVehicleTab("C")}
                      >
                        Car (C)
                      </SlidingSegmentButton>
                      <SlidingSegmentButton
                        slideKey="Y"
                        className={`seg-btn ${vehicleTab === "Y" ? "active-forecast" : ""}`}
                        onClick={() => setVehicleTab("Y")}
                      >
                        Moto (Y)
                      </SlidingSegmentButton>
                      <SlidingSegmentButton
                        slideKey="H"
                        className={`seg-btn ${vehicleTab === "H" ? "active-forecast" : ""}`}
                        onClick={() => setVehicleTab("H")}
                      >
                        Heavy (H)
                      </SlidingSegmentButton>
                    </SlidingSegmentGroup>
                  </div>

                  {vehicleTab === "C" ? (
                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Horizon</th>
                            <th>Test MAE</th>
                            <th>Persistence MAE</th>
                            <th>R&sup2;</th>
                            <th>Lots MAE</th>
                            <th>P10–P90 Cov.</th>
                            <th>Band Width</th>
                          </tr>
                        </thead>
                        <tbody>
                          {multiHorizonRows.map((row) => (
                            <tr key={row.horizon}>
                              <td className="num" style={{ fontWeight: 700, color: "var(--forecast)" }}>
                                {row.horizon}
                              </td>
                              <td className="num" style={{ fontWeight: 700, color: "var(--accent)" }}>
                                {row.mae_pp.toFixed(2)} pp
                              </td>
                              <td className="num" style={{ color: "var(--text-muted)" }}>
                                {row.pers_mae_pp !== null && row.pers_mae_pp !== undefined
                                  ? `${row.pers_mae_pp.toFixed(2)} pp`
                                  : "-"}
                              </td>
                              <td className="num">{row.r2.toFixed(4)}</td>
                              <td className="num">{row.lots_mae.toFixed(2)} lots</td>
                              <td className="num" style={{ color: "var(--avail-high)", fontWeight: 600 }}>
                                {row.coverage_pct !== null ? `${row.coverage_pct.toFixed(1)}%` : "-"}
                              </td>
                              <td className="num">
                                {row.width_pp !== null ? `${row.width_pp.toFixed(2)} pp` : "-"}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : selectedAux ? (
                    <>
                      <div className="kpi-grid monitoring-kpis num" style={{ marginBottom: 14 }}>
                        <div className="kpi-box">
                          <div className="kpi-label">Dynamic Cohort</div>
                          <div className="kpi-value">{selectedAux.cohort_size}</div>
                          <div className="kpi-sub">
                            of {selectedAux.total_observed_carparks ?? "-"} observed · {selectedAux.feature_count} features
                          </div>
                        </div>
                        <div className="kpi-box">
                          <div className="kpi-label">Test +1h MAE</div>
                          <div className="kpi-value" style={{ color: "var(--forecast)" }}>
                            {selectedAux.test_mae_pp.toFixed(2)} pp
                          </div>
                          <div className="kpi-sub">
                            {selectedAux.test_available_lots_mae.toFixed(2)} lots · R&sup2; {selectedAux.test_r2.toFixed(3)}
                          </div>
                        </div>
                        <div className="kpi-box">
                          <div className="kpi-label">Gain vs Persistence</div>
                          <div className="kpi-value" style={{ color: "var(--avail-high)" }}>
                            {selectedAux.test_mae_gain_vs_persistence_pct >= 0 ? "+" : ""}
                            {selectedAux.test_mae_gain_vs_persistence_pct.toFixed(1)}%
                          </div>
                          <div className="kpi-sub">
                            Persist. {selectedAux.test_persistence_mae_pp.toFixed(2)} pp
                          </div>
                        </div>
                        {SHOW_EXTERNAL_FEED_TELEMETRY && (
                          <div className="kpi-box">
                            <div className="kpi-label">NEA Rain Gain Share</div>
                            <div className="kpi-value" style={{ color: "var(--historical)" }}>
                              {selectedAux.rainfall_gain_share_pct.toFixed(2)}%
                            </div>
                            <div className="kpi-sub">
                              P10–P90 +1h cov. {selectedAux.coverage_80_test_pct?.["1h"]?.toFixed(1) ?? "-"}%
                            </div>
                          </div>
                        )}
                      </div>
                      <div className="table-scroll">
                        <table className="data-table num">
                          <thead>
                            <tr>
                              <th>Horizon</th>
                              <th>Test MAE</th>
                              <th>P10–P90 Coverage</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(["1h", "2h", "3h"] as const).map((hKey) => (
                              <tr key={hKey}>
                                <td style={{ fontWeight: 700, color: "var(--forecast)" }}>+{hKey}</td>
                                <td style={{ fontWeight: 700 }}>
                                  {hKey === "1h"
                                    ? `${selectedAux.test_mae_pp.toFixed(2)} pp`
                                    : selectedAux.multi_horizon_test_mae_pp?.[hKey] !== undefined
                                    ? `${selectedAux.multi_horizon_test_mae_pp[hKey].toFixed(2)} pp`
                                    : "-"}
                                </td>
                                <td style={{ color: "var(--avail-high)", fontWeight: 600 }}>
                                  {selectedAux.coverage_80_test_pct?.[hKey] !== undefined
                                    ? `${selectedAux.coverage_80_test_pct[hKey].toFixed(1)}%`
                                    : "-"}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </>
                  ) : (
                    <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                      Auxiliary model metrics are not available yet.
                    </div>
                  )}
                </section>

                {/* Validation Benchmark + 3-Tier Drift Monitor */}
                <div className="two-col">
                  <section className="pa-card">
                    <div className="pa-card-title">
                      <span>Validation +1h MAE Comparison (pp)</span>
                      <span className="muted-meta-inline">Lower is better</span>
                    </div>
                    {comparisonRows.length > 0 && (
                      <>
                        <div style={{ width: "100%", height: 195 }}>
                          <ResponsiveContainer>
                            <BarChart data={comparisonRows} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                              <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                              <XAxis dataKey="model" tick={{ fill: "#CBD5E1", fontSize: 11 }} />
                              <YAxis tick={{ fill: "#94A3B8", fontSize: 11 }} unit="pp" />
                              <Tooltip
                                contentStyle={{
                                  background: "#0B1120",
                                  border: "1px solid #344763",
                                  borderRadius: 8,
                                  fontSize: 12,
                                }}
                              />
                              <Bar dataKey="mae_pp" name="Val MAE (pp)" radius={[6, 6, 0, 0]}>
                                {comparisonRows.map((row, idx) => (
                                  <Cell key={idx} fill={row.isWinner ? "#BEF264" : "#475569"} />
                                ))}
                              </Bar>
                            </BarChart>
                          </ResponsiveContainer>
                        </div>
                        <div className="table-scroll" style={{ marginTop: 10 }}>
                          <table className="data-table">
                            <thead>
                              <tr>
                                <th>Model</th>
                                <th>Val MAE</th>
                                <th>Val RMSE</th>
                                <th>Lots MAE</th>
                              </tr>
                            </thead>
                            <tbody>
                              {comparisonRows.map((row) => (
                                <tr key={row.model}>
                                  <td style={{ fontWeight: row.isWinner ? 700 : 400 }}>
                                    {row.model} {row.isWinner ? "(Active)" : ""}
                                  </td>
                                  <td className="num">{row.mae_pp.toFixed(3)} pp</td>
                                  <td className="num">{row.rmse_pp.toFixed(3)} pp</td>
                                  <td className="num">{row.lots_mae.toFixed(2)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    )}
                  </section>

                  <section className="pa-card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                    <div className="pa-card-title" style={{ marginBottom: 0 }}>
                      <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                        <Activity size={15} color="#A78BFA" /> 3-Tier Drift Monitor
                      </span>
                      <span className="muted-meta-inline num">
                        {d?.input_drift?.window_mode === "rolling_24h"
                          ? `Rolling ${d.input_drift.window_hours_used ?? 24}h PSI`
                          : "Single-hour PSI"}
                      </span>
                    </div>

                    <div className="park-card-metrics num">
                      <div className="mini-metric" style={{ padding: "10px 12px" }}>
                        <div className="mini-metric-label">Live Rolling MAE</div>
                        <div style={{ fontSize: 20, fontWeight: 800, color: "var(--accent)", marginTop: 2 }}>
                          {d?.performance.live_mae_pp !== null && d?.performance.live_mae_pp !== undefined
                            ? `${d.performance.live_mae_pp.toFixed(2)} pp`
                            : "Warming up"}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {d?.performance.evaluated_hours ?? 0}h ·{" "}
                          {d?.performance.mae_gain_vs_persistence_pct !== null &&
                          d?.performance.mae_gain_vs_persistence_pct !== undefined
                            ? `+${d.performance.mae_gain_vs_persistence_pct.toFixed(1)}% vs persist.`
                            : `${d?.performance.scored_pairs ?? 0} pairs`}
                        </div>
                      </div>
                      <div className="mini-metric" style={{ padding: "10px 12px" }}>
                        <div className="mini-metric-label">Validation Baseline</div>
                        <div style={{ fontSize: 20, fontWeight: 800, marginTop: 2 }}>
                          {d?.validation_baseline_mae_pp !== null && d?.validation_baseline_mae_pp !== undefined
                            ? `${Number(d.validation_baseline_mae_pp).toFixed(2)} pp`
                            : "-"}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          Pred PSI {d?.prediction_drift.psi?.toFixed(3) ?? "-"} ({d?.prediction_drift.status ?? "-"})
                        </div>
                      </div>
                    </div>

                    <div className="table-scroll">
                      <table className="data-table">
                        <thead>
                          <tr>
                            <th>Feature</th>
                            <th>24h PSI</th>
                            <th>1h PSI</th>
                            <th>Status</th>
                          </tr>
                        </thead>
                        <tbody>
                          {psiEntries.map(([fname, psi]) => {
                            const sh = singleHourPsi[fname];
                            const status =
                              psi === null ? "N/A" : psi >= 0.2 ? "Critical" : psi >= 0.1 ? "Warning" : "Stable";
                            const cls =
                              status === "Critical" ? "pill-low" : status === "Warning" ? "pill-mod" : "pill-high";
                            return (
                              <tr key={fname}>
                                <td className="num">{fname}</td>
                                <td className="num" style={{ fontWeight: 600 }}>
                                  {psi !== null ? psi.toFixed(4) : "-"}
                                </td>
                                <td className="num" style={{ color: "var(--text-muted)" }}>
                                  {sh !== null && sh !== undefined ? sh.toFixed(4) : "-"}
                                </td>
                                <td>
                                  <span className={`pill ${cls}`}>{status}</span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </section>
                </div>

                {/* Top 6 Global Feature Importances (Sqrt visual scale for legibility) */}
                {topGainFeatures.length > 0 && (
                  <section className="pa-card">
                    <div className="pa-card-title">
                      <span>Top 6 Feature Importances (LightGBM Gain %)</span>
                      <span className="muted-meta-inline num">
                        {m?.features?.length ?? 27} total features · sqrt-scaled bars
                      </span>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
                      {topGainFeatures.map(({ feature, pct }) => {
                        const visualWidth = Math.min(100, Math.max(4, Math.sqrt(Math.max(0, pct)) * 10));
                        return (
                          <div key={feature} className="shap-row">
                            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                              <span className="num" style={{ color: "var(--text)" }}>{feature}</span>
                              <span className="num" style={{ color: pct >= 5 ? "var(--accent)" : "var(--forecast)", fontWeight: 600 }}>
                                {pct.toFixed(2)}%
                              </span>
                            </div>
                            <div className="shap-bar-track">
                              <div
                                className="shap-bar-fill"
                                style={{
                                  width: `${visualWidth}%`,
                                  background: pct >= 5 ? "#BEF264" : "#A78BFA",
                                }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                )}

                {/* Collapsible Methodology & Limitations */}
                <details className="pa-accordion">
                  <summary>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
                      <Info size={15} color="#BEF264" /> Methodology, Data Sources &amp; Limitations
                    </span>
                    <ChevronDown size={15} color="var(--text-muted)" />
                  </summary>
                  <div className="three-col" style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                    <div>
                      <strong style={{ color: "var(--text)" }}>Cross-Domain Data Sources</strong>
                      <p style={{ margin: "6px 0 0" }}>
                        HDB Carpark Availability &amp; Catalog{SHOW_EXTERNAL_FEED_TELEMETRY && <>, NEA 5-minute rainfall (<code>data.gov.sg</code>),</>} and official MOM Singapore public holidays. Polled
                        every 5 min into ADLS Gen2 with zero-Spark incremental Parquet compaction.
                      </p>
                    </div>
                    <div>
                      <strong style={{ color: "var(--text)" }}>Multi-Horizon &amp; Explainable ML</strong>
                      <p style={{ margin: "6px 0 0" }}>
                        Dedicated 9-booster LightGBM ensembles predict Car (<code>C</code>), Motorcycle (
                        <code>Y</code>), and Heavy Vehicle (<code>H</code>) occupancy at{" "}
                        <code>+1h/+2h/+3h</code> alongside calibrated <code>P10–P90</code> intervals and
                        TreeSHAP factor attribution, trained strictly on dynamic carparks with zero gap
                        bridging.
                      </p>
                    </div>
                    <div>
                      <strong style={{ color: "var(--text)" }}>Known Limitations</strong>
                      <p style={{ margin: "6px 0 0" }}>
                        Forecasts are statistical estimates, not reserved slots. Road ETAs use public
                        OSRM routing (non-traffic-adjusted) and may not reflect temporary barrier
                        closures or ad-hoc events.
                      </p>
                    </div>
                  </div>
                </details>
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
