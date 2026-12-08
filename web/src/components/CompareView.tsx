import { useMemo, useState } from "react";
import {
  Scale,
  Plus,
  X,
  Navigation,
  ExternalLink,
  Sparkles,
  TrendingUp,
  TrendingDown,
  AlertTriangle,
} from "lucide-react";
import type { CarparkItem, ForecastHorizon, ForecastMeta } from "../api";
import {
  availabilityTier,
  currentAvailabilityRate,
  expectedDeltaFromNow,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  formatDistance,
  formatFacilityLabel,
  formatSgtShort,
  googleMapsDirectionsUrl,
  haversineMeters,
  tierColor,
  type DestinationAnchor,
} from "../utils/parking";
import { AnimatePresence, motion } from "framer-motion";
import { AvailabilityMeter, SPRING_PANEL, SPRING_POP } from "./MotionPrimitives";

interface Props {
  carparks: CarparkItem[];
  compareIds: string[];
  anchor: DestinationAnchor | null;
  forecastMeta: ForecastMeta | null;
  horizon: ForecastHorizon;
  onAddCompare: (id: string) => void;
  onRemoveCompare: (id: string) => void;
  onClearCompare: () => void;
  onAutoFillTop3: () => void;
  onOpenCarpark: (id: string) => void;
}

