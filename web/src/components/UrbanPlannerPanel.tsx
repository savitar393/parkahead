import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bike,
  Building2,
  Car,
  ChevronDown,
  Download,
  Leaf,
  RefreshCw,
  Truck,
  Wrench,
  Zap,
} from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api, type UrbanAnalyticsResponse } from "../api";
import { formatSgtShort } from "../utils/parking";
import { SlidingSegmentButton, SlidingSegmentGroup } from "./MotionPrimitives";

interface Props {
  onOpenCarpark: (id: string) => void;
  refreshToken?: number;
}

type UrbanSection = "traffic" | "siting" | "policy";

const SPEEDBAND_LABELS: Record<string, string> = {
  "1": "<10",
  "2": "10–19",
  "3": "20–29",
  "4": "30–39",
  "5": "40–49",
  "6": "50–59",
  "7": "60–69",
  "8": "70+",
};

function bandColor(band: number): string {
  if (band <= 1) return "#FB7185";
  if (band <= 2) return "#F97316";
  if (band <= 3) return "#FBBF24";
  if (band <= 4) return "#38BDF8";
  return "#4ADE80";
}

function shortFacilityType(raw: string): string {
  const upper = (raw || "").trim().toUpperCase();
  if (upper.includes("SURFACE/MULTI")) return "Surface / MSCP";
  if (upper.includes("MULTI-STOREY")) return "MSCP";
  if (upper.includes("SURFACE")) return "Surface";
  if (upper.includes("BASEMENT")) return "Basement";
  if (upper.includes("COVERED")) return "Covered";
  if (upper.includes("MECHANISED")) return "Mechanised";
  return raw || "-";
}

