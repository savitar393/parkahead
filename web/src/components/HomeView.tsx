import { useMemo, useState } from "react";
import { VisitPlan } from "./VisitPlan";
import { useSlidingIndicator } from "./MotionPrimitives";
import {
  Search,
  MapPin,
  Clock,
  Sparkles,
  ArrowRight,
  Bookmark,
  LocateFixed,
  Compass,
  History,
  TrendingUp,
  TrendingDown,
  CloudRain,
  Sun,
  Umbrella,
  CalendarDays,
} from "lucide-react";
import type {
  CarparkItem,
  ForecastHorizon,
  ForecastMeta,
  WeatherSnapshot,
} from "../api";
import {
  POPULAR_AREAS,
  WEIGHT_PRESETS,
  addHoursIso,
  availabilityTier,
  currentAvailabilityRate,
  expectedDeltaFromNow,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  formatSgtHour,
  formatSgtShort,
  rankCarparks,
  tierColor,
  type DestinationAnchor,
  type SavedPlace,
} from "../utils/parking";
import {
  landmarkKindLabel,
  landmarkToAnchor,
  searchLandmarks,
  type SgLandmark,
} from "../utils/landmarks";

interface Props {
  carparks: CarparkItem[];
  loading: boolean;
  forecastMeta: ForecastMeta | null;
  sourceTimeUtc: string | null;
  weather: WeatherSnapshot | null;
  savedPlaces: SavedPlace[];
  recentSearches: string[];
  mode: "now" | "forecast";
  horizon: ForecastHorizon;
  onModeChange: (mode: "now" | "forecast") => void;
  onHorizonChange: (horizon: ForecastHorizon) => void;
  onStartSearch: (
    query: string,
    anchor: DestinationAnchor | null,
    mode: "now" | "forecast",
    horizon?: ForecastHorizon,
    onlySheltered?: boolean
  ) => void;
  onOpenCarpark: (id: string) => void;
  onNavigateTab: (tab: "explore" | "forecast" | "saved") => void;
}