export function CompareView({
  carparks,
  compareIds,
  anchor,
  forecastMeta,
  horizon,
  onAddCompare,
  onRemoveCompare,
  onClearCompare,
  onAutoFillTop3,
  onOpenCarpark,
}: Props) {
  const [pickerQuery, setPickerQuery] = useState("");

  const selected = useMemo(() => {
    const map = new Map(carparks.map((c) => [c.carpark_number, c]));
    return compareIds.map((id) => map.get(id)).filter((x): x is CarparkItem => Boolean(x));
  }, [carparks, compareIds]);

  const suggestions = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    if (q.length < 1) return [];
    const existing = new Set(compareIds);
    return carparks
      .filter(
        (c) =>
          !existing.has(c.carpark_number) &&
          (c.carpark_number.toLowerCase().includes(q) ||
            (c.address ?? "").toLowerCase().includes(q))
      )
      .slice(0, 6);
  }, [carparks, compareIds, pickerQuery]);

  const bestId = useMemo(() => {
    if (selected.length < 2) return null;
    let best: { id: string; score: number } | null = null;
    for (const cp of selected) {
      const rate = forecastAvailabilityRate(cp, horizon) ?? currentAvailabilityRate(cp) ?? 0;
      const lots = forecastAvailableLots(cp, horizon) ?? cp.lots_available ?? 0;
      const dist =
        anchor && cp.lat !== null && cp.lon !== null
          ? haversineMeters(anchor.lat, anchor.lon, cp.lat, cp.lon)
          : 500;
      const penalty = cp.data_quality_flag === "constant_full" ? -35 : 0;
      const score = rate * 40 + Math.min(1, lots / 120) * 25 + Math.max(0, 1 - dist / 2000) * 35 + penalty;
      if (!best || score > best.score) best = { id: cp.carpark_number, score };
    }
    return best?.id ?? null;
  }, [selected, anchor, horizon]);

  return (
    <div className="pa-page">
      <div className="pa-container">
        <section className="pa-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Scale size={18} color="#BEF264" />
                <h1 style={{ fontSize: 22, fontWeight: 800 }}>Compare Car Parks</h1>
              </div>
              <p style={{ color: "var(--text-muted)", fontSize: 13.5, margin: "6px 0 0" }}>
                Compare up to 3 HDB car parks side by side across live spaces, +1h–+3h forecasts, and facility specs.
              </p>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              {selected.length < 3 && (
                <button type="button" className="btn-secondary" onClick={onAutoFillTop3}>
                  <Sparkles size={14} color="#BEF264" /> Suggest top 3
                </button>
              )}
              {selected.length > 0 && (
                <button type="button" className="btn-ghost" onClick={onClearCompare}>
                  Clear all
                </button>
              )}
            </div>
          </div>

          {selected.length < 3 && (
            <div style={{ marginTop: 14, maxWidth: 420 }}>
              <div className="home-input-wrap" style={{ height: 40 }}>
                <Plus size={15} color="#BEF264" />
                <input
                  type="search"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  placeholder="Add car park code or street to compare (max 3)..."
                  aria-label="Add car park to compare"
                />
              </div>
              <AnimatePresence>
                {suggestions.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0, y: -6, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -6, scale: 0.98 }}
                    transition={SPRING_POP}
                    style={{
                      marginTop: 6,
                      background: "var(--bg)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: "var(--radius-md)",
                      padding: 6,
                      display: "flex",
                      flexDirection: "column",
                      gap: 3,
                    }}
                  >
                    {suggestions.map((cp) => (
                      <button
                        key={cp.carpark_number}
                        type="button"
                        className="btn-ghost"
                        style={{ width: "100%", justifyContent: "space-between", padding: "7px 10px" }}
                        onClick={() => {
                          onAddCompare(cp.carpark_number);
                          setPickerQuery("");
                        }}
                      >
                        <span style={{ color: "var(--text)" }}>
                          <strong className="num">{cp.carpark_number}</strong> ·{" "}
                          <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                            {cp.address ?? "—"}
                          </span>
                        </span>
                        <span className="num" style={{ color: "var(--avail-high)", fontSize: 12 }}>
                          {cp.lots_available ?? "—"} free
                        </span>
                      </button>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </section>

        {selected.length === 0 ? (
          <div className="pa-card" style={{ textAlign: "center", padding: "40px 20px" }}>
            <Scale size={28} color="#94A3B8" style={{ marginBottom: 10 }} />
            <h2 style={{ fontSize: 16 }}>Nothing to compare yet</h2>
            <p style={{ color: "var(--text-muted)", fontSize: 13, maxWidth: 400, margin: "6px auto 16px" }}>
              Pick car parks above, tap Compare on any map card, or load the top 3 matches automatically.
            </p>
            <button type="button" className="btn-primary" onClick={onAutoFillTop3}>
              <Sparkles size={15} /> Compare top 3
            </button>
          </div>
        ) : (
          <div className="compare-columns">
            <AnimatePresence mode="popLayout">
            {selected.map((cp) => {
              const isBest = cp.carpark_number === bestId;
              const curRate = currentAvailabilityRate(cp);
              const predRate = forecastAvailabilityRate(cp, horizon);
              const predLots = forecastAvailableLots(cp, horizon);
              const band = forecastConfidenceBand(cp, horizon);
              const lots1 = forecastAvailableLots(cp, 1);
              const lots2 = forecastAvailableLots(cp, 2);
              const lots3 = forecastAvailableLots(cp, 3);
              const curTier = availabilityTier(curRate);
              const predTier = availabilityTier(predRate);
              const delta = expectedDeltaFromNow(cp, horizon);
              const dist =
                anchor && cp.lat !== null && cp.lon !== null
                  ? haversineMeters(anchor.lat, anchor.lon, cp.lat, cp.lon)
                  : null;

              return (
                <motion.div
                  key={cp.carpark_number}
                  layout
                  initial={{ opacity: 0, y: 14, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.94 }}
                  transition={SPRING_PANEL}
                  className={`compare-card ${isBest ? "best" : ""}`}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          onClick={() => onOpenCarpark(cp.carpark_number)}
                          style={{
                            border: "none",
                            background: "transparent",
                            padding: 0,
                            fontFamily: "var(--font-heading)",
                            fontSize: 18,
                            fontWeight: 800,
                            color: "var(--text)",
                          }}
                          className="num"
                        >
                          {cp.carpark_number}
                        </button>
                        {isBest && <span className="pill pill-lime">Best Choice</span>}
                        {cp.data_quality_flag === "constant_full" && (
                          <span className="pill pill-mod">
                            <AlertTriangle size={10} /> Stuck sensor
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                        {cp.address ?? "Address unavailable"}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ padding: 5 }}
                      onClick={() => onRemoveCompare(cp.carpark_number)}
                      aria-label={`Remove ${cp.carpark_number}`}
                    >
                      <X size={14} />
                    </button>
                  </div>

                  {/* Highlighted Now vs +Nh */}
                  <div className="park-card-metrics num">
                    <div className="mini-metric">
                      <div className="mini-metric-label">Available now</div>
                      <div style={{ fontSize: 20, fontWeight: 800, color: tierColor(curTier) }}>
                        {cp.lots_available ?? "—"}
                      </div>
                      <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {curRate !== null ? `${Math.round(curRate * 100)}% free` : "—"}
                      </div>
                      <div style={{ marginTop: 6 }}>
                        <AvailabilityMeter ratio={curRate} color={tierColor(curTier)} />
                      </div>
                    </div>
                    <div
                      className="mini-metric"
                      style={{ borderColor: predRate !== null ? "rgba(167,139,250,0.4)" : "var(--border)" }}
                    >
                      <div className="mini-metric-label" style={{ color: "var(--forecast)" }}>
                        In +{horizon}h (est.)
                      </div>
                      <div style={{ fontSize: 20, fontWeight: 800, color: tierColor(predTier) }}>
                        {predLots ?? "N/A"}
                      </div>
                      <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                        {band
                          ? `80%: ${band.available_lots_low}–${band.available_lots_high}`
                          : predRate !== null
                          ? `${Math.round(predRate * 100)}% free`
                          : "Unavailable"}
                      </div>
                      <div style={{ marginTop: 6 }}>
                        <AvailabilityMeter ratio={predRate} color={tierColor(predTier)} />
                      </div>
                    </div>
                  </div>

                  <div>
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>+1h / +2h / +3h lots</span>
                      <strong className="num" style={{ color: "var(--forecast)" }}>
                        {lots1 ?? "—"} → {lots2 ?? "—"} → {lots3 ?? "—"}
                      </strong>
                    </div>
                    {dist !== null && (
                      <div className="compare-row">
                        <span style={{ color: "var(--text-muted)" }}>Distance ({anchor?.label})</span>
                        <strong className="num">{formatDistance(dist)}</strong>
                      </div>
                    )}
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>Total capacity</span>
                      <strong className="num">{cp.total_lots ?? "—"} lots</strong>
                    </div>
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>Expected +{horizon}h change</span>
                      {delta !== null ? (
                        <strong
                          className="num"
                          style={{
                            color: delta >= 0 ? "var(--avail-high)" : "var(--avail-low)",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                          }}
                        >
                          {delta >= 0 ? <TrendingUp size={13} /> : <TrendingDown size={13} />}
                          {delta >= 0 ? `+${delta}` : delta} lots
                        </strong>
                      ) : (
                        <span style={{ color: "var(--text-muted)" }}>Unavailable</span>
                      )}
                    </div>
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>Type</span>
                      <span>{formatFacilityLabel(cp.car_park_type)}</span>
                    </div>
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>Night parking</span>
                      <span>{formatFacilityLabel(cp.night_parking)}</span>
                    </div>
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>Free parking</span>
                      <span>{formatFacilityLabel(cp.free_parking)}</span>
                    </div>
                    <div className="compare-row">
                      <span style={{ color: "var(--text-muted)" }}>Gantry height</span>
                      <span className="num">
                        {cp.gantry_height ? `${cp.gantry_height} m` : "Open / None"}
                      </span>
                    </div>
                  </div>

                  {cp.lat !== null && cp.lon !== null && (
                    <a
                      href={googleMapsDirectionsUrl(cp.lat, cp.lon)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={isBest ? "btn-primary" : "btn-secondary"}
                      style={{ width: "100%", textDecoration: "none" }}
                    >
                      <Navigation size={14} /> Get directions <ExternalLink size={12} />
                    </a>
                  )}
                </motion.div>
              );
            })}
            </AnimatePresence>
          </div>
        )}

        {selected.length > 0 && (
          <div style={{ fontSize: 12, color: "var(--text-muted)", textAlign: "center" }} className="num">
            Forecast issued for {formatSgtShort(forecastMeta?.target_slot_sgt)} (+1h/+2h/+3h) · Always verify on-site HDB signage.
          </div>
        )}
      </div>
    </div>
  );
}
