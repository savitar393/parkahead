import { useEffect, useMemo, useState } from "react";
import {
  BarChart3,
  Cpu,
  ShieldCheck,
  AlertTriangle,
  Activity,
  Info,
  Calendar,
  CloudRain,
  Sun,
  Layers,
  Building2,
  Users,
  RefreshCw,
} from "lucide-react";
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Cell,
} from "recharts";
import { api, type AdminUsersResponse, type ModelHealthResponse, type SummaryResponse } from "../api";
import { AnimatePresence, motion } from "framer-motion";
import { UrbanPlannerPanel } from "./UrbanPlannerPanel";
import {
  AnimatedNumber,
  SlidingSegmentButton,
  SlidingSegmentGroup,
} from "./MotionPrimitives";

interface Props {
  summary: SummaryResponse | null;
  modelHealth: ModelHealthResponse | null;
  onOpenCarpark: (id: string) => void;
}

const DAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function freeHeatColor(freePct: number): string {
  if (freePct >= 68) return "#15803d";
  if (freePct >= 58) return "#0f766e";
  if (freePct >= 50) return "#0369a1";
  if (freePct >= 44) return "#b45309";
  return "#be123c";
}

function formatPriorityTier(tier?: string): { label: string; cls: string } {
  switch (tier) {
    case "tier1_performance":
      return { label: "Tier 1: Performance", cls: "pill-low" };
    case "tier2_distribution_drift":
      return { label: "Tier 2: Distribution Drift", cls: "pill-mod" };
    case "tier3_scheduled_freshness":
      return { label: "Tier 3: Freshness", cls: "pill-forecast" };
    default:
      return { label: "All Tiers Clear", cls: "pill-high" };
  }
}

const INSIGHT_TAB_ORDER = ["historical", "urban", "methodology", "users"] as const;
type InsightSubTab = (typeof INSIGHT_TAB_ORDER)[number];

