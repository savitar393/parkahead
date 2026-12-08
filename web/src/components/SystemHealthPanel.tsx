import { useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  CloudRain,
  Cpu,
  Play,
  Radio,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sun,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  api,
  type HealthResponse,
  type ModelHealthResponse,
  type SummaryResponse,
  type TrafficLiveResponse,
} from "../api";
import { formatSgtHour } from "../utils/parking";
import {
  formatAgeSeconds,
  resolveFeedAgeSeconds,
  resolveObservedCarparks,
  type HealthLevel,
  type OverallHealthSummary,
  type SubsystemCheck,
} from "../utils/systemHealth";
import { AnimatedNumber } from "./MotionPrimitives";

interface Props {
  health: HealthResponse | null;
  apiLatencyMs: number | null;
  loadingTelemetry: boolean;
  telemetryError: string | null;
  summary: SummaryResponse | null;
  modelHealth: ModelHealthResponse | null;
  traffic: TrafficLiveResponse | null;
  checks: SubsystemCheck[];
  overall: OverallHealthSummary;
  onRefreshAll: () => Promise<void> | void;
  onOpenCarpark: (id: string) => void;
}

function pillClassForState(state: HealthLevel): string {
  switch (state) {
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

export function SystemHealthPanel({
  health,
  apiLatencyMs,
  loadingTelemetry,
  telemetryError,
  summary,
  modelHealth,
  traffic,
  checks,
  overall,
  onRefreshAll,
  onOpenCarpark,
}: Props) {
  const [opsRunning, setOpsRunning] = useState<"infer" | "drift" | null>(null);
  const [opsFeedback, setOpsFeedback] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);

  const feedAge = resolveFeedAgeSeconds(health, summary);
  const observedCp = resolveObservedCarparks(health, summary);
  const dq = summary?.data_quality;
  const stuckFull = dq?.constant_full_carparks ?? 0;
  const stuckEmpty = dq?.constant_empty_carparks ?? 0;
  const okSensors = Math.max(0, observedCp - stuckFull - stuckEmpty);
  const okPct = observedCp > 0 ? (okSensors / observedCp) * 100 : 0;
  const fullPct = observedCp > 0 ? (stuckFull / observedCp) * 100 : 0;
  const emptyPct = observedCp > 0 ? (stuckEmpty / observedCp) * 100 : 0;

  const weather = health?.weather ?? summary?.weather;
  const fc = health?.forecast ?? summary?.forecast_summary;
  const fcScored =
    health?.forecast?.scored_count ??
    health?.forecast?.scored_carparks ??
    summary?.forecast_summary?.scored_count ??
    0;
  const drift = modelHealth?.drift_report;

  const ingestSeries = useMemo(() => {
    return (summary?.recent_24h_trend ?? []).map((pt) => ({
      hour: pt.hour_slot_sgt.slice(11, 16),
      carparks: pt.carparks_observed,
      freePct:
        pt.occupancy_rate !== null
          ? Number(((1 - pt.occupancy_rate) * 100).toFixed(1))
          : null,
    }));
  }, [summary?.recent_24h_trend]);

  const ingestStats = useMemo(() => {
    const counts = ingestSeries.map((d) => d.carparks).filter((n) => n > 0);
    if (!counts.length) return null;
    const min = Math.min(...counts);
    const max = Math.max(...counts);
    const avg = Math.round(counts.reduce((acc, v) => acc + v, 0) / counts.length);
    return { min, max, avg, slots: counts.length };
  }, [ingestSeries]);

  const vehicleCoverage = useMemo(() => {
    const carTotal = observedCp || modelHealth?.active_model?.cohort_size || 0;
    const moto = modelHealth?.aux_models?.lot_types?.Y;
    const heavy = modelHealth?.aux_models?.lot_types?.H;
    const rows = [
      {
        code: "C",
        label: "Car (C)",
        scored: fcScored,
        total: carTotal,
        color: "#BEF264",
      },
      {
        code: "Y",
        label: "Motorcycle (Y)",
        scored: moto?.live_scored_count ?? 0,
        total: moto?.live_total_carparks ?? moto?.cohort_size ?? 0,
        color: "#A78BFA",
      },
      {
        code: "H",
        label: "Heavy Vehicle (H)",
        scored: heavy?.live_scored_count ?? 0,
        total: heavy?.live_total_carparks ?? heavy?.cohort_size ?? 0,
        color: "#38BDF8",
      },
    ];
    return rows.map((r) => ({
      ...r,
      pct: r.total > 0 ? Math.min(100, (r.scored / r.total) * 100) : 0,
    }));
  }, [observedCp, fcScored, modelHealth]);

  const handleRunInference = async () => {
    setOpsRunning("infer");
    setOpsFeedback(null);
    try {
      const res = await api.adminRunInference();
      setOpsFeedback({ tone: "success", text: res.message });
      await onRefreshAll();
    } catch (err) {
      setOpsFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Failed to run batch inference.",
      });
    } finally {
      setOpsRunning(null);
    }
  };

  const handleEvaluateDrift = async () => {
    setOpsRunning("drift");
    setOpsFeedback(null);
    try {
      const res = await api.adminEvaluateDrift();
      setOpsFeedback({ tone: "success", text: res.message });
      await onRefreshAll();
    } catch (err) {
      setOpsFeedback({
        tone: "error",
        text: err instanceof Error ? err.message : "Failed to evaluate drift gate.",
      });
    } finally {
      setOpsRunning(null);
    }
  };

  return (
    <>
      {telemetryError && (
        <div className="ops-status-banner ops-status-error" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0 }} />
          <span>Telemetry fetch warning: {telemetryError}</span>
        </div>
      )}

      {/* Top 4-KPI Operational Summary */}
      <div className="kpi-grid">
        <div className="kpi-box">
          <div className="kpi-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Server size={13} color="var(--avail-high)" /> Pipeline Status
          </div>
          <div
            className="kpi-value num"
            style={{
              color:
                overall.level === "healthy"
                  ? "var(--avail-high)"
                  : overall.level === "warning"
                  ? "var(--avail-mod)"
                  : overall.level === "critical"
                  ? "var(--avail-low)"
                  : "var(--text)",
            }}
          >
            {overall.healthyCount}/{overall.totalChecks} OK
          </div>
          <div className="kpi-sub num">
            API RTT {apiLatencyMs !== null ? `${apiLatencyMs} ms` : "—"} · Feed age{" "}
            {formatAgeSeconds(feedAge)}
          </div>
        </div>

        <div className="kpi-box">
          <div className="kpi-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Radio size={13} color="var(--accent)" /> Live HDB Coverage
          </div>
          <div className="kpi-value num">
            {observedCp > 0 ? <AnimatedNumber value={observedCp} /> : "—"}
          </div>
          <div className="kpi-sub num">
            {observedCp > 0 ? `${okPct.toFixed(1)}% dynamic sensors` : "Awaiting snapshot"}
            {summary?.total_lots ? ` · ${summary.total_lots.toLocaleString()} lots` : ""}
          </div>
        </div>

        <div className="kpi-box">
          <div className="kpi-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Cpu size={13} color="var(--forecast)" /> Forecast &amp; Drift Gate
          </div>
          <div className="kpi-value num" style={{ color: "var(--forecast)" }}>
            {fcScored > 0 ? <AnimatedNumber value={fcScored} /> : "—"}
          </div>
          <div className="kpi-sub num">
            {fc?.is_expired ? "Slot expired" : fc ? "Active slot" : "Loading"} ·{" "}
            {drift?.retrain_recommended
              ? "Retrain recommended"
              : drift
              ? "Drift gate clear"
              : "Checking gate"}
          </div>
        </div>

        <div className="kpi-box">
          <div className="kpi-label" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {weather?.is_raining ? (
              <CloudRain size={13} color="var(--historical)" />
            ) : (
              <Sun size={13} color="var(--avail-mod)" />
            )}{" "}
            External Feeds (NEA &amp; LTA)
          </div>
          <div className="kpi-value num">
            {traffic?.lta_enabled && traffic.sampled_links > 0 ? (
              <>
                <AnimatedNumber value={traffic.sampled_links} />{" "}
                <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text-muted)" }}>
                  links
                </span>
              </>
            ) : weather ? (
              `${weather.rainfall_island_mean_mm.toFixed(1)} mm/h`
            ) : (
              "—"
            )}
          </div>
          <div className="kpi-sub num">
            NEA {weather ? `${weather.station_count ?? 0} stn` : "—"} · LTA{" "}
            {traffic?.lta_enabled ? `${traffic.incidents_count} incidents` : "standby"}
          </div>
        </div>
      </div>

      {/* Admin Operations Control Strip */}
      <section className="pa-card">
        <div className="ops-bar">
          <div className="ops-meta">
            <div className="ops-meta-title">
              <ShieldCheck size={16} color="var(--accent)" />
              <span>Admin Operations Control Plane</span>
            </div>
            <div className="ops-meta-sub num">
              <span>Forecast target: {formatSgtHour(fc?.target_slot_sgt)}</span>
              <span>·</span>
              <span>Drift checked: {formatSgtHour(drift?.evaluated_at_utc)}</span>
              {summary?.gold_analytics?.cetas_version && (
                <>
                  <span>·</span>
                  <span>Gold CETAS {summary.gold_analytics.cetas_version}</span>
                </>
              )}
              {modelHealth?.active_model?.live_compaction?.total_date_partitions ? (
                <>
                  <span>·</span>
                  <span>
                    Compacted {modelHealth.active_model.live_compaction.total_date_partitions}d
                  </span>
                </>
              ) : null}
            </div>
          </div>

          <div className="ops-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void onRefreshAll()}
              disabled={loadingTelemetry || opsRunning !== null}
            >
              <RefreshCw size={13} className={loadingTelemetry ? "spin" : ""} />
              Refresh Telemetry
            </button>
            <button
              type="button"
              className="btn-secondary active-violet"
              onClick={handleRunInference}
              disabled={opsRunning !== null}
            >
              {opsRunning === "infer" ? (
                <RefreshCw size={13} className="spin" />
              ) : (
                <Play size={13} />
              )}
              Run Batch Inference
            </button>
            <button
              type="button"
              className="btn-secondary active-lime"
              onClick={handleEvaluateDrift}
              disabled={opsRunning !== null}
            >
              {opsRunning === "drift" ? (
                <RefreshCw size={13} className="spin" />
              ) : (
                <Activity size={13} />
              )}
              Evaluate Drift Gate
            </button>
          </div>
        </div>

        {opsFeedback && (
          <div
            role="status"
            aria-atomic="true"
            className={`ops-status-banner ${
              opsFeedback.tone === "success" ? "ops-status-ok" : "ops-status-error"
            }`}
            style={{ marginTop: 12 }}
          >
            {opsFeedback.tone === "success" ? (
              <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            ) : (
              <ShieldAlert size={15} style={{ flexShrink: 0 }} />
            )}
            <span>{opsFeedback.text}</span>
          </div>
        )}
      </section>

      {/* Azure Subsystem Health & SLA Matrix */}
      <section className="pa-card">
        <div className="pa-card-title">
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Server size={16} color="#BEF264" /> Real-Time Azure Subsystem Health &amp; SLA Checks
          </span>
          <span className={`pill num ${pillClassForState(overall.level)}`}>
            {overall.label} ({overall.healthyCount}/{overall.totalChecks})
          </span>
        </div>

        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Subsystem</th>
                <th>Azure Component</th>
                <th>Live Telemetry</th>
                <th>SLA Target</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {checks.map((row) => (
                <tr key={row.id}>
                  <td style={{ fontWeight: 600 }}>{row.subsystem}</td>
                  <td style={{ color: "var(--text-muted)" }}>{row.component}</td>
                  <td className="num">{row.metric}</td>
                  <td className="num" style={{ color: "var(--text-muted)" }}>
                    {row.slaTarget}
                  </td>
                  <td>
                    <span className={`pill ${pillClassForState(row.state)}`}>
                      {row.stateLabel}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* 2-Column Operational Telemetry Charts */}
      <div className="two-col">
        {/* 24-Hour Ingestion Stability */}
        <section className="pa-card">
          <div className="pa-card-title">
            <span>24-Hour Pipeline Ingestion Stability</span>
            <span className="pill pill-historical num">
              {ingestStats
                ? `${ingestStats.slots}/24h · avg ${ingestStats.avg.toLocaleString()} cp/hr`
                : "169h Feature Cache"}
            </span>
          </div>
          {ingestSeries.length > 0 ? (
            <div style={{ width: "100%", height: 220 }}>
              <ResponsiveContainer>
                <AreaChart data={ingestSeries} margin={{ top: 8, right: 12, left: -12, bottom: 0 }}>
                  <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                  <XAxis dataKey="hour" tick={{ fill: "#94A3B8", fontSize: 11 }} />
                  <YAxis
                    domain={["dataMin - 40", "dataMax + 20"]}
                    tick={{ fill: "#94A3B8", fontSize: 11 }}
                  />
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
                    dataKey="carparks"
                    name="Carparks Observed"
                    stroke="#BEF264"
                    fill="rgba(190, 242, 100, 0.16)"
                    strokeWidth={2}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div style={{ padding: "48px 0", textAlign: "center", color: "var(--text-muted)", fontSize: 13 }}>
              Waiting for 24-hour ingestion history...
            </div>
          )}
        </section>

        {/* Live Sensor Quality Guard + Multi-Vehicle Coverage */}
        <section className="pa-card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div>
            <div className="pa-card-title" style={{ marginBottom: 10 }}>
              <span>Live Sensor Data Quality (72h Window)</span>
              <span className="pill pill-high num">
                {observedCp > 0 ? `${okPct.toFixed(1)}% Healthy` : "—"}
              </span>
            </div>

            <div className="health-bar-track" aria-label="Sensor data quality distribution">
              <div
                style={{ width: `${okPct}%`, background: "var(--avail-high)" }}
                title={`Healthy dynamic sensors: ${okSensors.toLocaleString()} (${okPct.toFixed(1)}%)`}
              />
              <div
                style={{ width: `${fullPct}%`, background: "var(--avail-low)" }}
                title={`Constant-full stuck sensors: ${stuckFull} (${fullPct.toFixed(1)}%)`}
              />
              <div
                style={{ width: `${emptyPct}%`, background: "var(--avail-mod)" }}
                title={`Constant-empty stuck sensors: ${stuckEmpty} (${emptyPct.toFixed(1)}%)`}
              />
            </div>

            <div className="health-legend num">
              <span>
                <i style={{ background: "var(--avail-high)" }} /> Dynamic OK:{" "}
                <strong>{okSensors.toLocaleString()}</strong>
              </span>
              <span>
                <i style={{ background: "var(--avail-low)" }} /> Stuck-Full:{" "}
                <strong>{stuckFull}</strong>
              </span>
              <span>
                <i style={{ background: "var(--avail-mod)" }} /> Stuck-Empty:{" "}
                <strong>{stuckEmpty}</strong>
              </span>
            </div>

            {(dq?.sample_constant_full_ids?.length ?? 0) > 0 && (
              <div style={{ marginTop: 10, display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>Quarantined sample:</span>
                {dq!.sample_constant_full_ids.slice(0, 8).map((cpId) => (
                  <button
                    key={cpId}
                    type="button"
                    className="health-sample-chip num"
                    onClick={() => onOpenCarpark(cpId)}
                    title={`Inspect quarantined carpark ${cpId} on Explore map`}
                  >
                    {cpId}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div style={{ borderTop: "1px solid var(--border)", paddingTop: 14 }}>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 10 }}>
              Multi-Vehicle Live Scoring Coverage
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 9 }}>
              {vehicleCoverage.map((row) => (
                <div key={row.code} className="shap-row">
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12 }}>
                    <span style={{ color: "var(--text)" }}>{row.label}</span>
                    <span className="num" style={{ color: "var(--text-muted)" }}>
                      <strong style={{ color: "var(--text)" }}>{row.scored.toLocaleString()}</strong>
                      {" / "}
                      {row.total.toLocaleString()} ({row.pct.toFixed(0)}%)
                    </span>
                  </div>
                  <div className="shap-bar-track">
                    <div
                      className="shap-bar-fill"
                      style={{ width: `${Math.max(row.scored > 0 ? 3 : 0, row.pct)}%`, background: row.color }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
