import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Bike,
  Building2,
  Car,
  Download,
  Leaf,
  RefreshCw,
  Truck,
  Wrench,
  Zap,
} from "lucide-react";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Cell,
} from "recharts";
import { api, type UrbanAnalyticsResponse } from "../api";
import { formatSgtShort } from "../utils/parking";
import { SlidingSegmentGroup } from "./MotionPrimitives";

interface Props {
  onOpenCarpark: (id: string) => void;
}

const SPEEDBAND_LABELS: Record<string, string> = {
  "1": "<10",
  "2": "10-19",
  "3": "20-29",
  "4": "30-39",
  "5": "40-49",
  "6": "50-59",
  "7": "60-69",
  "8": "70+",
};

function bandColor(band: number): string {
  if (band <= 1) return "#FB7185";
  if (band <= 2) return "#F97316";
  if (band <= 3) return "#FBBF24";
  if (band <= 4) return "#38BDF8";
  return "#4ADE80";
}

export function UrbanPlannerPanel({ onOpenCarpark }: Props) {
  const [data, setData] = useState<UrbanAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [evMode, setEvMode] = useState<"overnight" | "fast">("overnight");
  const [auditMode, setAuditMode] = useState<"underutilized" | "bottlenecks">("underutilized");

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
  }, []);

  const speedBandChart = useMemo(() => {
    const raw = data?.traffic_summary.speedband_counts;
    if (!raw) return [];
    return ["1", "2", "3", "4", "5", "6", "7", "8"].map((b) => ({
      band: Number(b),
      label: `${SPEEDBAND_LABELS[b]} km/h`,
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

  // Transparent cruising & CO2 scenario calculation anchored on live near-full carparks (>=85%)
  const impactedSites = Math.max(1, corr.near_full_carparks_now);
  const dailyDivertedTrips = impactedSites * tripsPerSitePerDay;
  const dailyCruisingHoursSaved = (dailyDivertedTrips * cruisingMinSaved) / 60;
  // Assume 15 km/h average estate cruising speed -> distance_km = (min / 60) * 15
  const dailyKmAvoided = dailyCruisingHoursSaved * 15;
  const dailyCo2KgAvoided = (dailyKmAvoided * emissionGPerKm) / 1000;

  return (
    <>
      {/* 1. Live LTA Traffic Congestion & Multimodal Mobility Pulse */}
      <section className="pa-card">
        <div className="pa-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Activity size={16} color="#FB7185" /> Live Singapore Traffic Congestion &amp; Mobility Pulse
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className={`pill ${t.lta_enabled ? "pill-high" : "pill-mod"}`}>
              {t.lta_enabled ? `LTA DataMall Live (${t.sampled_links.toLocaleString()} links)` : "LTA Key Pending"}
            </span>
            <button
              type="button"
              className="btn-secondary"
              style={{ padding: "4px 9px", fontSize: 11.5 }}
              onClick={() => void loadAnalytics()}
              disabled={loading}
            >
              <RefreshCw size={12} /> Refresh
            </button>
          </div>
        </div>

        <div className="kpi-grid num" style={{ marginBottom: 14 }}>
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
              {t.congested_links_pct !== null ? `${t.congested_links_pct}%` : "—"}
            </div>
            <div className="kpi-sub">
              {t.sampled_links.toLocaleString()} LTA v4 SpeedBand links
            </div>
          </div>

          <div className="kpi-box">
            <div className="kpi-label">Expressway / Arterial Speed</div>
            <div className="kpi-value" style={{ fontSize: 20 }}>
              {t.expressway_avg_kmh !== null ? `${t.expressway_avg_kmh}` : "—"}
              <span style={{ fontSize: 13, color: "var(--text-muted)", fontWeight: 500 }}>
                {" "}
                / {t.arterial_avg_kmh !== null ? `${t.arterial_avg_kmh}` : "—"} km/h
              </span>
            </div>
            <div className="kpi-sub">Island mean: {t.overall_avg_kmh ?? "—"} km/h</div>
          </div>

          <div className="kpi-box">
            <div className="kpi-label">Live LTA Traffic Incidents</div>
            <div
              className="kpi-value"
              style={{ color: t.incidents_count > 0 ? "var(--avail-mod)" : "var(--avail-high)" }}
            >
              {t.incidents_count}
            </div>
            <div className="kpi-sub">
              Updated {formatSgtShort(t.fetched_at_utc)}
            </div>
          </div>

          <div className="kpi-box">
            <div className="kpi-label">Live Available Taxis (SG)</div>
            <div className="kpi-value" style={{ color: "var(--historical)" }}>
              {t.taxi_count_island.toLocaleString()}
            </div>
            <div className="kpi-sub">data.gov.sg live GPS fleet density</div>
          </div>
        </div>

        <div className="two-col">
          {/* SpeedBand 1-8 Distribution Chart */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)", marginBottom: 8 }}>
              LTA Road SpeedBand Distribution (Band 1 = &lt;10 km/h Jam → Band 8 = 70+ km/h Free Flow)
            </div>
            {speedBandChart.length > 0 ? (
              <div style={{ width: "100%", height: 195 }}>
                <ResponsiveContainer>
                  <BarChart data={speedBandChart} margin={{ top: 6, right: 8, left: -16, bottom: 0 }}>
                    <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                    <XAxis dataKey="label" tick={{ fill: "#94A3B8", fontSize: 10 }} />
                    <YAxis tick={{ fill: "#94A3B8", fontSize: 10 }} />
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
          </div>

          {/* Live LTA Incidents Feed */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--text-muted)", marginBottom: 8 }}>
              Active LTA Traffic Incidents ({t.incidents.length})
            </div>
            {t.incidents.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 195, overflowY: "auto" }}>
                {t.incidents.map((inc, i) => (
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
          </div>
        </div>
      </section>

      {/* 2. Traffic Congestion <-> Parking Saturation Coupling & Cruising Hotspots */}
      <section className="pa-card">
        <div className="pa-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Car size={16} color="#BEF264" /> Traffic Congestion &harr; HDB Parking Saturation Coupling
          </span>
          <span className="pill num">
            {corr.paired_carparks.toLocaleString()} carparks spatially paired (&le;1.1 km)
          </span>
        </div>

        <div className="three-col num" style={{ marginBottom: 14 }}>
          <div className="kpi-box">
            <div className="kpi-label">Congested Zones (&lt;25 km/h)</div>
            <div className="kpi-value" style={{ color: "var(--avail-low)" }}>
              {corr.congested_zone_avg_occ_pct !== null ? `${corr.congested_zone_avg_occ_pct}%` : "—"}
            </div>
            <div className="kpi-sub">
              Avg HDB occupancy ({corr.congested_zone_count} carparks)
            </div>
          </div>
          <div className="kpi-box">
            <div className="kpi-label">Free-Flow Zones (&ge;40 km/h)</div>
            <div className="kpi-value" style={{ color: "var(--avail-high)" }}>
              {corr.freeflow_zone_avg_occ_pct !== null ? `${corr.freeflow_zone_avg_occ_pct}%` : "—"}
            </div>
            <div className="kpi-sub">
              Avg HDB occupancy ({corr.freeflow_zone_count} carparks)
            </div>
          </div>
          <div className="kpi-box">
            <div className="kpi-label">Live Speed–Occupancy Coupling</div>
            <div className="kpi-value" style={{ color: "var(--forecast)" }}>
              {corr.occ_gap_pp !== null
                ? `${corr.occ_gap_pp >= 0 ? "+" : ""}${corr.occ_gap_pp} pp`
                : "—"}
            </div>
            <div className="kpi-sub">
              Pearson r = {corr.pearson_r_speed_vs_occ !== null ? corr.pearson_r_speed_vs_occ : "—"} (speed vs occ)
            </div>
          </div>
        </div>

        <div className="two-col">
          {/* Top Congested Corridors x Nearby HDB Occupancy */}
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
              Slowest Major Corridors &times; Nearby HDB Parking (&le;1.2 km)
            </div>
            <div style={{ overflowX: "auto" }}>
              <table className="data-table num">
                <thead>
                  <tr>
                    <th>Road Corridor</th>
                    <th>Avg Speed</th>
                    <th>Nearby HDB Occ</th>
                  </tr>
                </thead>
                <tbody>
                  {t.top_congested_roads.slice(0, 8).map((r) => (
                    <tr key={r.road_name}>
                      <td>
                        <strong>{r.road_name}</strong>
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {r.road_category} · {r.link_count} links
                        </div>
                      </td>
                      <td style={{ color: bandColor(r.min_speed_band), fontWeight: 700 }}>
                        {r.avg_speed_kmh} km/h
                      </td>
                      <td>
                        {r.nearby_hdb_avg_occ_pct !== null && r.nearby_hdb_avg_occ_pct !== undefined
                          ? `${r.nearby_hdb_avg_occ_pct}% (${r.nearby_hdb_count})`
                          : "No HDB nearby"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Cruising-for-Parking Congestion Hotspots */}
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 8 }}>
              Cruising-for-Parking Risk Hotspots (Slow Roads + Full Carparks)
            </div>
            {corr.cruising_hotspots.length > 0 ? (
              <div style={{ overflowX: "auto" }}>
                <table className="data-table num">
                  <thead>
                    <tr>
                      <th>Carpark</th>
                      <th>HDB Occ</th>
                      <th>Road Speed</th>
                      <th>Risk</th>
                    </tr>
                  </thead>
                  <tbody>
                    {corr.cruising_hotspots.slice(0, 8).map((h) => (
                      <tr
                        key={h.carpark_number}
                        style={{ cursor: "pointer" }}
                        onClick={() => onOpenCarpark(h.carpark_number)}
                      >
                        <td>
                          <strong>{h.carpark_number}</strong>
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {h.address} · {h.nearby_taxis} taxis nearby
                          </div>
                        </td>
                        <td style={{ color: "var(--avail-low)", fontWeight: 700 }}>
                          {h.occupancy_pct}% ({h.lots_available} free)
                        </td>
                        <td style={{ color: "var(--avail-mod)" }}>{h.nearby_speed_kmh} km/h</td>
                        <td>
                          <span className="pill pill-low">{h.cruising_risk_score}</span>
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

      {/* 3. Singapore Green Plan 2030: EV Charger Siting Intelligence */}
      <section className="pa-card">
        <div className="pa-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Zap size={16} color="#BEF264" /> Singapore Green Plan 2030 — EV Charger Siting (168h Real Profile)
          </span>
          <SlidingSegmentGroup
            activeKey={evMode}
            tone={evMode === "fast" ? "violet" : "lime"}
            className="segmented"
            role="group"
            aria-label="EV charger type"
          >
            <button
              type="button"
              data-slide-key="overnight"
              className={`seg-btn ${evMode === "overnight" ? "active-now" : ""}`}
              onClick={() => setEvMode("overnight")}
            >
              Overnight Slow Chargers
            </button>
            <button
              type="button"
              data-slide-key="fast"
              className={`seg-btn ${evMode === "fast" ? "active-forecast" : ""}`}
              onClick={() => setEvMode("fast")}
            >
              Daytime Fast Chargers
            </button>
          </SlidingSegmentGroup>
        </div>
        <p style={{ color: "var(--text-muted)", fontSize: 12.5, margin: "0 0 12px" }}>
          {evMode === "overnight"
            ? "Ranked by high, stable 22:00–06:00 SGT residential occupancy, night parking eligibility, shelter, and lot capacity (ideal for AC slow chargers)."
            : "Ranked by high 08:00–19:00 SGT occupancy volatility (vehicle turnover) and daytime demand (ideal for DC fast chargers near hubs)."}
        </p>

        <div style={{ overflowX: "auto" }}>
          <table className="data-table num">
            <thead>
              <tr>
                <th>Carpark</th>
                <th>Facility</th>
                <th>Capacity</th>
                <th>{evMode === "overnight" ? "Overnight Occ (22h–06h)" : "Daytime Turnover (Std Dev)"}</th>
                <th>Readiness</th>
              </tr>
            </thead>
            <tbody>
              {(evMode === "overnight" ? ev.overnight_slow_candidates : ev.daytime_fast_candidates).map((r: any) => (
                <tr
                  key={r.carpark_number}
                  style={{ cursor: "pointer" }}
                  onClick={() => onOpenCarpark(r.carpark_number)}
                >
                  <td>
                    <strong>{r.carpark_number}</strong>
                    <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{r.address}</div>
                  </td>
                  <td style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{r.car_park_type}</td>
                  <td>{r.total_lots} lots</td>
                  <td style={{ color: "var(--avail-high)", fontWeight: 700 }}>
                    {evMode === "overnight"
                      ? `${r.overnight_occ_pct}% (±${r.overnight_std_pp} pp)`
                      : `±${r.daytime_turnover_std_pp} pp (${r.daytime_occ_pct}% avg)`}
                  </td>
                  <td>
                    <span className="pill pill-lime">{r.readiness_score} / 100</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 4. B2G Land Capacity Audit + Dynamic Surge-Pricing Spillover Pairs */}
      <div className="two-col">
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
              depsKey={`${land.underutilized_count}-${land.chronic_bottleneck_count}`}
            >
              <button
                type="button"
                data-slide-key="underutilized"
                className={`seg-btn ${auditMode === "underutilized" ? "active-now" : ""}`}
                onClick={() => setAuditMode("underutilized")}
              >
                Under-utilized ({land.underutilized_count})
              </button>
              <button
                type="button"
                data-slide-key="bottlenecks"
                className={`seg-btn ${auditMode === "bottlenecks" ? "active-forecast" : ""}`}
                onClick={() => setAuditMode("bottlenecks")}
              >
                Bottlenecks ({land.chronic_bottleneck_count})
              </button>
            </SlidingSegmentGroup>
          </div>
          <p style={{ color: "var(--text-muted)", fontSize: 12, margin: "0 0 10px" }}>
            {auditMode === "underutilized"
              ? "7-day peak occupancy ≤45% (prioritizing open-air surface lots for green space, housing, or EV hub repurposing)."
              : "Highest share of hours ≥90% saturated over the past 7 days (priority for spillover routing or capacity relief)."}
          </p>
          <div style={{ overflowX: "auto" }}>
            <table className="data-table num">
              <thead>
                <tr>
                  <th>Carpark</th>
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
                        <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {r.address} · {r.car_park_type}
                        </div>
                      </td>
                      <td>
                        {r.avg_occ_pct}% / <strong>{r.peak_occ_pct}%</strong>
                      </td>
                      <td
                        style={{
                          fontWeight: 700,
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

        {/* Dynamic Surge-Pricing & Spillover Relief Opportunities */}
        <section className="pa-card">
          <div className="pa-card-title">
            <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <ArrowRight size={16} color="#A78BFA" /> Dynamic Pricing &amp; Spillover Relief (+1h ML)
            </span>
            <span className="pill pill-forecast">{data.surge_pricing_candidates.length} live pairs</span>
          </div>
          <p style={{ color: "var(--text-muted)", fontSize: 12, margin: "0 0 10px" }}>
            Carparks forecast to exceed 85% occupancy in +1h that sit within 600 m of an under-loaded relief carpark
            (&le;65% predicted) — actionable targets for demand-based pricing or Park-and-Ride nudges.
          </p>
          {data.surge_pricing_candidates.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {data.surge_pricing_candidates.slice(0, 7).map((pair) => (
                <div
                  key={`${pair.congested_id}-${pair.relief_id}`}
                  className="num"
                  style={{
                    padding: "9px 11px",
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
                  <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>
                    Divert to {pair.relief_address} ({pair.relief_pred_avail} est. free lots in +1h)
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
              No ≥22 pp spillover imbalances forecast within 600 m right now.
            </div>
          )}
        </section>
      </div>

      {/* 5. B2B Commercial Fleet Summary + HDB IoT Sensor Maintenance Queue (CSV Export) */}
      <section className="pa-card">
        <div className="pa-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Wrench size={16} color="#FBBF24" /> HDB IoT Sensor Maintenance Queue &amp; Commercial Fleet Capacity
          </span>
          <button
            type="button"
            className="btn-secondary"
            style={{ padding: "5px 10px", fontSize: 12 }}
            onClick={handleExportMaintenanceCsv}
            disabled={data.iot_maintenance_queue.length === 0}
          >
            <Download size={13} /> Export Maintenance CSV ({data.iot_maintenance_queue.length})
          </button>
        </div>

        <div className="three-col num" style={{ marginBottom: 14 }}>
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
            <div className="kpi-sub">{fleet.motorcycle_carparks} carparks reporting live</div>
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
            <div className="kpi-sub">{fleet.heavy_carparks} carparks reporting live</div>
          </div>
          <div className="kpi-box">
            <div className="kpi-label">High-Clearance (&ge;2.15m / Open)</div>
            <div className="kpi-value" style={{ fontSize: 20, color: "var(--historical)" }}>
              {fleet.high_clearance_carparks.toLocaleString()}
            </div>
            <div className="kpi-sub">Van &amp; commercial delivery accessible</div>
          </div>
        </div>

        <div style={{ overflowX: "auto", maxHeight: 240, overflowY: "auto" }}>
          <table className="data-table num">
            <thead>
              <tr>
                <th>Carpark</th>
                <th>Fault Type</th>
                <th>Stuck Duration</th>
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
                      {s.flag === "constant_full" ? "Stuck at 0 free" : "Stuck at 0% occ"}
                    </span>
                  </td>
                  <td>{s.observed_hours_checked}h zero variance</td>
                  <td>
                    {s.lots_available ?? "—"} / {s.total_lots ?? "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 6. Transparent Cruising-Time & CO2 Impact Policy Scenario Simulator */}
      <section className="pa-card">
        <div className="pa-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Leaf size={16} color="#4ADE80" /> Cruising Traffic &amp; CO&#8322; Impact Simulator
          </span>
          <span className="pill">Scenario Estimator · Adjustable Assumptions</span>
        </div>
        <p style={{ color: "var(--text-muted)", fontSize: 12.5, margin: "0 0 12px" }}>
          Transparent policy estimate anchored on the{" "}
          <strong className="num" style={{ color: "var(--text)" }}>
            {corr.near_full_carparks_now}
          </strong>{" "}
          HDB carparks currently &ge;85% full across Singapore (assuming 15 km/h average estate cruising speed).
        </p>

        <div className="three-col" style={{ marginBottom: 14 }}>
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
            <div className="kpi-label">Daily Cruising Distance Avoided</div>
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
            <div className="kpi-sub">~{((dailyCo2KgAvoided * 365) / 1000).toFixed(1)} tonnes CO&#8322;/yr</div>
          </div>
        </div>
      </section>
    </>
  );
}