export function HomeView({
  carparks,
  loading,
  forecastMeta,
  sourceTimeUtc,
  weather,
  savedPlaces,
  recentSearches,
  mode,
  horizon,
  onModeChange,
  onHorizonChange,
  onStartSearch,
  onOpenCarpark,
  onNavigateTab,
}: Props) {
  const [query, setQuery] = useState("");
  const [visitPostal, setVisitPostal] = useState<string | null>(null);
  const [locError, setLocError] = useState<string | null>(null);
  const [locating, setLocating] = useState(false);

  const carparkMap = useMemo(() => {
    const m = new Map<string, CarparkItem>();
    for (const c of carparks) m.set(c.carpark_number, c);
    return m;
  }, [carparks]);

  const suggestions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length < 2) {
      return {
        landmarks: [] as SgLandmark[],
        areas: [] as DestinationAnchor[],
        carparks: [] as CarparkItem[],
      };
    }
    const landmarks = searchLandmarks(q, 5);
    const areas = POPULAR_AREAS.filter((a) => a.label.toLowerCase().includes(q)).slice(0, 3);
    const cps = carparks
      .filter(
        (c) =>
          c.carpark_number.toLowerCase().includes(q) ||
          (c.address ?? "").toLowerCase().includes(q)
      )
      .slice(0, 5);
    return { landmarks, areas, carparks: cps };
  }, [query, carparks]);

  const topSpotlight = useMemo(() => {
    const eligible = carparks.filter(
      (c) =>
        c.data_quality_flag !== "constant_full" &&
        c.forecast?.in_trained_cohort &&
        forecastAvailableLots(c, horizon) !== null
    );
    return rankCarparks(eligible, {
      anchor: null,
      mode,
      horizon,
      radiusM: 50000,
      weights: WEIGHT_PRESETS.balanced,
    }).slice(0, 4);
  }, [carparks, mode, horizon]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (/^\d{6}$/.test(trimmed)) {
      setVisitPostal(trimmed);
      return;
    }
    if (!trimmed) {
      onStartSearch("", null, mode, horizon);
      return;
    }
    const matchedLandmark = searchLandmarks(trimmed, 1)[0];
    if (matchedLandmark) {
      onStartSearch(matchedLandmark.name, landmarkToAnchor(matchedLandmark), mode, horizon);
      return;
    }
    const matchedArea = POPULAR_AREAS.find((a) =>
      a.label.toLowerCase().includes(trimmed.toLowerCase())
    );
    if (matchedArea) {
      onStartSearch(matchedArea.label, matchedArea, mode, horizon);
      return;
    }
    const exactCp = carparks.find(
      (c) => c.carpark_number.toLowerCase() === trimmed.toLowerCase()
    );
    if (exactCp && exactCp.lat !== null && exactCp.lon !== null) {
      onStartSearch(
        exactCp.carpark_number,
        { label: exactCp.address || exactCp.carpark_number, lat: exactCp.lat, lon: exactCp.lon, kind: "carpark" },
        mode,
        horizon
      );
      return;
    }
    onStartSearch(trimmed, null, mode, horizon);
  };

  const handleUseLocation = () => {
    if (!navigator.geolocation) {
      setLocError("Location services are unavailable in this browser.");
      return;
    }
    setLocating(true);
    setLocError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        onStartSearch(
          "Near me",
          {
            label: "Your location",
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            kind: "user",
          },
          mode,
          horizon
        );
      },
      () => {
        setLocating(false);
        setLocError("Could not read your location. Try selecting a Singapore area below.");
      },
      { timeout: 8000 }
    );
  };

  const supportedHorizons = (forecastMeta?.supported_horizons_hours ?? [1, 2, 3]) as ForecastHorizon[];
  const activeTimeKey = mode === "now" ? "now" : String(horizon);
  const timeSlide = useSlidingIndicator<HTMLDivElement>(activeTimeKey, supportedHorizons.join(","));
  const arrivalSlot = (h: ForecastHorizon) => addHoursIso(forecastMeta?.input_slot_sgt, h) ??
    addHoursIso(forecastMeta?.target_slot_sgt, h - 1);

  return (
    <div className="pa-page">
      <div className="pa-container">
        {/* Main Decision Hero */}
        <section className="home-hero">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
            <div>
              <span className="home-eyebrow">Singapore HDB Parking</span>
              <h1 className="home-heading" style={{ marginTop: 6 }}>
                Know before you drive.
              </h1>
              <p className="home-sub">
                Check live HDB spaces and 1–3 hour AI forecasts before you leave.
              </p>
              <a className="event-entry" href="#event"><CalendarDays size={15} /> Plan event parking</a>
            </div>
            {weather && (
              <div className={`weather-chip num ${weather.is_raining ? "raining" : ""}`}>
                {weather.is_raining ? <CloudRain size={14} /> : <Sun size={14} color="#FBBF24" />}
                <span>
                  {weather.is_raining
                    ? `SG Rain · ${weather.rainfall_island_mean_mm.toFixed(1)} mm/h`
                    : `SG Dry · ${weather.rainfall_island_mean_mm.toFixed(1)} mm/h`}
                </span>
              </div>
            )}
          </div>

          {weather?.is_raining === 1 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                flexWrap: "wrap",
                padding: "9px 12px",
                borderRadius: "var(--radius-md)",
                background: "var(--historical-dim)",
                border: "1px solid rgba(56, 189, 248, 0.35)",
                fontSize: 12.5,
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 7, color: "var(--text)" }}>
                <Umbrella size={15} color="#38BDF8" />
                Rain across SG ({weather.raining_stations ?? 0} stations) — sheltered lots recommended.
              </span>
              <button
                type="button"
                className="btn-secondary"
                style={{ padding: "5px 10px", fontSize: 12, borderColor: "rgba(56,189,248,0.45)", color: "var(--historical)" }}
                onClick={() => onStartSearch(query, null, mode, horizon, true)}
              >
                Sheltered only
              </button>
            </div>
          )}

          <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="home-search-row">
              <div className="home-input-wrap">
                <Search size={17} color="#94A3B8" />
                <input
                  id="home-search-input"
                  name="destination"
                  type="search"
                  autoComplete="off"
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setVisitPostal(null); }}
                  placeholder="Postal code, MRT, mall, area, or car park code..."
                  aria-label="Search destination or car park"
                />
              </div>
              <button
                type="button"
                className="btn-secondary"
                onClick={handleUseLocation}
                disabled={locating}
              >
                <LocateFixed size={15} /> {locating ? "Locating..." : "Near me"}
              </button>
              <button type="submit" className="btn-primary">
                Find parking <ArrowRight size={16} />
              </button>
            </div>

            {locError && (
              <div style={{ fontSize: 12, color: "var(--avail-mod)" }}>{locError}</div>
            )}

            {/* Instant suggestions dropdown inline */}
            {(suggestions.landmarks.length > 0 ||
              suggestions.areas.length > 0 ||
              suggestions.carparks.length > 0) && (
              <div
                className="pa-dropdown-enter"
                style={{
                  background: "var(--bg)",
                  border: "1px solid var(--border-strong)",
                  borderRadius: "var(--radius-md)",
                  padding: 8,
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                {suggestions.landmarks.map((lm) => (
                  <button
                    key={`${lm.kind}-${lm.name}`}
                    type="button"
                    className="btn-ghost"
                    style={{ justifyContent: "space-between", width: "100%", padding: "8px 10px" }}
                    onClick={() => onStartSearch(lm.name, landmarkToAnchor(lm), mode, horizon)}
                  >
                    <span style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text)" }}>
                      <MapPin size={14} color="#38BDF8" /> {lm.name}
                    </span>
                    <span className="pill" style={{ fontSize: 10.5, padding: "2px 7px" }}>
                      {landmarkKindLabel(lm.kind)}
                    </span>
                  </button>
                ))}
                {suggestions.areas.map((area) => (
                  <button
                    key={area.label}
                    type="button"
                    className="btn-ghost"
                    style={{ justifyContent: "space-between", width: "100%", padding: "8px 10px" }}
                    onClick={() => onStartSearch(area.label, area, mode, horizon)}
                  >
                    <span style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text)" }}>
                      <MapPin size={14} color="#BEF264" /> {area.label}
                    </span>
                    <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Area</span>
                  </button>
                ))}
                {suggestions.carparks.map((cp) => (
                  <button
                    key={cp.carpark_number}
                    type="button"
                    className="btn-ghost"
                    style={{ justifyContent: "space-between", width: "100%", padding: "8px 10px" }}
                    onClick={() => onOpenCarpark(cp.carpark_number)}
                  >
                    <span style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--text)" }}>
                      <strong className="num">{cp.carpark_number}</strong>
                      <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                        {cp.address ?? "Address unavailable"}
                      </span>
                    </span>
                    <span className="num" style={{ color: "var(--avail-high)", fontSize: 12 }}>
                      {cp.lots_available ?? "—"} free
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* When do you need parking? (Now / +1h / +2h / +3h) */}
            <div>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--text-muted)",
                  marginBottom: 8,
                }}
              >
                Arrival time
              </div>
              <div ref={timeSlide.containerRef} className="time-choice-grid pa-slide-group">
                <span
                  aria-hidden="true"
                  className={`pa-time-grid-thumb ${mode === "now" ? "tone-now" : "tone-forecast"} ${
                    timeSlide.animate ? "is-ready" : ""
                  } ${timeSlide.rect ? "is-visible" : ""}`}
                  style={
                    timeSlide.rect
                      ? {
                          width: `${timeSlide.rect.width}px`,
                          height: `${timeSlide.rect.height}px`,
                          transform: `translate3d(${timeSlide.rect.x}px, ${timeSlide.rect.y}px, 0)`,
                        }
                      : undefined
                  }
                />
                <button
                  type="button"
                  data-slide-key="now"
                  className={`time-choice-card ${mode === "now" ? "selected-now" : ""}`}
                  aria-pressed={mode === "now"}
                  onClick={() => onModeChange("now")}
                >
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13.5, color: "var(--text)" }}>
                      Now
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }} className="num">
                      {formatSgtHour(sourceTimeUtc)}
                    </div>
                  </div>
                  <Clock size={16} color={mode === "now" ? "#BEF264" : "#94A3B8"} />
                </button>

                {supportedHorizons.map((h) => {
                  const isSelected = mode === "forecast" && horizon === h;
                  const targetIso = arrivalSlot(h);
                  return (
                    <button
                      key={h}
                      type="button"
                      data-slide-key={String(h)}
                      className={`time-choice-card ${isSelected ? "selected-forecast" : ""}`}
                      aria-pressed={isSelected}
                      onClick={() => {
                        onModeChange("forecast");
                        onHorizonChange(h);
                      }}
                    >
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 13.5, color: "var(--text)" }} className="num">
                          +{h}h
                        </div>
                        <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }} className="num">
                          {targetIso ? formatSgtHour(targetIso) : `${h}h ahead`}
                        </div>
                      </div>
                      <Sparkles size={16} color={isSelected ? "#A78BFA" : "#94A3B8"} />
                    </button>
                  );
                })}
              </div>
            </div>
          </form>

          {visitPostal && (
            <VisitPlan key={visitPostal} postal={visitPostal} carparks={carparks} loading={loading}
              mode={mode} horizon={horizon} targetTime={arrivalSlot(horizon)} onUseLive={() => onModeChange("now")} />
          )}

          {/* Popular Areas */}
          <div>
            <div
              style={{
                fontSize: 12,
                fontWeight: 600,
                color: "var(--text-muted)",
                marginBottom: 8,
              }}
            >
              Popular Singapore areas
            </div>
            <div className="area-chips">
              {POPULAR_AREAS.slice(0, 8).map((area) => (
                <button
                  key={area.label}
                  type="button"
                  className="area-chip"
                  onClick={() => onStartSearch(area.label, area, mode, horizon)}
                >
                  {area.label}
                </button>
              ))}
              <button
                type="button"
                className="area-chip"
                style={{ borderColor: "rgba(190, 242, 100, 0.35)", color: "var(--accent)" }}
                onClick={() => onNavigateTab("explore")}
              >
                <Compass size={12} style={{ verticalAlign: "-1px", marginRight: 5 }} />
                Explore full map
              </button>
            </div>
          </div>

          {/* Trust Footer */}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 8,
              paddingTop: 12,
              borderTop: "1px solid var(--border)",
              fontSize: 12,
              color: "var(--text-muted)",
            }}
          >
            <span>
              HDB &amp; NEA live · Updated <strong className="num">{formatSgtShort(sourceTimeUtc)}</strong>
            </span>
            <span className="pill pill-forecast">
              <Sparkles size={11} /> AI Forecast · +1h to +3h
            </span>
          </div>
        </section>

        {/* Quick Access Grid */}
        <div className="home-grid">
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Bookmark size={16} color="#BEF264" /> Quick Access
              </span>
              {savedPlaces.length > 0 && (
                <button type="button" className="btn-ghost" onClick={() => onNavigateTab("saved")}>
                  Manage saved
                </button>
              )}
            </div>

            {savedPlaces.length > 0 ? (
              <div className="pa-stagger" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {savedPlaces.slice(0, 4).map((sp) => {
                  const cp = carparkMap.get(sp.carpark_number);
                  const curLots = cp?.lots_available ?? null;
                  const predLots = cp ? forecastAvailableLots(cp, horizon) : null;
                  return (
                    <button
                      key={sp.carpark_number}
                      type="button"
                      className="park-card"
                      style={{ textAlign: "left" }}
                      onClick={() => onOpenCarpark(sp.carpark_number)}
                    >
                      <div className="park-card-top">
                        <div>
                          <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                            <strong className="num">{sp.carpark_number}</strong>
                            <span className="pill pill-lime">{sp.tag}</span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
                            {cp?.address ?? "HDB Car Park"}
                          </div>
                        </div>
                        <div style={{ textAlign: "right" }} className="num">
                          <div style={{ fontWeight: 700, fontSize: 15, color: "var(--avail-high)" }}>
                            {curLots ?? "—"} <span style={{ fontSize: 11, fontWeight: 400 }}>now</span>
                          </div>
                          <div style={{ fontSize: 12, color: "var(--forecast)" }}>
                            {predLots !== null ? `${predLots} in ${horizon}h` : "No forecast"}
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div
                style={{
                  background: "var(--bg)",
                  border: "1px dashed var(--border-strong)",
                  borderRadius: "var(--radius-md)",
                  padding: 16,
                  color: "var(--text-muted)",
                  fontSize: 13,
                }}
              >
                Bookmark frequent stops like <strong>Home</strong> or <strong>Work</strong> to track live and predicted spaces here.
              </div>
            )}

            {recentSearches.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <div
                  style={{
                    fontSize: 11.5,
                    color: "var(--text-muted)",
                    marginBottom: 8,
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                  }}
                >
                  <History size={13} /> Recent searches
                </div>
                <div className="area-chips">
                  {recentSearches.map((rs) => (
                    <button
                      key={rs}
                      type="button"
                      className="area-chip"
                      onClick={() => {
                        const area = POPULAR_AREAS.find((a) => a.label === rs) ?? null;
                        onStartSearch(rs, area, mode, horizon);
                      }}
                    >
                      {rs}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Predictive Highlights */}
          <section className="pa-card">
            <div className="pa-card-title">
              <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Sparkles size={16} color="#A78BFA" /> Top Predicted Availability (+{horizon}h)
              </span>
              <button type="button" className="btn-ghost" onClick={() => onNavigateTab("forecast")}>
                View all forecasts
              </button>
            </div>

            <div className="pa-stagger" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {topSpotlight.map(({ carpark: cp }) => {
                const curRate = currentAvailabilityRate(cp);
                const predRate = forecastAvailabilityRate(cp, horizon);
                const predLots = forecastAvailableLots(cp, horizon);
                const band = forecastConfidenceBand(cp, horizon);
                const tier = availabilityTier(predRate ?? curRate);
                const delta = expectedDeltaFromNow(cp, horizon) ?? 0;
                return (
                  <button
                    key={cp.carpark_number}
                    type="button"
                    className="park-card"
                    style={{ textAlign: "left" }}
                    onClick={() => onOpenCarpark(cp.carpark_number)}
                  >
                    <div className="park-card-top">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                          <strong className="num">{cp.carpark_number}</strong>
                          <span className="pill pill-forecast">+{horizon}h</span>
                        </div>
                        <div
                          style={{
                            fontSize: 12,
                            color: "var(--text-muted)",
                            marginTop: 2,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            maxWidth: 260,
                          }}
                        >
                          {cp.address ?? "—"}
                        </div>
                      </div>
                      <div style={{ textAlign: "right", flexShrink: 0 }} className="num">
                        <div style={{ fontWeight: 700, fontSize: 15, color: tierColor(tier) }}>
                          {predLots ?? cp.lots_available ?? "—"} lots
                        </div>
                        <div
                          style={{
                            fontSize: 11,
                            color: delta >= 0 ? "var(--avail-high)" : "var(--avail-low)",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 3,
                          }}
                        >
                          {delta >= 0 ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                          {delta >= 0 ? `+${delta}` : delta}
                          {band ? ` · (${band.available_lots_low}–${band.available_lots_high})` : ""}
                        </div>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