export function UrbanPlannerPanel({ onOpenCarpark, refreshToken = 0 }: Props) {
  const [data, setData] = useState<UrbanAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [section, setSection] = useState<UrbanSection>("traffic");
  const [evMode, setEvMode] = useState<"overnight" | "fast">("overnight");
  const [auditMode, setAuditMode] = useState<"underutilized" | "bottlenecks">("underutilized");

  const [showAllIncidents, setShowAllIncidents] = useState(false);
  const [showAllEv, setShowAllEv] = useState(false);
  const [showAllPairs, setShowAllPairs] = useState(false);

  // Transparent policy scenario simulator assumptions (all user-adjustable)
  const [tripsPerSitePerDay, setTripsPerSitePerDay] = useState(18);
  const [cruisingMinSaved, setCruisingMinSaved] = useState(5);
  const [emissionGPerKm, setEmissionGPerKm] = useState(135);

  const loadAnalytics = async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.urbanAnalytics(signal);
      if (!signal?.aborted) setData(res);
    } catch (err) {
      if (!signal?.aborted) {
        setError(err instanceof Error ? err.message : "Could not load urban analytics");
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const ctrl = new AbortController();
    void loadAnalytics(ctrl.signal);
    return () => ctrl.abort();
  }, [refreshToken]);

  const speedBandChart = useMemo(() => {
    const raw = data?.traffic_summary.speedband_counts;
    if (!raw) return [];
    return ["1", "2", "3", "4", "5", "6", "7", "8"].map((b) => ({
      band: Number(b),
      label: SPEEDBAND_LABELS[b],
      links: Number(raw[b] ?? 0),
    }));
  }, [data]);

  const handleExportMaintenanceCsv = () => {
    if (!data?.iot_maintenance_queue.length) return;
    const header = [
      "carpark_number",
      "address",
      "car_park_type",
      "anomaly_flag",
      "hours_stuck_checked",
      "total_lots",
      "lots_available",
      "lat",
      "lon",
    ];
    const escape = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = data.iot_maintenance_queue.map((r) =>
      [
        r.carpark_number,
        r.address,
        r.car_park_type,
        r.flag,
        r.observed_hours_checked,
        r.total_lots,
        r.lots_available,
        r.lat,
        r.lon,
      ]
        .map(escape)
        .join(",")
    );
    const csv = [header.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `parkahead-iot-sensor-maintenance-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading && !data) {
    return (
      <section className="pa-card" style={{ textAlign: "center", padding: 36, color: "var(--text-muted)" }}>
        Loading live LTA DataMall traffic speedbands, taxi demand &amp; 168h urban planning analytics...
      </section>
    );
  }

  if (error && !data) {
    return (
      <section className="pa-card">
        <div style={{ color: "var(--avail-low)", fontWeight: 600, marginBottom: 8 }}>
          Could not load Urban Planner analytics: {error}
        </div>
        <button type="button" className="btn-secondary" onClick={() => void loadAnalytics()}>
          <RefreshCw size={14} /> Retry
        </button>
      </section>
    );
  }

  if (!data) return null;

  const t = data.traffic_summary;
  const corr = data.traffic_parking_correlation;
  const ev = data.ev_charger_siting;
  const land = data.land_capacity_audit;
  const fleet = data.commercial_fleet_summary;

  const visibleIncidents = showAllIncidents ? t.incidents : t.incidents.slice(0, 4);
  const pairedCorridors = t.top_congested_roads
    .filter((r) => r.nearby_hdb_avg_occ_pct !== null && r.nearby_hdb_avg_occ_pct !== undefined)
    .slice(0, 6);
  const evRows = evMode === "overnight" ? ev.overnight_slow_candidates : ev.daytime_fast_candidates;
  const visibleEvRows = showAllEv ? evRows : evRows.slice(0, 6);
  const visiblePairs = showAllPairs
    ? data.surge_pricing_candidates
    : data.surge_pricing_candidates.slice(0, 6);

  const impactedSites = Math.max(1, corr.near_full_carparks_now);
  const dailyDivertedTrips = impactedSites * tripsPerSitePerDay;
  const dailyCruisingHoursSaved = (dailyDivertedTrips * cruisingMinSaved) / 60;
  const dailyKmAvoided = dailyCruisingHoursSaved * 15;
  const dailyCo2KgAvoided = (dailyKmAvoided * emissionGPerKm) / 1000;

  return (
    <>
      {/* Focused 3-View Sub-Navigation (Replaces 4-Viewport Vertical Wall) */}
      <div className="urban-subnav">
        <SlidingSegmentGroup
          activeKey={section}
          tone={section === "policy" ? "violet" : "lime"}
          className="segmented insights-tabs"
          role="tablist"
          aria-label="Urban planner views"
        >
          <SlidingSegmentButton
            slideKey="traffic"
            role="tab"
            aria-selected={section === "traffic"}
            className={`seg-btn ${section === "traffic" ? "active-now" : ""}`}
            onClick={() => setSection("traffic")}
          >
            <Activity size={13} />
            Traffic &amp; Coupling
          </SlidingSegmentButton>
          <SlidingSegmentButton
            slideKey="siting"
            role="tab"
            aria-selected={section === "siting"}
            className={`seg-btn ${section === "siting" ? "active-now" : ""}`}
            onClick={() => setSection("siting")}
          >
            <Zap size={13} />
            EV &amp; Land Audit
          </SlidingSegmentButton>
          <SlidingSegmentButton
            slideKey="policy"
            role="tab"
            aria-selected={section === "policy"}
            className={`seg-btn ${section === "policy" ? "active-forecast" : ""}`}
            onClick={() => setSection("policy")}
          >
            <Leaf size={13} />
            Policy &amp; CO&#8322;
          </SlidingSegmentButton>
        </SlidingSegmentGroup>

        <span className="muted-meta-inline num">
          {t.lta_enabled
            ? `LTA DataMall ${t.sampled_links.toLocaleString()} links · Updated ${formatSgtShort(t.fetched_at_utc)}`
            : "LTA feed pending"}
        </span>
      </div>

      {section === "traffic" && (
        <>
          {/* Live LTA Traffic KPIs */}
          <div className="kpi-grid num">
            <div className="kpi-box">
              <div className="kpi-label">Congested Road Links</div>
              <div
                className="kpi-value"
                style={{
                  color:
                    (t.congested_links_pct ?? 0) >= 35
                      ? "var(--avail-low)"
                      : (t.congested_links_pct ?? 0) >= 20
                      ? "var(--avail-mod)"
                      : "var(--avail-high)",
                }}
              >
                {t.congested_links_pct !== null ? `${t.congested_links_pct}%` : "-"}
              </div>
              <div className="kpi-sub">{t.sampled_links.toLocaleString()} LTA v4 links</div>
            </div>

            <div className="kpi-box">
              <div className="kpi-label">Expressway / Arterial</div>
              <div className="kpi-value" style={{ fontSize: 20 }}>
                {t.expressway_avg_kmh !== null ? `${t.expressway_avg_kmh}` : "-"}
                <span style={{ fontSize: 12.5, color: "var(--text-muted)", fontWeight: 500 }}>
                  {" "}
                  / {t.arterial_avg_kmh !== null ? `${t.arterial_avg_kmh}` : "-"} km/h
                </span>
              </div>
              <div className="kpi-sub">Island mean {t.overall_avg_kmh ?? "-"} km/h</div>
            </div>

            <div className="kpi-box">
              <div className="kpi-label">LTA Traffic Incidents</div>
              <div
                className="kpi-value"
                style={{ color: t.incidents_count > 0 ? "var(--avail-mod)" : "var(--avail-high)" }}
              >
                {t.incidents_count}
              </div>
              <div className="kpi-sub">Active island-wide alerts</div>
            </div>

            <div className="kpi-box">
              <div className="kpi-label">Available Taxis (SG)</div>
              <div className="kpi-value" style={{ color: "var(--historical)" }}>
                {t.taxi_count_island.toLocaleString()}
              </div>
              <div className="kpi-sub">Live GPS fleet density</div>
            </div>
          </div>

          {/* SpeedBand Distribution + Clean Non-Nested Incident List */}
          <div className="two-col">
            <section className="pa-card">
              <div className="pa-card-title">
                <span>LTA Road SpeedBand Distribution (km/h)</span>
                <span className="muted-meta-inline">Band 1 Jam → Band 8 Free</span>
              </div>
              {speedBandChart.length > 0 ? (
                <div style={{ width: "100%", height: 210 }}>
                  <ResponsiveContainer>
                    <BarChart data={speedBandChart} margin={{ top: 6, right: 8, left: -16, bottom: 0 }}>
                      <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                      <XAxis dataKey="label" interval={0} tick={{ fill: "#94A3B8", fontSize: 10.5 }} />
                      <YAxis tick={{ fill: "#94A3B8", fontSize: 10.5 }} />
                      <Tooltip
                        contentStyle={{ background: "#0B1120", border: "1px solid #344763", borderRadius: 8, fontSize: 12 }}
                        formatter={(v: any) => [`${Number(v).toLocaleString()} links`, "LTA Road Links"]}
                      />
                      <Bar dataKey="links" radius={[4, 4, 0, 0]}>
                        {speedBandChart.map((row) => (
                          <Cell key={row.band} fill={bandColor(row.band)} />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              ) : (
                <div style={{ color: "var(--text-muted)", fontSize: 12.5 }}>SpeedBand distribution unavailable.</div>
              )}
            </section>

            <section className="pa-card">
              <div className="pa-card-title">
                <span>Active LTA Incidents ({t.incidents.length})</span>
                {t.incidents.length > 4 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: "2px 6px", fontSize: 12 }}
                    onClick={() => setShowAllIncidents((v) => !v)}
                  >
                    {showAllIncidents ? "Show top 4" : `Show all (${t.incidents.length})`}
                  </button>
                )}
              </div>
              {visibleIncidents.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                  {visibleIncidents.map((inc, i) => (
                    <div
                      key={`${inc.type}-${i}`}
                      style={{
                        padding: "8px 10px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        fontSize: 12,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 2 }}>
                        <AlertTriangle size={12} color="#FB7185" />
                        <strong style={{ color: "var(--avail-mod)" }}>{inc.type}</strong>
                      </div>
                      <div style={{ color: "var(--text-muted)", lineHeight: 1.35 }}>{inc.message}</div>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ color: "var(--avail-high)", fontSize: 12.5 }}>
                  No active LTA incidents reported across Singapore right now.
                </div>
              )}
            </section>
          </div>

          {/* Traffic <-> Parking Saturation Coupling */}
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Car size={16} color="#BEF264" /> Traffic Congestion &harr; HDB Parking Coupling
              </span>
              <span className="muted-meta-inline num">
                {corr.paired_carparks.toLocaleString()} carparks paired (&le;1.1 km)
              </span>
            </div>

            <div className="three-col num" style={{ marginBottom: 14 }}>
              <div className="kpi-box">
                <div className="kpi-label">Congested Zones (&lt;25 km/h)</div>
                <div className="kpi-value" style={{ color: "var(--avail-low)" }}>
                  {corr.congested_zone_avg_occ_pct !== null ? `${corr.congested_zone_avg_occ_pct}%` : "-"}
                </div>
                <div className="kpi-sub">Avg occ ({corr.congested_zone_count} carparks)</div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">Free-Flow Zones (&ge;40 km/h)</div>
                <div className="kpi-value" style={{ color: "var(--avail-high)" }}>
                  {corr.freeflow_zone_avg_occ_pct !== null ? `${corr.freeflow_zone_avg_occ_pct}%` : "-"}
                </div>
                <div className="kpi-sub">Avg occ ({corr.freeflow_zone_count} carparks)</div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">Speed–Occupancy Gap</div>
                <div className="kpi-value" style={{ color: "var(--forecast)" }}>
                  {corr.occ_gap_pp !== null
                    ? `${corr.occ_gap_pp >= 0 ? "+" : ""}${corr.occ_gap_pp} pp`
                    : "-"}
                </div>
                <div className="kpi-sub">
                  Pearson r = {corr.pearson_r_speed_vs_occ !== null ? corr.pearson_r_speed_vs_occ : "-"}
                </div>
              </div>
            </div>

            <div className="two-col">
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
                  Slowest Corridors with Nearby HDB (&le;1.2 km)
                </div>
                <div className="table-scroll">
                  <table className="data-table num">
                    <thead>
                      <tr>
                        <th>Road Corridor</th>
                        <th>Speed</th>
                        <th>Nearby HDB</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pairedCorridors.map((r) => (
                        <tr key={r.road_name}>
                          <td>
                            <strong>{r.road_name}</strong>
                            <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                              {r.road_category} · {r.link_count} links
                            </div>
                          </td>
                          <td style={{ color: bandColor(r.min_speed_band), fontWeight: 700, whiteSpace: "nowrap" }}>
                            {r.avg_speed_kmh} km/h
                          </td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            {r.nearby_hdb_avg_occ_pct}% ({r.nearby_hdb_count})
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
                  Cruising-for-Parking Risk Hotspots
                </div>
                {corr.cruising_hotspots.length > 0 ? (
                  <div className="table-scroll">
                    <table className="data-table num">
                      <thead>
                        <tr>
                          <th>Carpark</th>
                          <th>HDB Occ</th>
                          <th>Speed</th>
                          <th>Risk</th>
                        </tr>
                      </thead>
                      <tbody>
                        {corr.cruising_hotspots.slice(0, 6).map((h) => (
                          <tr
                            key={h.carpark_number}
                            style={{ cursor: "pointer" }}
                            onClick={() => onOpenCarpark(h.carpark_number)}
                          >
                            <td>
                              <strong>{h.carpark_number}</strong>
                              <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                {h.address}
                              </div>
                            </td>
                            <td style={{ color: "var(--avail-low)", fontWeight: 700, whiteSpace: "nowrap" }}>
                              {h.occupancy_pct}% ({h.lots_available})
                            </td>
                            <td style={{ color: "var(--avail-mod)", whiteSpace: "nowrap" }}>
                              {h.nearby_speed_kmh} km/h
                            </td>
                            <td style={{ fontWeight: 700, color: "var(--avail-low)" }}>
                              {h.cruising_risk_score}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                    No simultaneous slow-road + near-full cruising hotspots detected right now.
                  </div>
                )}
              </div>
            </div>
          </section>
        </>
      )}

      {section === "siting" && (
        <>
          {/* Dedicated Commercial & Fleet Capacity Strip */}
          <div className="three-col num">
            <div className="kpi-box">
              <div className="kpi-label" style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <Bike size={13} color="#BEF264" /> Motorcycle (Y) Fleet
              </div>
              <div className="kpi-value" style={{ fontSize: 20 }}>
                {fleet.motorcycle_available_lots.toLocaleString()}
                <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>
                  {" "}
                  / {fleet.motorcycle_total_lots.toLocaleString()} free
                </span>
              </div>
              <div className="kpi-sub">{fleet.motorcycle_carparks} sites reporting live</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label" style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <Truck size={13} color="#FBBF24" /> Heavy Vehicle (H) Fleet
              </div>
              <div className="kpi-value" style={{ fontSize: 20 }}>
                {fleet.heavy_available_lots.toLocaleString()}
                <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>
                  {" "}
                  / {fleet.heavy_total_lots.toLocaleString()} free
                </span>
              </div>
              <div className="kpi-sub">{fleet.heavy_carparks} sites reporting live</div>
            </div>
            <div className="kpi-box">
              <div className="kpi-label">High-Clearance (&ge;2.15m / Open)</div>
              <div className="kpi-value" style={{ fontSize: 20, color: "var(--historical)" }}>
                {fleet.high_clearance_carparks.toLocaleString()}
              </div>
              <div className="kpi-sub">Van &amp; commercial delivery accessible</div>
            </div>
          </div>

          {/* EV Charger Siting */}
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Zap size={16} color="#BEF264" /> EV Charger Siting (Green Plan 2030)
              </span>
              <SlidingSegmentGroup
                activeKey={evMode}
                tone={evMode === "fast" ? "violet" : "lime"}
                className="segmented"
                role="group"
                aria-label="EV charger type"
              >
                <SlidingSegmentButton
                  slideKey="overnight"
                  className={`seg-btn ${evMode === "overnight" ? "active-now" : ""}`}
                  onClick={() => setEvMode("overnight")}
                >
                  Overnight Slow
                </SlidingSegmentButton>
                <SlidingSegmentButton
                  slideKey="fast"
                  className={`seg-btn ${evMode === "fast" ? "active-forecast" : ""}`}
                  onClick={() => setEvMode("fast")}
                >
                  Daytime Fast
                </SlidingSegmentButton>
              </SlidingSegmentGroup>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 12.5, margin: "0 0 12px" }}>
              {evMode === "overnight"
                ? "Ranked by high, stable 22:00–06:00 SGT residential occupancy, shelter, and capacity (AC slow chargers)."
                : "Ranked by 08:00–19:00 SGT turnover volatility and daytime demand (DC fast chargers)."}
            </p>

            <div className="table-scroll">
              <table className="data-table num">
                <thead>
                  <tr>
                    <th>Carpark</th>
                    <th>Type</th>
                    <th>Capacity</th>
                    <th>{evMode === "overnight" ? "Overnight Occ (22–06h)" : "Daytime Turnover"}</th>
                    <th>Score</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleEvRows.map((r: any) => (
                    <tr
                      key={r.carpark_number}
                      style={{ cursor: "pointer" }}
                      onClick={() => onOpenCarpark(r.carpark_number)}
                    >
                      <td>
                        <strong>{r.carpark_number}</strong>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{r.address}</div>
                      </td>
                      <td style={{ fontSize: 11.5, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                        {shortFacilityType(r.car_park_type)}
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>{r.total_lots} lots</td>
                      <td style={{ color: "var(--avail-high)", fontWeight: 700, whiteSpace: "nowrap" }}>
                        {evMode === "overnight"
                          ? `${r.overnight_occ_pct}% (±${r.overnight_std_pp} pp)`
                          : `±${r.daytime_turnover_std_pp} pp (${r.daytime_occ_pct}% avg)`}
                      </td>
                      <td style={{ fontWeight: 700, color: "var(--accent)", whiteSpace: "nowrap" }}>
                        {r.readiness_score} / 100
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {evRows.length > 6 && (
              <div style={{ marginTop: 10, textAlign: "right" }}>
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ fontSize: 12 }}
                  onClick={() => setShowAllEv((v) => !v)}
                >
                  {showAllEv ? "Show top 6" : `Show all ${evRows.length} candidates`}
                </button>
              </div>
            )}
          </section>

          {/* Land Capacity Audit */}
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Building2 size={16} color="#38BDF8" /> Land Capacity Audit ({data.history_hours_analyzed}h Window)
              </span>
              <SlidingSegmentGroup
                activeKey={auditMode}
                tone={auditMode === "bottlenecks" ? "violet" : "lime"}
                className="segmented"
                role="group"
                aria-label="Land capacity audit view"
              >
                <SlidingSegmentButton
                  slideKey="underutilized"
                  className={`seg-btn ${auditMode === "underutilized" ? "active-now" : ""}`}
                  onClick={() => setAuditMode("underutilized")}
                >
                  Under-utilized ({land.underutilized_count})
                </SlidingSegmentButton>
                <SlidingSegmentButton
                  slideKey="bottlenecks"
                  className={`seg-btn ${auditMode === "bottlenecks" ? "active-forecast" : ""}`}
                  onClick={() => setAuditMode("bottlenecks")}
                >
                  Bottlenecks ({land.chronic_bottleneck_count})
                </SlidingSegmentButton>
              </SlidingSegmentGroup>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 12, margin: "0 0 10px" }}>
              {auditMode === "underutilized"
                ? "7-day peak occupancy ≤45% (surface lots suited for green space, housing, or EV hub repurposing)."
                : "Highest share of hours ≥90% saturated over the past 7 days (priority for spillover routing)."}
            </p>
            <div className="table-scroll">
              <table className="data-table num">
                <thead>
                  <tr>
                    <th>Carpark</th>
                    <th>Type</th>
                    <th>Avg / Peak Occ</th>
                    <th>{auditMode === "underutilized" ? "Idle at Peak" : "Hours ≥90%"}</th>
                  </tr>
                </thead>
                <tbody>
                  {(auditMode === "underutilized" ? land.underutilized_candidates : land.chronic_bottlenecks)
                    .slice(0, 8)
                    .map((r: any) => (
                      <tr
                        key={r.carpark_number}
                        style={{ cursor: "pointer" }}
                        onClick={() => onOpenCarpark(r.carpark_number)}
                      >
                        <td>
                          <strong>{r.carpark_number}</strong>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{r.address}</div>
                        </td>
                        <td style={{ fontSize: 11.5, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                          {shortFacilityType(r.car_park_type)}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          {r.avg_occ_pct}% / <strong>{r.peak_occ_pct}%</strong>
                        </td>
                        <td
                          style={{
                            fontWeight: 700,
                            whiteSpace: "nowrap",
                            color: auditMode === "underutilized" ? "var(--avail-high)" : "var(--avail-low)",
                          }}
                        >
                          {auditMode === "underutilized"
                            ? `${r.idle_lots_at_peak} / ${r.total_lots} lots`
                            : `${r.pct_hours_above_90}%`}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {section === "policy" && (
        <>
          {/* Cruising-Time & CO2 Impact Policy Scenario Simulator */}
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Leaf size={16} color="#4ADE80" /> Cruising Traffic &amp; CO&#8322; Impact Simulator
              </span>
              <span className="muted-meta-inline num">
                Anchored on {corr.near_full_carparks_now} sites &ge;85% full now
              </span>
            </div>

            <div className="three-col" style={{ marginBottom: 16 }}>
              <label style={{ fontSize: 12, color: "var(--text-muted)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                  <span>Diverted trips / site / day</span>
                  <strong className="num" style={{ color: "var(--text)" }}>{tripsPerSitePerDay}</strong>
                </div>
                <input
                  type="range"
                  min={5}
                  max={60}
                  step={1}
                  value={tripsPerSitePerDay}
                  onChange={(e) => setTripsPerSitePerDay(Number(e.target.value))}
                  style={{ width: "100%", accentColor: "#BEF264" }}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--text-muted)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                  <span>Cruising minutes saved / trip</span>
                  <strong className="num" style={{ color: "var(--text)" }}>{cruisingMinSaved} min</strong>
                </div>
                <input
                  type="range"
                  min={2}
                  max={12}
                  step={1}
                  value={cruisingMinSaved}
                  onChange={(e) => setCruisingMinSaved(Number(e.target.value))}
                  style={{ width: "100%", accentColor: "#BEF264" }}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--text-muted)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                  <span>Vehicle emission factor</span>
                  <strong className="num" style={{ color: "var(--text)" }}>{emissionGPerKm} g/km</strong>
                </div>
                <input
                  type="range"
                  min={90}
                  max={200}
                  step={5}
                  value={emissionGPerKm}
                  onChange={(e) => setEmissionGPerKm(Number(e.target.value))}
                  style={{ width: "100%", accentColor: "#BEF264" }}
                />
              </label>
            </div>

            <div className="three-col num">
              <div className="kpi-box">
                <div className="kpi-label">Daily Cruising Time Saved</div>
                <div className="kpi-value" style={{ color: "var(--accent)" }}>
                  {Math.round(dailyCruisingHoursSaved).toLocaleString()} hrs
                </div>
                <div className="kpi-sub">{dailyDivertedTrips.toLocaleString()} diverted arrivals/day</div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">Daily Distance Avoided</div>
                <div className="kpi-value" style={{ color: "var(--historical)" }}>
                  {Math.round(dailyKmAvoided).toLocaleString()} km
                </div>
                <div className="kpi-sub">At 15 km/h estate search speed</div>
              </div>
              <div className="kpi-box">
                <div className="kpi-label">Estimated CO&#8322; Avoided</div>
                <div className="kpi-value" style={{ color: "var(--avail-high)" }}>
                  {Math.round(dailyCo2KgAvoided).toLocaleString()} kg/day
                </div>
                <div className="kpi-sub">~{((dailyCo2KgAvoided * 365) / 1000).toFixed(1)} tonnes/yr</div>
              </div>
            </div>
          </section>

          {/* Dynamic Surge-Pricing & Spillover Relief Opportunities */}
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <ArrowRight size={16} color="#A78BFA" /> Dynamic Pricing &amp; Spillover Relief (+1h ML)
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className="muted-meta-inline num">
                  Showing {visiblePairs.length} of {data.surge_pricing_candidates.length} live pairs
                </span>
                {data.surge_pricing_candidates.length > 6 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: "2px 6px", fontSize: 12 }}
                    onClick={() => setShowAllPairs((v) => !v)}
                  >
                    {showAllPairs ? "Show 6" : "Show all"}
                  </button>
                )}
              </div>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 12, margin: "0 0 12px" }}>
              Carparks forecast to exceed 85% occupancy in +1h within 600 m of an under-loaded relief carpark (&le;65% predicted).
            </p>
            {visiblePairs.length > 0 ? (
              <div className="two-col" style={{ gap: 10 }}>
                {visiblePairs.map((pair) => (
                  <div
                    key={`${pair.congested_id}-${pair.relief_id}`}
                    className="num"
                    style={{
                      padding: "10px 12px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg)",
                      border: "1px solid var(--border)",
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div>
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ padding: 0, fontWeight: 700, color: "var(--avail-low)" }}
                          onClick={() => onOpenCarpark(pair.congested_id)}
                        >
                          {pair.congested_id} ({pair.congested_pred_occ_pct}%)
                        </button>
                        {" → "}
                        <button
                          type="button"
                          className="btn-ghost"
                          style={{ padding: 0, fontWeight: 700, color: "var(--avail-high)" }}
                          onClick={() => onOpenCarpark(pair.relief_id)}
                        >
                          {pair.relief_id} ({pair.relief_pred_occ_pct}%)
                        </button>
                      </div>
                      <span className="pill pill-lime">
                        -{pair.occ_gap_pp} pp · {pair.distance_m}m
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 3 }}>
                      Divert to {pair.relief_address} ({pair.relief_pred_avail} est. free lots in +1h)
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                No &ge;22 pp spillover imbalances forecast within 600 m right now.
              </div>
            )}
          </section>

          {/* Collapsible IoT Sensor Maintenance CSV Export (Accessible Summary, No Nested Scrollbar) */}
          <details className="pa-accordion">
            <summary>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Wrench size={15} color="#FBBF24" /> HDB IoT Sensor Maintenance Queue ({data.iot_maintenance_queue.length})
              </span>
              <span className="muted-meta-inline" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                Expand &amp; CSV export <ChevronDown size={15} color="var(--text-muted)" />
              </span>
            </summary>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Carparks reporting constant-full or constant-empty occupancy across the rolling 72h window.
              </span>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: "5px 10px", fontSize: 12 }}
                onClick={handleExportMaintenanceCsv}
                disabled={data.iot_maintenance_queue.length === 0}
              >
                <Download size={12} /> Export Maintenance CSV ({data.iot_maintenance_queue.length})
              </button>
            </div>

            <div className="table-scroll">
              <table className="data-table num">
                <thead>
                  <tr>
                    <th>Carpark</th>
                    <th>Fault Type</th>
                    <th>Window</th>
                    <th>Reported Lots</th>
                  </tr>
                </thead>
                <tbody>
                  {data.iot_maintenance_queue.slice(0, 20).map((s) => (
                    <tr
                      key={s.carpark_number}
                      style={{ cursor: "pointer" }}
                      onClick={() => onOpenCarpark(s.carpark_number)}
                    >
                      <td>
                        <strong>{s.carpark_number}</strong>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{s.address}</div>
                      </td>
                      <td>
                        <span className={`pill ${s.flag === "constant_full" ? "pill-low" : "pill-mod"}`}>
                          {s.flag === "constant_full" ? "Stuck full" : "Stuck empty"}
                        </span>
                      </td>
                      <td style={{ whiteSpace: "nowrap" }}>{s.observed_hours_checked}h flat</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {s.lots_available ?? "-"} / {s.total_lots ?? "-"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </>
  );
}
