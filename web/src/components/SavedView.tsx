import { useMemo } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { SPRING_PANEL } from "./MotionPrimitives";
import {
  Bookmark,
  Navigation,
  ExternalLink,
  Scale,
  Trash2,
  Compass,
  TrendingUp,
  TrendingDown,
} from "lucide-react";
import type { CarparkItem } from "../api";
import {
  SAVED_TAGS,
  availabilityTier,
  currentAvailabilityRate,
  expectedDeltaFromNow,
  forecastAvailabilityRate,
  googleMapsDirectionsUrl,
  tierColor,
  type SavedPlace,
} from "../utils/parking";

interface Props {
  carparks: CarparkItem[];
  savedPlaces: SavedPlace[];
  compareIds: string[];
  onUpdateTag: (id: string, tag: string) => void;
  onRemoveSaved: (id: string) => void;
  onToggleCompare: (id: string) => void;
  onOpenCarpark: (id: string) => void;
  onGoExplore: () => void;
}

export function SavedView({
  carparks,
  savedPlaces,
  compareIds,
  onUpdateTag,
  onRemoveSaved,
  onToggleCompare,
  onOpenCarpark,
  onGoExplore,
}: Props) {
  const carparkMap = useMemo(() => new Map(carparks.map((c) => [c.carpark_number, c])), [carparks]);
  const compareSet = useMemo(() => new Set(compareIds), [compareIds]);

  return (
    <div className="pa-page">
      <div className="pa-container">
        <section className="pa-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Bookmark size={18} color="#BEF264" />
                <h1 style={{ fontSize: 22, fontWeight: 800 }}>Saved Places</h1>
              </div>
              <p style={{ color: "var(--text-muted)", fontSize: 13.5, margin: "6px 0 0" }}>
                Pin frequent destinations to check live spaces and 1-hour forecasts in one glance.
              </p>
            </div>
            <button type="button" className="btn-secondary" onClick={onGoExplore}>
              <Compass size={14} /> Explore map
            </button>
          </div>
        </section>

        {savedPlaces.length === 0 ? (
          <div className="pa-card" style={{ textAlign: "center", padding: "44px 20px" }}>
            <Bookmark size={28} color="#94A3B8" style={{ marginBottom: 10 }} />
            <h2 style={{ fontSize: 16 }}>No saved places yet</h2>
            <p style={{ color: "var(--text-muted)", fontSize: 13, maxWidth: 380, margin: "6px auto 16px" }}>
              Bookmark any car park in Explore to pin stops like <strong>Near home</strong> or <strong>Work</strong>.
            </p>
            <button type="button" className="btn-primary" onClick={onGoExplore}>
              <Compass size={15} /> Explore map
            </button>
          </div>
        ) : (
          <div className="two-col">
            <AnimatePresence mode="popLayout">
            {savedPlaces.map((sp) => {
              const cp = carparkMap.get(sp.carpark_number);
              const curRate = cp ? currentAvailabilityRate(cp) : null;
              const predRate = cp ? forecastAvailabilityRate(cp) : null;
              const delta = cp ? expectedDeltaFromNow(cp) : null;
              const isCompared = compareSet.has(sp.carpark_number);

              return (
                <motion.div
                  key={sp.carpark_number}
                  layout
                  initial={{ opacity: 0, y: 12, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.94 }}
                  transition={SPRING_PANEL}
                  className="pa-card"
                  style={{ display: "flex", flexDirection: "column", gap: 12 }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                    <div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <button
                          type="button"
                          onClick={() => onOpenCarpark(sp.carpark_number)}
                          style={{
                            border: "none",
                            background: "transparent",
                            padding: 0,
                            fontFamily: "var(--font-heading)",
                            fontSize: 17,
                            fontWeight: 800,
                            color: "var(--text)",
                          }}
                          className="num"
                        >
                          {sp.carpark_number}
                        </button>
                        <select
                          className="select-field"
                          value={sp.tag}
                          onChange={(e) => onUpdateTag(sp.carpark_number, e.target.value)}
                          aria-label={`Label for ${sp.carpark_number}`}
                          style={{ width: "auto", padding: "3px 8px", borderColor: "rgba(190,242,100,0.35)", color: "var(--accent)" }}
                        >
                          {SAVED_TAGS.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 3 }}>
                        {cp?.address ?? "Address unavailable"}
                      </div>
                    </div>

                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => onRemoveSaved(sp.carpark_number)}
                      aria-label={`Remove ${sp.carpark_number} from saved`}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <div className="park-card-metrics num">
                    <div className="mini-metric">
                      <div className="mini-metric-label">Available now</div>
                      <div
                        className="mini-metric-val"
                        style={{ color: tierColor(availabilityTier(curRate)) }}
                      >
                        {cp?.lots_available ?? "—"}
                        <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
                          {" "}
                          / {cp?.total_lots ?? "—"}
                        </span>
                      </div>
                    </div>
                    <div
                      className="mini-metric"
                      style={{ borderColor: predRate !== null ? "rgba(167,139,250,0.4)" : "var(--border)" }}
                    >
                      <div className="mini-metric-label" style={{ color: "var(--forecast)" }}>
                        In 1 hour (est.)
                      </div>
                      {cp?.forecast?.estimated_available_lots !== null &&
                      cp?.forecast?.estimated_available_lots !== undefined ? (
                        <div
                          className="mini-metric-val"
                          style={{
                            color: tierColor(availabilityTier(predRate)),
                            display: "flex",
                            alignItems: "baseline",
                            gap: 6,
                          }}
                        >
                          <span>{cp.forecast.estimated_available_lots}</span>
                          {delta !== null && (
                            <span
                              style={{
                                fontSize: 11,
                                color: delta >= 0 ? "var(--avail-high)" : "var(--avail-low)",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 2,
                              }}
                            >
                              {delta >= 0 ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                              {delta >= 0 ? `+${delta}` : delta}
                            </span>
                          )}
                        </div>
                      ) : (
                        <div style={{ fontSize: 12, color: "var(--text-subtle)", marginTop: 3 }}>
                          Unavailable
                        </div>
                      )}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 8 }}>
                    {cp && cp.lat !== null && cp.lon !== null && (
                      <a
                        href={googleMapsDirectionsUrl(cp.lat, cp.lon)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn-primary"
                        style={{ flex: 1, padding: "8px 12px", fontSize: 12.5, textDecoration: "none" }}
                      >
                        <Navigation size={13} /> Directions <ExternalLink size={11} />
                      </a>
                    )}
                    <button
                      type="button"
                      className={`btn-secondary ${isCompared ? "active-violet" : ""}`}
                      onClick={() => onToggleCompare(sp.carpark_number)}
                    >
                      <Scale size={13} /> {isCompared ? "Comparing" : "Compare"}
                    </button>
                  </div>
                </motion.div>
              );
            })}
            </AnimatePresence>
          </div>
        )}
      </div>
    </div>
  );
}
