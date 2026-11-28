import { useMemo, useState } from "react";
import {
  Sparkles,
  TrendingUp,
  TrendingDown,
  Search,
  AlertTriangle,
  Info,
} from "lucide-react";
import type { CarparkItem, ForecastHorizon, ForecastMeta } from "../api";
import {
  addHoursIso,
  expectedDeltaFromNow,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  formatSgtShort,
} from "../utils/parking";

interface Props {
  carparks: CarparkItem[];
  forecastMeta: ForecastMeta | null;
  horizon: ForecastHorizon;
  onHorizonChange: (horizon: ForecastHorizon) => void;
  onOpenCarpark: (id: string) => void;
}

export function ForecastView({
  carparks,
  forecastMeta,
  horizon,
  onHorizonChange,
  onOpenCarpark,
}: Props) {
  const [cohortOnly, setCohortOnly] = useState(false);
  const [search, setSearch] = useState("");

  const supportedHorizons = (forecastMeta?.supported_horizons_hours ?? [1, 2, 3]) as ForecastHorizon[];
  const activeTargetIso =
    horizon === 1
      ? forecastMeta?.target_slot_sgt
      : addHoursIso(forecastMeta?.input_slot_sgt, horizon) ?? forecastMeta?.target_slot_sgt;

  const stats = useMemo(() => {
    let cohortCount = 0;
    let totalScored = 0;
    let actualOnly = 0;
    let improving = 0;
    let decreasing = 0;
    let steady = 0;

    const scoredList: CarparkItem[] = [];
    for (const cp of carparks) {
      if (cp.data_quality_flag === "constant_full") continue;
      const est = forecastAvailableLots(cp, horizon);
      if (est !== null) {
        totalScored += 1;
        if (cp.forecast?.in_trained_cohort) cohortCount += 1;
        if (!cohortOnly || cp.forecast?.in_trained_cohort) {
          scoredList.push(cp);
          const d = expectedDeltaFromNow(cp, horizon) ?? 0;
          if (d >= 3) improving += 1;
          else if (d <= -3) decreasing += 1;
          else steady += 1;
        }
      } else {
        actualOnly += 1;
      }
    }

    const q = search.trim().toLowerCase();
    const filtered = q
      ? scoredList.filter(
          (c) =>
            c.carpark_number.toLowerCase().includes(q) ||
            (c.address ?? "").toLowerCase().includes(q)
        )
      : scoredList;

    const rising = [...filtered]
      .filter((c) => (expectedDeltaFromNow(c, horizon) ?? 0) > 0)
      .sort((a, b) => (expectedDeltaFromNow(b, horizon) ?? 0) - (expectedDeltaFromNow(a, horizon) ?? 0))
      .slice(0, 14);

    const filling = [...filtered]
      .filter((c) => (expectedDeltaFromNow(c, horizon) ?? 0) < 0)
      .sort((a, b) => (expectedDeltaFromNow(a, horizon) ?? 0) - (expectedDeltaFromNow(b, horizon) ?? 0))
      .slice(0, 14);

    return { cohortCount, totalScored, actualOnly, improving, decreasing, steady, rising, filling };
  }, [carparks, cohortOnly, search, horizon]);

  return (
    <div className="pa-page">
      <div className="pa-container">
        {/* Header */}
        <section className="pa-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Sparkles size={18} color="#A78BFA" />
                <h1 style={{ fontSize: 22, fontWeight: 800 }}>
                  Multi-Horizon Parking Forecast (+{horizon}h)
                </h1>
              </div>
              <p style={{ color: "var(--text-muted)", fontSize: 13.5, margin: "6px 0 0" }}>
                Track where free lots are expected to open up or fill quickly over the next 1 to 3 hours, with calibrated 80% confidence ranges.
              </p>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <div className="segmented" role="group" aria-label="Forecast horizon">
                {supportedHorizons.map((h) => (
                  <button
                    key={h}
                    type="button"
                    className={`seg-btn num ${horizon === h ? "active-forecast" : ""}`}
                    onClick={() => onHorizonChange(h)}
                  >
                    +{h}h
                  </button>
                ))}
              </div>
              <span className="pill pill-forecast num">
                Target: {formatSgtShort(activeTargetIso)}
              </span>
              {forecastMeta?.is_expired && (
                <span className="pill pill-mod">
                  <AlertTriangle size={12} /> Window expired — awaiting next hour
                </span>
              )}
            </div>
          </div>

          <div className="three-col" style={{ marginTop: 16 }}>
            <div className="mini-metric" style={{ padding: "12px 14px" }}>
              <div className="mini-metric-label">Improving availability (&ge; +3 lots in +{horizon}h)</div>
              <div className="num" style={{ fontSize: 24, fontWeight: 800, color: "var(--avail-high)", marginTop: 3 }}>
                {stats.improving.toLocaleString()}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                Steady (&plusmn;2 lots): {stats.steady.toLocaleString()}
              </div>
            </div>

            <div className="mini-metric" style={{ padding: "12px 14px" }}>
              <div className="mini-metric-label">Decreasing availability (&le; -3 lots in +{horizon}h)</div>
              <div className="num" style={{ fontSize: 24, fontWeight: 800, color: "var(--avail-low)", marginTop: 3 }}>
                {stats.decreasing.toLocaleString()}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                Expected to become busier in {horizon}h
              </div>
            </div>

            <div className="mini-metric" style={{ padding: "12px 14px", borderColor: "rgba(167,139,250,0.35)" }}>
              <div className="mini-metric-label" style={{ color: "var(--forecast)" }}>
                Model Coverage ({forecastMeta?.model_type ?? "LightGBM"} v2)
              </div>
              <div className="num" style={{ fontSize: 24, fontWeight: 800, color: "var(--text)", marginTop: 3 }}>
                {stats.totalScored.toLocaleString()}
                <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>
                  {" "}
                  scored
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }} className="num">
                {stats.cohortCount.toLocaleString()} trained cohort · {stats.actualOnly} actual-only
              </div>
            </div>
          </div>

          {/* Filter controls */}
          <div style={{ display: "flex", gap: 10, marginTop: 14, flexWrap: "wrap", alignItems: "center" }}>
            <div className="home-input-wrap" style={{ height: 38, maxWidth: 340 }}>
              <Search size={14} color="#94A3B8" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter by car park code or street..."
                aria-label="Filter forecast changes"
              />
            </div>
            <button
              type="button"
              className={`btn-secondary ${cohortOnly ? "active-violet" : ""}`}
              onClick={() => setCohortOnly((v) => !v)}
            >
              <Sparkles size={13} /> Trained Cohort only ({stats.cohortCount.toLocaleString()})
            </button>
          </div>
        </section>

        {/* Largest Predicted Changes */}
        <div className="two-col">
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--avail-high)" }}>
                <TrendingUp size={16} /> Freeing Up Fastest (+{horizon}h)
              </span>
              <span className="pill pill-high">Expected gain</span>
            </div>

            <table className="data-table">
              <thead>
                <tr>
                  <th>Car Park</th>
                  <th>Now</th>
                  <th>In +{horizon}h (80% band)</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                {stats.rising.map((cp) => {
                  const delta = expectedDeltaFromNow(cp, horizon) ?? 0;
                  const predLots = forecastAvailableLots(cp, horizon);
                  const predFree = forecastAvailabilityRate(cp, horizon);
                  const band = forecastConfidenceBand(cp, horizon);
                  return (
                    <tr key={cp.carpark_number} style={{ cursor: "pointer" }} onClick={() => onOpenCarpark(cp.carpark_number)}>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <strong className="num">{cp.carpark_number}</strong>
                          {cp.forecast?.in_trained_cohort && (
                            <span className="pill pill-forecast" style={{ padding: "1px 6px", fontSize: 10 }}>
                              Cohort
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {cp.address ?? "—"}
                        </div>
                      </td>
                      <td className="num">{cp.lots_available ?? "—"}</td>
                      <td className="num" style={{ color: "var(--forecast)", fontWeight: 600 }}>
                        {predLots ?? "—"}{" "}
                        <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
                          {band
                            ? `(${band.available_lots_low}–${band.available_lots_high})`
                            : predFree !== null
                            ? `(${Math.round(predFree * 100)}%)`
                            : ""}
                        </span>
                      </td>
                      <td className="num" style={{ color: "var(--avail-high)", fontWeight: 700 }}>
                        +{delta} lots
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>

          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--avail-low)" }}>
                <TrendingDown size={16} /> Filling Up Fastest (+{horizon}h)
              </span>
              <span className="pill pill-low">Expected drop</span>
            </div>

            <table className="data-table">
              <thead>
                <tr>
                  <th>Car Park</th>
                  <th>Now</th>
                  <th>In +{horizon}h (80% band)</th>
                  <th>Change</th>
                </tr>
              </thead>
              <tbody>
                {stats.filling.map((cp) => {
                  const delta = expectedDeltaFromNow(cp, horizon) ?? 0;
                  const predLots = forecastAvailableLots(cp, horizon);
                  const predFree = forecastAvailabilityRate(cp, horizon);
                  const band = forecastConfidenceBand(cp, horizon);
                  return (
                    <tr key={cp.carpark_number} style={{ cursor: "pointer" }} onClick={() => onOpenCarpark(cp.carpark_number)}>
                      <td>
                        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                          <strong className="num">{cp.carpark_number}</strong>
                          {cp.forecast?.in_trained_cohort && (
                            <span className="pill pill-forecast" style={{ padding: "1px 6px", fontSize: 10 }}>
                              Cohort
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {cp.address ?? "—"}
                        </div>
                      </td>
                      <td className="num">{cp.lots_available ?? "—"}</td>
                      <td className="num" style={{ color: "var(--forecast)", fontWeight: 600 }}>
                        {predLots ?? "—"}{" "}
                        <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
                          {band
                            ? `(${band.available_lots_low}–${band.available_lots_high})`
                            : predFree !== null
                            ? `(${Math.round(predFree * 100)}%)`
                            : ""}
                        </span>
                      </td>
                      <td className="num" style={{ color: "var(--avail-low)", fontWeight: 700 }}>
                        {delta} lots
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        </div>

        {/* Coverage & Honesty Notice */}
        <div
          className="pa-card"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 10,
            fontSize: 12.5,
            color: "var(--text-muted)",
          }}
        >
          <Info size={16} color="#A78BFA" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>About v2 multi-horizon coverage:</strong> The active LightGBM v2 suite trains
            across Singapore&apos;s full-island dynamic cohort (excluding static stuck sensors) using
            27 cross-domain features — exact temporal lags, HDB facility metadata, MOM public holidays,
            and live NEA rainfall — with separate point and P10–P90 quantile models for{" "}
            <code>+1h</code>, <code>+2h</code>, and <code>+3h</code>. Carparks with missing 168h
            history display <em>Unavailable</em> rather than guessing zero.
          </div>
        </div>
      </div>
    </div>
  );
}