export function InsightsView({ summary, modelHealth, onOpenCarpark }: Props) {
  const [subTab, setSubTab] = useState<InsightSubTab>("historical");
  const [tabDir, setTabDir] = useState<1 | -1>(1);
  const switchSubTab = (next: InsightSubTab) => {
    const prevIdx = INSIGHT_TAB_ORDER.indexOf(subTab);
    const nextIdx = INSIGHT_TAB_ORDER.indexOf(next);
    if (nextIdx !== prevIdx) setTabDir(nextIdx > prevIdx ? 1 : -1);
    setSubTab(next);
  };
  const [selectedDay, setSelectedDay] = useState(4); // Friday default
  const [selectedHour, setSelectedHour] = useState(18); // 18:00 SGT default
  const [usersData, setUsersData] = useState<AdminUsersResponse | null>(null);
  const [loadingUsers, setLoadingUsers] = useState(false);

  const loadUsers = () => {
    setLoadingUsers(true);
    void api
      .adminUsers()
      .then((res) => setUsersData(res))
      .catch(() => {})
      .finally(() => setLoadingUsers(false));
  };

  useEffect(() => {
    loadUsers();
  }, []);

  const gold = summary?.gold_analytics;
  const weather = summary?.weather;
  const dq = summary?.data_quality;

  const diurnalFreeMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const cell of gold?.diurnal_profile ?? []) {
      const freePct = Math.max(0, Math.min(100, 100 - Number(cell.avg_occupancy_pct)));
      m.set(`${cell.day_of_week}-${cell.hour_of_day_sgt}`, freePct);
    }
    return m;
  }, [gold]);

  const typicalFreeSelected = diurnalFreeMap.get(`${selectedDay}-${selectedHour}`);

  const trendData =
    summary?.recent_24h_trend.map((pt) => ({
      hour: pt.hour_slot_sgt.slice(11, 16),
      freePct: pt.occupancy_rate !== null ? Number(((1 - pt.occupancy_rate) * 100).toFixed(1)) : null,
    })) ?? [];

  const m = modelHealth?.active_model;
  const auxModels = modelHealth?.aux_models;
  const d = modelHealth?.drift_report;
  const valModels = m?.validation?.models ?? {};
  const comparisonRows = Object.entries(valModels).map(([key, stats]: [string, any]) => ({
    model: key
      .replace("hist_gradient_boosting", "HistGB (sklearn)")
      .replace("gradient_boosting", "HistGB (sklearn)")
      .replace("lightgbm", "LightGBM v2")
      .replace("weekly_persistence", "Weekly Persistence")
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

  const topGainFeatures = useMemo(() => {
    const raw = m?.feature_importance_gain_pct;
    if (!raw) return [];
    return Object.entries(raw)
      .map(([feature, pct]) => ({ feature, pct: Number(pct) }))
      .sort((a, b) => b.pct - a.pct)
      .slice(0, 10);
  }, [m?.feature_importance_gain_pct]);

  const psiEntries = Object.entries(d?.input_drift?.psi_by_feature ?? {});
  const singleHourPsi = d?.input_drift?.single_hour_psi_by_feature ?? {};
  const tierBadge = formatPriorityTier(d?.priority_tier);

  return (
    <div className="pa-page">
      <div className="pa-container">
        {/* Header & Sub-tab Switcher */}
        <section className="pa-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
            <div>
              <h1 style={{ fontSize: 22, fontWeight: 800 }}>Insights &amp; Operations</h1>
              <p style={{ color: "var(--text-muted)", fontSize: 13.5, margin: "4px 0 0" }}>
                Historical HDB demand, urban planning telemetry, model health, and user access.
              </p>
            </div>

            <SlidingSegmentGroup
              activeKey={subTab}
              tone={subTab === "methodology" ? "violet" : "lime"}
              className="segmented"
              role="tablist"
              aria-label="Insights views"
            >
              <SlidingSegmentButton
                slideKey="historical"
                role="tab"
                aria-selected={subTab === "historical"}
                className={`seg-btn ${subTab === "historical" ? "active-now" : ""}`}
                onClick={() => switchSubTab("historical")}
              >
                <BarChart3 size={13} />
                Historical Patterns
              </SlidingSegmentButton>
              <SlidingSegmentButton
                slideKey="urban"
                role="tab"
                aria-selected={subTab === "urban"}
                className={`seg-btn ${subTab === "urban" ? "active-now" : ""}`}
                onClick={() => switchSubTab("urban")}
              >
                <Building2 size={13} />
                Urban Planner &amp; Traffic
              </SlidingSegmentButton>
              <SlidingSegmentButton
                slideKey="methodology"
                role="tab"
                aria-selected={subTab === "methodology"}
                className={`seg-btn ${subTab === "methodology" ? "active-forecast" : ""}`}
                onClick={() => switchSubTab("methodology")}
              >
                <Cpu size={13} />
                Model &amp; Drift Health
              </SlidingSegmentButton>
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
        </section>

        <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={subTab}
          className="pa-subview-enter"
          initial={{ opacity: 0, x: tabDir * 18 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: tabDir * -14 }}
          transition={{
            x: { type: "spring", stiffness: 400, damping: 34, mass: 0.8 },
            opacity: { duration: 0.16 },
          }}
        >
        {subTab === "users" ? (
          <section className="pa-card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10, marginBottom: 14 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 17, display: "flex", alignItems: "center", gap: 8 }}>
                  <Users size={18} color="#BEF264" /> Registered Users ({usersData?.total_users ?? 0})
                </h2>
                <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
                  Accounts with full ParkAhead forecast and export access (12-hour sessions).
                </p>
              </div>
              <button
                type="button"
                className="btn-secondary"
                onClick={loadUsers}
                disabled={loadingUsers}
              >
                <RefreshCw size={13} className={loadingUsers ? "spin" : ""} /> Refresh
              </button>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Email</th>
                    <th>Role</th>
                    <th>Organization</th>
                    <th>Use Case</th>
                  </tr>
                </thead>
                <tbody>
                  {(usersData?.users ?? []).map((u) => (
                    <tr key={u.email}>
                      <td style={{ fontWeight: 600 }}>{u.name}</td>
                      <td><code>{u.email}</code></td>
                      <td>
                        <span className={`pill ${u.role === "admin" ? "pill-lime" : ""}`}>
                          {u.role.toUpperCase()}
                        </span>
                      </td>
                      <td style={{ color: "var(--text-muted)" }}>{u.organization || "—"}</td>
                      <td style={{ color: "var(--text-muted)" }}>{u.purpose || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : subTab === "urban" ? (
          <UrbanPlannerPanel onOpenCarpark={onOpenCarpark} />
        ) : subTab === "historical" ? (
          <>
            {/* Live Context Strip (Weather + Sensor Quality) */}
            {(weather || dq) && (
              <div className="two-col">
                {weather && (
                  <section className="pa-card" style={{ padding: "14px 18px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        {weather.is_raining ? (
                          <CloudRain size={20} color="#38BDF8" />
                        ) : (
                          <Sun size={20} color="#FBBF24" />
                        )}
                        <div>
                          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                            Live Singapore NEA Rainfall Feed
                          </div>
                          <div className="num" style={{ fontSize: 15, fontWeight: 700 }}>
                            {weather.is_raining ? "Active rain" : "Dry conditions"} ·{" "}
                            {weather.rainfall_island_mean_mm.toFixed(1)} mm/h island mean
                          </div>
                        </div>
                      </div>
                      <span className="pill num">
                        {weather.raining_stations ?? 0}/{weather.station_count ?? 0} raining
                      </span>
                    </div>
                  </section>
                )}

                {dq && (
                  <section className="pa-card" style={{ padding: "14px 18px" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                      <div>
                        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                          Live Sensor Quality Guard (72h Window)
                        </div>
                        <div className="num" style={{ fontSize: 15, fontWeight: 700 }}>
                          {dq.constant_full_carparks} stuck-full · {dq.constant_empty_carparks} stuck-empty
                        </div>
                      </div>
                      <span className="pill pill-mod">Auto-filtered in Explore</span>
                    </div>
                  </section>
                )}
              </div>
            )}

            {/* Interactive Typical Availability by Day & Hour */}
            <section className="pa-card">
              <div className="pa-card-title">
                <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Calendar size={16} color="#38BDF8" /> Typical Parking Availability by Day &amp;
                  Hour
                </span>
                <span className="pill pill-historical">Historical 7-week average (not ML forecast)</span>
              </div>

              <div className="two-col" style={{ alignItems: "center" }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 6 }}>
                      Day of week
                    </div>
                    <SlidingSegmentGroup
                      activeKey={String(selectedDay)}
                      tone="lime-soft"
                      className="day-segment"
                      role="group"
                      aria-label="Day of week"
                    >
                      {DAY_SHORT.map((name, idx) => (
                        <SlidingSegmentButton
                          key={name}
                          slideKey={String(idx)}
                          className={`day-seg-btn ${selectedDay === idx ? "active" : ""}`}
                          onClick={() => setSelectedDay(idx)}
                        >
                          {name}
                        </SlidingSegmentButton>
                      ))}
                    </SlidingSegmentGroup>
                  </div>

                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
                      <span style={{ color: "var(--text-muted)" }}>Hour of day (SGT)</span>
                      <strong className="num">{String(selectedHour).padStart(2, "0")}:00 SGT</strong>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={23}
                      value={selectedHour}
                      onChange={(e) => setSelectedHour(Number(e.target.value))}
                      style={{ width: "100%", accentColor: "#38BDF8" }}
                    />
                  </div>
                </div>

                <div
                  style={{
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-md)",
                    padding: 18,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 14,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                      {DAY_NAMES[selectedDay]} at {String(selectedHour).padStart(2, "0")}:00 SGT
                    </div>
                    <div className="num" style={{ fontSize: 34, fontWeight: 800, color: "var(--historical)", marginTop: 4 }}>
                      {typicalFreeSelected !== undefined ? (
                        <>
                          <AnimatedNumber value={typicalFreeSelected} decimals={1} />%
                        </>
                      ) : (
                        "—"
                      )}
                    </div>
                    <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                      Typical island-wide free car lots (capacity-weighted)
                    </div>
                  </div>
                  <div style={{ textAlign: "right", fontSize: 12, color: "var(--text-muted)" }}>
                    Based on <strong className="num">{gold?.overview.total_hours ?? "—"}</strong>{" "}
                    verified hourly slots
                    <br />
                    ({gold?.overview.first_slot_sgt?.slice(0, 10) ?? "—"} to{" "}
                    {gold?.overview.last_slot_sgt?.slice(0, 10) ?? "—"})
                  </div>
                </div>
              </div>
            </section>

            {/* Full 7x24 Diurnal Free-Lot Heatmap */}
            <section className="pa-card">
              <div className="pa-card-title">
                <span>Weekly Availability Heatmap (% Free Lots, Capacity-Weighted SGT)</span>
                <span className="pill pill-historical num">CETAS {gold?.cetas_version ?? "—"}</span>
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
                          return (
                            <div
                              key={h}
                              className="hm-cell"
                              style={{
                                background:
                                  freePct !== undefined ? freeHeatColor(freePct) : "#1c273b",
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
                              title={`${DAY_NAMES[dIdx]} ${String(h).padStart(2, "0")}:00 SGT — ${
                                freePct !== undefined ? `${freePct.toFixed(1)}% free` : "N/A"
                              }`}
                            >
                              {freePct !== undefined ? Math.round(freePct) : ""}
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
                  <span>Recent 24-Hour Island Free-Lot Trend (%)</span>
                  <span className="pill pill-historical">169h Feature Cache</span>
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
                  <span>Average Occupancy by HDB Car Park Type</span>
                </div>
                <div style={{ width: "100%", height: 220 }}>
                  <ResponsiveContainer>
                    <BarChart
                      data={(gold?.parking_type_summary ?? []).slice(0, 6)}
                      layout="vertical"
                      margin={{ top: 4, right: 16, left: 16, bottom: 0 }}
                    >
                      <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                      <XAxis type="number" domain={[0, 100]} tick={{ fill: "#94A3B8", fontSize: 11 }} unit="%" />
                      <YAxis
                        type="category"
                        dataKey="car_park_type"
                        width={130}
                        tick={{ fill: "#CBD5E1", fontSize: 10 }}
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

            {/* Pressure Ranking Tables */}
            <div className="two-col">
              <section className="pa-card">
                <div className="pa-card-title">Busiest Car Parks (7-Week Historical)</div>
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
                        <td>
                          <strong className="num">{r.carpark_number}</strong>
                        </td>
                        <td style={{ color: "var(--text-muted)" }}>{r.address}</td>
                        <td className="num" style={{ color: "var(--avail-low)", fontWeight: 600 }}>
                          {Number(r.avg_occupancy_pct).toFixed(1)}%
                        </td>
                        <td className="num">{Number(r.pct_hours_near_full).toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>

              <section className="pa-card">
                <div className="pa-card-title">Most Consistently Available (7-Week Historical)</div>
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
                        <td>
                          <strong className="num">{r.carpark_number}</strong>
                        </td>
                        <td style={{ color: "var(--text-muted)" }}>{r.address}</td>
                        <td className="num" style={{ color: "var(--avail-high)", fontWeight: 600 }}>
                          {(100 - Number(r.avg_occupancy_pct)).toFixed(1)}%
                        </td>
                        <td className="num">{Math.round(r.avg_total_lots)} lots</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            </div>
          </>
        ) : (
          <>
            {/* Active Production Model & Closed-Loop Drift Health */}
            <section className="pa-card">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
                <div>
                  <div style={{ fontSize: 12, color: "var(--forecast)", fontWeight: 700, textTransform: "uppercase" }}>
                    Active Production Model (Azure ML + ADLS Registry)
                  </div>
                  <h2 style={{ fontSize: 19, marginTop: 4 }}>
                    {m?.model_type ?? "Loading..."} ({m?.model_format ?? "—"})
                  </h2>
                  <div className="num" style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 3 }}>
                    Version {m?.model_version ?? "—"} · {m?.features?.length ?? "—"} features ·{" "}
                    {m?.cohort_size?.toLocaleString() ?? "—"} carparks ({m?.cohort_scope ?? "cohort"}) ·
                    Horizons {(m?.supported_horizons_hours ?? [1]).map((h) => `+${h}h`).join("/")}
                  </div>
                  {m?.enrichment_sources && (
                    <div className="area-chips" style={{ marginTop: 8, gap: 6 }}>
                      <span className="pill num">
                        HDB Catalog: {m.enrichment_sources.hdb_catalog_carparks?.toLocaleString() ?? "—"}
                      </span>
                      {m.enrichment_sources.sg_public_holidays_enabled && (
                        <span className="pill">SG MOM Holidays</span>
                      )}
                      <span className="pill num">
                        NEA Rainfall: {m.enrichment_sources.nea_rainfall_hours_loaded?.toLocaleString() ?? "—"}h
                      </span>
                      {m.live_compaction?.total_date_partitions ? (
                        <span className="pill pill-historical num">
                          Live Compacted: {m.live_compaction.total_date_partitions} day(s)
                        </span>
                      ) : null}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <span className={`pill ${tierBadge.cls}`}>{tierBadge.label}</span>
                  {d?.retrain_recommended ? (
                    <span className="pill pill-low">
                      <AlertTriangle size={12} /> Retrain Recommended (ADF Gate)
                    </span>
                  ) : d?.priority_tier && d.priority_tier !== "none" && d?.cooldown.in_cooldown ? (
                    <span className="pill pill-mod">
                      <AlertTriangle size={12} /> Suppressed by 48h Cooldown
                    </span>
                  ) : (
                    <span className="pill pill-high">
                      <ShieldCheck size={12} /> Healthy — No Retrain Needed
                    </span>
                  )}
                </div>
              </div>
              {d?.decision_summary && (
                <div
                  style={{
                    marginTop: 10,
                    padding: "8px 11px",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg)",
                    border: "1px solid var(--border)",
                    fontSize: 12,
                    color: "var(--text-muted)",
                  }}
                >
                  <strong style={{ color: "var(--text)" }}>Gate decision:</strong> {d.decision_summary}
                </div>
              )}
            </section>

            {/* Multi-Horizon & Quantile Calibration Table */}
            {multiHorizonRows.length > 0 && (
              <section className="pa-card">
                <div className="pa-card-title">
                  <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                    <Layers size={15} color="#A78BFA" /> Multi-Horizon Accuracy &amp; P10–P90 Calibration (Unseen Test Week)
                  </span>
                  <span className="pill pill-forecast">Nominal 80% target coverage</span>
                </div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Horizon</th>
                      <th>LightGBM Test MAE</th>
                      <th>Persistence MAE</th>
                      <th>R&sup2;</th>
                      <th>Lots MAE</th>
                      <th>P10–P90 Coverage</th>
                      <th>Mean Band Width</th>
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
                            : "—"}
                        </td>
                        <td className="num">{row.r2.toFixed(4)}</td>
                        <td className="num">{row.lots_mae.toFixed(2)} lots</td>
                        <td className="num" style={{ color: "var(--avail-high)", fontWeight: 600 }}>
                          {row.coverage_pct !== null ? `${row.coverage_pct.toFixed(2)}%` : "—"}
                        </td>
                        <td className="num">
                          {row.width_pp !== null ? `${row.width_pp.toFixed(2)} pp` : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {/* Multi-Vehicle LightGBM Models (Car C · Motorcycle Y · Heavy H) */}
            {auxModels && Object.keys(auxModels.lot_types ?? {}).length > 0 && (
              <section className="pa-card">
                <div className="pa-card-title">
                  <span>Multi-Vehicle LightGBM Benchmark (Car C · Motorcycle Y · Heavy H)</span>
                  <span className="pill pill-lime num">3 Dedicated Models · +1h/+2h/+3h</span>
                </div>
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Vehicle Lot Type</th>
                      <th>Cohort</th>
                      <th>Features</th>
                      <th>Test +1h MAE</th>
                      <th>Test +2h / +3h</th>
                      <th>Lots MAE</th>
                      <th>Test R²</th>
                      <th>Gain vs Persist.</th>
                      <th>P10–P90 Cov.</th>
                      <th>NEA Rain Gain</th>
                    </tr>
                  </thead>
                  <tbody>
                    {m?.test?.models?.lightgbm && (
                      <tr>
                        <td style={{ fontWeight: 700, color: "var(--accent)" }}>Car (C)</td>
                        <td className="num">{m.cohort_size.toLocaleString()}</td>
                        <td className="num">{m.features.length}</td>
                        <td className="num" style={{ fontWeight: 700, color: "var(--accent)" }}>
                          {Number(m.test.models.lightgbm.occupancy_mae_pp).toFixed(2)} pp
                        </td>
                        <td className="num" style={{ color: "var(--text-muted)" }}>
                          {m.multi_horizon?.["2h"]?.test?.occupancy_mae_pp?.toFixed(2) ?? "—"} /{" "}
                          {m.multi_horizon?.["3h"]?.test?.occupancy_mae_pp?.toFixed(2) ?? "—"} pp
                        </td>
                        <td className="num">
                          {Number(m.test.models.lightgbm.available_lots_mae).toFixed(2)} lots
                        </td>
                        <td className="num">{Number(m.test.models.lightgbm.r2).toFixed(4)}</td>
                        <td className="num" style={{ color: "var(--avail-high)", fontWeight: 600 }}>
                          {m.test.models.persistence?.occupancy_mae_pp
                            ? `+${(
                                (1 -
                                  m.test.models.lightgbm.occupancy_mae_pp /
                                    m.test.models.persistence.occupancy_mae_pp) *
                                100
                              ).toFixed(1)}%`
                            : "—"}
                        </td>
                        <td className="num">
                          {m.multi_horizon?.["1h"]?.test_quantiles?.empirical_coverage_80_pct?.toFixed(1) ?? "—"}%
                        </td>
                        <td className="num" style={{ color: "var(--historical)" }}>
                          {(
                            (m.feature_importance_gain_pct?.rainfall_island_mean_mm ?? 0) +
                            (m.feature_importance_gain_pct?.is_raining ?? 0)
                          ).toFixed(2)}
                          %
                        </td>
                      </tr>
                    )}
                    {(["Y", "H"] as const).map((lt) => {
                      const info = auxModels.lot_types[lt];
                      if (!info) return null;
                      return (
                        <tr key={lt}>
                          <td style={{ fontWeight: 700, color: "var(--forecast)" }}>
                            {info.lot_type_label}
                          </td>
                          <td className="num">
                            {info.cohort_size.toLocaleString()}
                            {info.total_observed_carparks
                              ? ` / ${info.total_observed_carparks}`
                              : ""}
                          </td>
                          <td className="num">{info.feature_count}</td>
                          <td className="num" style={{ fontWeight: 700, color: "var(--forecast)" }}>
                            {info.test_mae_pp.toFixed(2)} pp
                          </td>
                          <td className="num" style={{ color: "var(--text-muted)" }}>
                            {info.multi_horizon_test_mae_pp?.["2h"]?.toFixed(2) ?? "—"} /{" "}
                            {info.multi_horizon_test_mae_pp?.["3h"]?.toFixed(2) ?? "—"} pp
                          </td>
                          <td className="num">{info.test_available_lots_mae.toFixed(2)} lots</td>
                          <td className="num">{info.test_r2.toFixed(4)}</td>
                          <td
                            className="num"
                            style={{
                              color:
                                info.test_mae_gain_vs_persistence_pct >= 0
                                  ? "var(--avail-high)"
                                  : "var(--avail-mod)",
                              fontWeight: 600,
                            }}
                          >
                            {info.test_mae_gain_vs_persistence_pct >= 0 ? "+" : ""}
                            {info.test_mae_gain_vs_persistence_pct.toFixed(1)}%
                          </td>
                          <td className="num">
                            {info.coverage_80_test_pct?.["1h"]?.toFixed(1) ?? "—"}%
                          </td>
                          <td className="num" style={{ color: "var(--historical)" }}>
                            {info.rainfall_gain_share_pct.toFixed(2)}%
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 8 }}>
                  All three vehicle models are evaluated on the exact same 7-week Singapore archive
                  (4w train / 1w val / 1w test, static sensors excluded strictly on training split)
                  with zero-leakage exact-hour lags and NEA rainfall ablation.
                </div>
              </section>
            )}

            <div className="two-col">
              {/* LightGBM vs HistGB vs Baselines */}
              <section className="pa-card">
                <div className="pa-card-title">
                  <span>Full-Island +1h Benchmark — Validation MAE (pp)</span>
                </div>
                {comparisonRows.length > 0 && (
                  <>
                    <div style={{ width: "100%", height: 210 }}>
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
                    <table className="data-table" style={{ marginTop: 10 }}>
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
                  </>
                )}
              </section>

              {/* Drift & Performance Monitor (3-Tier + Rolling 24h PSI) */}
              <section className="pa-card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div className="pa-card-title" style={{ marginBottom: 0 }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                    <Activity size={15} color="#A78BFA" /> 3-Tier Drift Monitor
                  </span>
                  <span className="pill pill-historical num">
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
                        : "—"}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      Prediction PSI: {d?.prediction_drift.psi?.toFixed(3) ?? "—"} ({d?.prediction_drift.status ?? "—"})
                    </div>
                  </div>
                </div>

                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Monitored Feature</th>
                      <th>Rolling 24h PSI</th>
                      <th>1h Diagnostic</th>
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
                            {psi !== null ? psi.toFixed(4) : "—"}
                          </td>
                          <td className="num" style={{ color: "var(--text-muted)" }}>
                            {sh !== null && sh !== undefined ? sh.toFixed(4) : "—"}
                          </td>
                          <td>
                            <span className={`pill ${cls}`}>{status}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </section>
            </div>

            {/* Global Feature Importance (Gain %) */}
            {topGainFeatures.length > 0 && (
              <section className="pa-card">
                <div className="pa-card-title">
                  <span>Top 10 Global Feature Importances (LightGBM Gain %)</span>
                  <span className="pill num">27 Total Features</span>
                </div>
                <div className="two-col" style={{ gap: 12 }}>
                  {topGainFeatures.map(({ feature, pct }) => (
                    <div key={feature} className="shap-row">
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                        <span className="num" style={{ color: "var(--text)" }}>{feature}</span>
                        <span className="num" style={{ color: "var(--accent)", fontWeight: 600 }}>
                          {pct.toFixed(2)}%
                        </span>
                      </div>
                      <div className="shap-bar-track">
                        <div
                          className="shap-bar-fill"
                          style={{
                            width: `${Math.min(100, Math.max(2, pct))}%`,
                            background: pct >= 5 ? "#BEF264" : "#A78BFA",
                          }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Methodology & Caveats */}
            <section className="pa-card">
              <div className="pa-card-title">
                <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <Info size={16} color="#BEF264" /> Methodology, Data Sources &amp; Limitations
                </span>
              </div>
              <div className="three-col" style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
                <div>
                  <strong style={{ color: "var(--text)" }}>Cross-Domain Data Sources</strong>
                  <p style={{ margin: "6px 0 0" }}>
                    HDB Carpark Availability &amp; Catalog, NEA 5-minute rainfall (
                    <code>data.gov.sg</code>), and official MOM Singapore public holidays. Polled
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
            </section>
          </>
        )}
        </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
