import { useMemo, useState } from "react";
import {
  SlidersHorizontal,
  Bookmark,
  Scale,
  Sparkles,
  TrendingUp,
  TrendingDown,
  MapPin,
  AlertTriangle,
  Umbrella,
  Coins,
  Car,
  Bike,
  Truck,
  PanelRightClose,
  PanelRightOpen,
} from "lucide-react";
import type {
  CarparkItem,
  ForecastHorizon,
  ForecastMeta,
  VehicleLotType,
  WeatherSnapshot,
} from "../api";
import { CarparkMap } from "./CarparkMap";
import { CarparkDetail } from "./CarparkDetail";
import {
  POPULAR_AREAS,
  WEIGHT_PRESETS,
  availabilityTier,
  currentAvailabilityRate,
  expectedDeltaFromNow,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  formatDistance,
  isShelteredCarpark,
  parkingConfidenceVerdict,
  rankCarparks,
  tierColor,
  vehicleLotView,
  type DestinationAnchor,
  type RecommendationWeights,
  type SavedPlace,
  type WeightPreset,
} from "../utils/parking";
import { estimateHdbFee } from "../utils/fees";
import { landmarkToAnchor, searchLandmarks, walkingMinutes } from "../utils/landmarks";

interface Props {
  carparks: CarparkItem[];
  forecastMeta: ForecastMeta | null;
  sourceTimeUtc: string | null;
  weather: WeatherSnapshot | null;
  mode: "now" | "forecast";
  horizon: ForecastHorizon;
  shelteredOnly: boolean;
  onShelteredOnlyChange: (val: boolean) => void;
  onModeChange: (mode: "now" | "forecast") => void;
  onHorizonChange: (horizon: ForecastHorizon) => void;
  anchor: DestinationAnchor | null;
  onAnchorChange: (anchor: DestinationAnchor | null) => void;
  searchText: string;
  onSearchTextChange: (text: string) => void;
  selectedId: string | null;
  onSelectId: (id: string | null) => void;
  savedPlaces: SavedPlace[];
  onToggleSave: (id: string, tag?: string) => void;
  compareIds: string[];
  onToggleCompare: (id: string) => void;
}

export function ExploreView({
  carparks,
  forecastMeta,
  sourceTimeUtc,
  weather,
  mode,
  horizon,
  shelteredOnly,
  onShelteredOnlyChange,
  onModeChange,
  onHorizonChange,
  anchor,
  onAnchorChange,
  searchText,
  onSearchTextChange,
  selectedId,
  onSelectId,
  savedPlaces,
  onToggleSave,
  compareIds,
  onToggleCompare,
}: Props) {
  const [preset, setPreset] = useState<WeightPreset>("balanced");
  const [weights, setWeights] = useState<RecommendationWeights>(WEIGHT_PRESETS.balanced);
  const [vehicle, setVehicle] = useState<VehicleLotType>("C");
  const [showFilters, setShowFilters] = useState(false);
  const [listCollapsed, setListCollapsed] = useState(false);

  const [radiusM, setRadiusM] = useState(1500);
  const [carparkType, setCarparkType] = useState("");
  const [minLots, setMinLots] = useState(0);
  const [minGantryM, setMinGantryM] = useState(0);
  const [nightOnly, setNightOnly] = useState(false);
  const [freeOnly, setFreeOnly] = useState(false);
  const [cohortOnly, setCohortOnly] = useState(false);
  const [hideConstantFull, setHideConstantFull] = useState(true);

  const savedSet = useMemo(() => new Set(savedPlaces.map((s) => s.carpark_number)), [savedPlaces]);
  const compareSet = useMemo(() => new Set(compareIds), [compareIds]);
  const constantFullCount = useMemo(
    () => carparks.filter((c) => c.data_quality_flag === "constant_full").length,
    [carparks]
  );
  const vehicleCounts = useMemo(
    () => ({
      C: carparks.length,
      Y: carparks.filter((c) => Boolean(c.lots_by_type?.Y)).length,
      H: carparks.filter((c) => Boolean(c.lots_by_type?.H)).length,
    }),
    [carparks]
  );

  const activeFilterCount =
    (carparkType ? 1 : 0) +
    (minLots > 0 ? 1 : 0) +
    (minGantryM > 0 ? 1 : 0) +
    (shelteredOnly ? 1 : 0) +
    (nightOnly ? 1 : 0) +
    (freeOnly ? 1 : 0) +
    (cohortOnly ? 1 : 0);

  const handlePreset = (next: WeightPreset) => {
    setPreset(next);
    setWeights(WEIGHT_PRESETS[next]);
  };

  const handleMapSearchSubmit = () => {
    const q = searchText.trim().toLowerCase();
    if (!q) {
      onAnchorChange(null);
      return;
    }
    const matchedLandmark = searchLandmarks(q, 1)[0];
    if (matchedLandmark) {
      onSearchTextChange(matchedLandmark.name);
      onAnchorChange(landmarkToAnchor(matchedLandmark));
      return;
    }
    const matchedArea = POPULAR_AREAS.find((a) => a.label.toLowerCase().includes(q));
    if (matchedArea) {
      onAnchorChange(matchedArea);
      return;
    }
    const exactCp = carparks.find((c) => c.carpark_number.toLowerCase() === q);
    if (exactCp && exactCp.lat !== null && exactCp.lon !== null) {
      onAnchorChange({
        label: exactCp.address || exactCp.carpark_number,
        lat: exactCp.lat,
        lon: exactCp.lon,
        kind: "carpark",
      });
      onSelectId(exactCp.carpark_number);
    }
  };

  const filtered = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    return carparks.filter((cp) => {
      const vView = vehicleLotView(cp, vehicle);
      if (!vView) return false;
      if (vehicle === "C" && hideConstantFull && cp.data_quality_flag === "constant_full") return false;
      if (vehicle === "C" && cohortOnly && !cp.forecast?.in_trained_cohort) return false;
      if (carparkType && (cp.car_park_type ?? "").toUpperCase() !== carparkType) return false;
      if (shelteredOnly && !isShelteredCarpark(cp)) return false;
      if (nightOnly && (cp.night_parking ?? "").toUpperCase() !== "YES") return false;
      if (freeOnly && ((cp.free_parking ?? "NO").toUpperCase() === "NO" || !cp.free_parking)) {
        return false;
      }
      if (minGantryM > 0) {
        const gh = cp.gantry_height;
        if (gh === null || gh === undefined) return false;
        // HDB gantry_height == 0 means open-air surface lots without overhead clearance limit
        if (gh > 0 && gh < minGantryM) return false;
      }
      const predLots = vehicle === "C" ? forecastAvailableLots(cp, horizon) : null;
      const effLots =
        vehicle === "C" && mode === "forecast" && predLots !== null
          ? predLots
          : (vView.lots_available ?? 0);
      if (effLots < minLots) return false;

      if (q && !anchor) {
        const inCode = cp.carpark_number.toLowerCase().includes(q);
        const inAddr = (cp.address ?? "").toLowerCase().includes(q);
        if (!inCode && !inAddr) return false;
      }
      return true;
    });
  }, [
    carparks,
    vehicle,
    hideConstantFull,
    cohortOnly,
    carparkType,
    shelteredOnly,
    nightOnly,
    freeOnly,
    minGantryM,
    minLots,
    mode,
    horizon,
    searchText,
    anchor,
  ]);

  const evalArrivalMs = useMemo(
    () => Date.now() + (mode === "forecast" ? horizon * 3600_000 : 0),
    [mode, horizon, sourceTimeUtc]
  );

  const ranked = useMemo(
    () =>
      rankCarparks(filtered, {
        anchor,
        mode,
        horizon,
        radiusM,
        weights,
        prioritizeCheapest: preset === "cheapest",
        arrivalMs: evalArrivalMs,
        vehicle,
      }),
    [filtered, anchor, mode, horizon, radiusM, weights, preset, evalArrivalMs, vehicle]
  );

  const mapItems = useMemo(() => ranked.map((r) => r.carpark), [ranked]);
  const selectedCarpark = useMemo(
    () => (selectedId ? carparks.find((c) => c.carpark_number === selectedId) ?? null : null),
    [carparks, selectedId]
  );
  const supportedHorizons = (forecastMeta?.supported_horizons_hours ?? [1, 2, 3]) as ForecastHorizon[];

  return (
    <div
      className={`explore-shell ${selectedCarpark ? "has-detail" : ""} ${
        listCollapsed ? "list-collapsed" : ""
      }`}
    >
      <div className="explore-map-wrap">
        <CarparkMap
          items={mapItems}
          selectedId={selectedId}
          anchor={anchor}
          radiusM={radiusM}
          mode={mode}
          horizon={horizon}
          supportedHorizons={supportedHorizons}
          vehicle={vehicle}
          searchText={searchText}
          onSearchTextChange={onSearchTextChange}
          onSearchSubmit={handleMapSearchSubmit}
          onSelectAnchor={(nextAnchor, label) => {
            onSearchTextChange(label);
            onAnchorChange(nextAnchor);
          }}
          onClearAnchor={() => {
            onSearchTextChange("");
            onAnchorChange(null);
          }}
          onModeChange={onModeChange}
          onHorizonChange={onHorizonChange}
          onSelect={onSelectId}
        />
        {listCollapsed && (
          <button
            type="button"
            className="map-expand-list-btn num"
            onClick={() => setListCollapsed(false)}
            aria-label="Expand recommended parking list"
            title="Show parking list"
          >
            <PanelRightOpen size={14} /> Show list ({ranked.length.toLocaleString()})
          </button>
        )}
      </div>

      {/* Smart Recommendations & Results Panel (Shrinkable) */}
      <aside
        className={`results-panel ${listCollapsed ? "collapsed" : ""}`}
        aria-label="Recommended parking list"
        aria-hidden={listCollapsed}
      >
        <div className="results-header">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <h2 style={{ fontSize: 15, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {anchor ? `Near ${anchor.label}` : "Recommended Parking"}
              </h2>
              <div style={{ fontSize: 12, color: "var(--text-muted)" }} className="num">
                {ranked.length.toLocaleString()} carparks ·{" "}
                {vehicle === "Y"
                  ? "Motorcycle (Y) live telemetry"
                  : vehicle === "H"
                  ? "Heavy vehicle (H) live telemetry"
                  : mode === "forecast"
                  ? `Ranked by +${horizon}h forecast`
                  : "Ranked by latest observation"}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                className={`btn-secondary ${showFilters || activeFilterCount > 0 ? "active-lime" : ""}`}
                style={{ padding: "6px 10px", fontSize: 12 }}
                onClick={() => setShowFilters((v) => !v)}
              >
                <SlidersHorizontal size={13} /> Filters
                {activeFilterCount > 0 ? ` (${activeFilterCount})` : ""}
              </button>
              <button
                type="button"
                className="pa-collapse-btn results-collapse-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  setListCollapsed(true);
                }}
                aria-label="Collapse recommended parking list"
                title="Collapse parking list"
              >
                <PanelRightClose size={15} />
              </button>
            </div>
          </div>

          <div className="vehicle-row" role="group" aria-label="Vehicle lot type">
            <button
              type="button"
              className={`vehicle-pill ${vehicle === "C" ? "active" : ""}`}
              onClick={() => setVehicle("C")}
            >
              <Car size={12} /> Car (C)
            </button>
            <button
              type="button"
              className={`vehicle-pill ${vehicle === "Y" ? "active" : ""}`}
              onClick={() => setVehicle("Y")}
              title="HDB motorcycle lots (live availability)"
            >
              <Bike size={12} /> Bike (Y)
              {vehicleCounts.Y > 0 && <span className="num">· {vehicleCounts.Y}</span>}
            </button>
            <button
              type="button"
              className={`vehicle-pill ${vehicle === "H" ? "active" : ""}`}
              onClick={() => setVehicle("H")}
              title="HDB heavy vehicle lots (live availability)"
            >
              <Truck size={12} /> Heavy (H)
              {vehicleCounts.H > 0 && <span className="num">· {vehicleCounts.H}</span>}
            </button>
          </div>

          <div className="preset-row" role="group" aria-label="Ranking preference">
            <button
              type="button"
              className={`btn-secondary ${preset === "balanced" ? "active-lime" : ""}`}
              style={{ padding: "5px 10px", fontSize: 12 }}
              onClick={() => handlePreset("balanced")}
            >
              Balanced
            </button>
            <button
              type="button"
              className={`btn-secondary ${preset === "nearest" ? "active-lime" : ""}`}
              style={{ padding: "5px 10px", fontSize: 12 }}
              onClick={() => handlePreset("nearest")}
            >
              Nearest
            </button>
            <button
              type="button"
              className={`btn-secondary ${preset === "most_available" ? "active-lime" : ""}`}
              style={{ padding: "5px 10px", fontSize: 12 }}
              onClick={() => handlePreset("most_available")}
            >
              Most Available
            </button>
            <button
              type="button"
              className={`btn-secondary ${preset === "cheapest" ? "active-lime" : ""}`}
              style={{ padding: "5px 9px", fontSize: 12 }}
              onClick={() => handlePreset("cheapest")}
              title="Prioritize FREE Sun/PH windows and standard S$0.60/30m carparks"
            >
              <Coins size={12} /> Cheapest
            </button>
            <button
              type="button"
              className={`btn-secondary ${shelteredOnly ? "active-lime" : ""}`}
              style={{ padding: "5px 9px", fontSize: 12 }}
              onClick={() => onShelteredOnlyChange(!shelteredOnly)}
              title="Multi-storey, basement, or covered car parks"
            >
              <Umbrella size={12} /> Sheltered
            </button>
          </div>

          {showFilters && (
            <div className="filter-drawer">
              <div className="filter-grid">
                <div>
                  <label style={{ display: "block", color: "var(--text-muted)", marginBottom: 4 }}>
                    Car park type
                  </label>
                  <select
                    className="select-field"
                    value={carparkType}
                    onChange={(e) => setCarparkType(e.target.value)}
                  >
                    <option value="">All types</option>
                    <option value="MULTI-STOREY CAR PARK">Multi-storey</option>
                    <option value="SURFACE CAR PARK">Surface</option>
                    <option value="BASEMENT CAR PARK">Basement</option>
                    <option value="COVERED CAR PARK">Covered</option>
                  </select>
                </div>
                <div>
                  <label style={{ display: "block", color: "var(--text-muted)", marginBottom: 4 }}>
                    Min gantry height
                  </label>
                  <select
                    className="select-field"
                    value={minGantryM}
                    onChange={(e) => setMinGantryM(Number(e.target.value))}
                  >
                    <option value={0}>Any clearance</option>
                    <option value={1.9}>&ge; 1.90 m (SUV / MPV)</option>
                    <option value={2.15}>&ge; 2.15 m (High roof / Van)</option>
                  </select>
                </div>
              </div>

              <div className="filter-grid">
                <div>
                  <label style={{ display: "block", color: "var(--text-muted)", marginBottom: 4 }}>
                    Min free lots
                  </label>
                  <select
                    className="select-field"
                    value={minLots}
                    onChange={(e) => setMinLots(Number(e.target.value))}
                  >
                    <option value={0}>Any</option>
                    <option value={10}>&ge; 10 lots</option>
                    <option value={30}>&ge; 30 lots</option>
                    <option value={80}>&ge; 80 lots</option>
                  </select>
                </div>
                <div style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className={`btn-secondary ${hideConstantFull ? "active-lime" : ""}`}
                    style={{ padding: "6px 8px", fontSize: 11.5, width: "100%" }}
                    onClick={() => setHideConstantFull((v) => !v)}
                    title="Exclude HDB sensors stuck at 0 available lots for >=48h"
                  >
                    {hideConstantFull
                      ? `Stuck sensors hidden (${constantFullCount})`
                      : `Show stuck sensors (${constantFullCount})`}
                  </button>
                </div>
              </div>

              {anchor && (
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                    <span style={{ color: "var(--text-muted)" }}>Search radius</span>
                    <span className="num">{(radiusM / 1000).toFixed(1)} km</span>
                  </div>
                  <input
                    type="range"
                    min={500}
                    max={3000}
                    step={250}
                    value={radiusM}
                    onChange={(e) => setRadiusM(Number(e.target.value))}
                    style={{ width: "100%", accentColor: "#BEF264" }}
                  />
                </div>
              )}

              <div className="preset-row">
                <button
                  type="button"
                  className={`btn-secondary ${freeOnly ? "active-lime" : ""}`}
                  style={{ padding: "4px 8px", fontSize: 11.5 }}
                  onClick={() => setFreeOnly((v) => !v)}
                >
                  Free Sun/PH
                </button>
                <button
                  type="button"
                  className={`btn-secondary ${nightOnly ? "active-lime" : ""}`}
                  style={{ padding: "4px 8px", fontSize: 11.5 }}
                  onClick={() => setNightOnly((v) => !v)}
                >
                  Night parking
                </button>
                <button
                  type="button"
                  className={`btn-secondary ${cohortOnly ? "active-violet" : ""}`}
                  style={{ padding: "4px 8px", fontSize: 11.5 }}
                  onClick={() => setCohortOnly((v) => !v)}
                >
                  Trained cohort
                </button>
              </div>

              <div style={{ borderTop: "1px solid var(--border)", paddingTop: 8, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ color: "var(--text-muted)", fontSize: 11 }}>
                  Weights: Rate {weights.availabilityRate}% · Dist {weights.distance}% · Lots {weights.availableLots}%
                </span>
                {activeFilterCount > 0 && (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ padding: "2px 6px", fontSize: 11, color: "var(--accent)" }}
                    onClick={() => {
                      setCarparkType("");
                      setMinLots(0);
                      setMinGantryM(0);
                      onShelteredOnlyChange(false);
                      setNightOnly(false);
                      setFreeOnly(false);
                      setCohortOnly(false);
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="results-list" role="listbox" aria-label="Carpark recommendations">
          {ranked.length === 0 ? (
            <div style={{ padding: 20, textAlign: "center", color: "var(--text-muted)" }}>
              <div style={{ fontWeight: 600, color: "var(--text)", marginBottom: 4 }}>
                No results found
              </div>
              <div style={{ fontSize: 12.5 }}>
                Try expanding your search radius or clearing one of your active filters.
              </div>
            </div>
          ) : (
            ranked.slice(0, 120).map((entry, idx) => {
              const cp = entry.carpark;
              const vView = vehicleLotView(cp, vehicle);
              const curRate = vView?.availability_rate ?? currentAvailabilityRate(cp);
              const predRate = vehicle === "C" ? forecastAvailabilityRate(cp, horizon) : null;
              const predLots = vehicle === "C" ? forecastAvailableLots(cp, horizon) : null;
              const band = vehicle === "C" ? forecastConfidenceBand(cp, horizon) : null;
              const curTier = availabilityTier(curRate);
              const predTier = availabilityTier(predRate);
              const delta = vehicle === "C" ? expectedDeltaFromNow(cp, horizon) : null;
              const isSaved = savedSet.has(cp.carpark_number);
              const isCompared = compareSet.has(cp.carpark_number);
              const isStuck = vehicle === "C" && cp.data_quality_flag === "constant_full";
              const verdict = vehicle === "C" ? parkingConfidenceVerdict(cp, horizon, mode) : null;
              const fee2h = vehicle === "C" ? estimateHdbFee(cp, evalArrivalMs, 120) : null;

              return (
                <div
                  key={cp.carpark_number}
                  role="option"
                  aria-selected={selectedId === cp.carpark_number}
                  tabIndex={0}
                  className={`park-card ${selectedId === cp.carpark_number ? "selected" : ""}`}
                  onClick={() => onSelectId(cp.carpark_number)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectId(cp.carpark_number);
                    }
                  }}
                >
                  <div className="park-card-top">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong className="num" style={{ fontSize: 14 }}>
                          {cp.carpark_number}
                        </strong>
                        {idx === 0 && !isStuck && <span className="pill pill-lime">Recommended</span>}
                        {isStuck && (
                          <span className="pill pill-mod">
                            <AlertTriangle size={10} /> Stuck sensor
                          </span>
                        )}
                        {!isStuck && verdict?.level === "safe" && (
                          <span className="pill pill-high" title={verdict.detail}>
                            {verdict.label}
                          </span>
                        )}
                        {!isStuck && verdict?.level === "risk" && (
                          <span className="pill pill-mod" title={verdict.detail}>
                            {verdict.label}
                          </span>
                        )}
                        {!isStuck && verdict?.level === "full" && (
                          <span className="pill pill-low" title={verdict.detail}>
                            {verdict.label}
                          </span>
                        )}
                        {fee2h && (
                          <span
                            className={`pill num ${fee2h.isFreeEntireStay ? "pill-high" : ""}`}
                            title={fee2h.rateHint}
                          >
                            {fee2h.isFreeEntireStay ? "FREE" : `~${fee2h.formatted}/2h`}
                          </span>
                        )}
                        {vehicle !== "C" && (
                          <span className="pill pill-lime">
                            {vehicle === "Y" ? "Motorcycle (Y)" : "Heavy (H)"}
                          </span>
                        )}
                        {!isStuck && vehicle === "C" && cp.forecast?.in_trained_cohort && (
                          <span className="pill pill-forecast">
                            <Sparkles size={10} /> Cohort
                          </span>
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: 12,
                          color: "var(--text-muted)",
                          marginTop: 2,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {cp.address ?? "Address unavailable"}
                      </div>
                    </div>

                    {entry.distanceM !== null && (
                      <span
                        className="num"
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 3,
                          flexShrink: 0,
                        }}
                        title={`Straight-line distance (~${walkingMinutes(entry.distanceM)} min walk)`}
                      >
                        <MapPin size={11} /> {formatDistance(entry.distanceM)}
                        {entry.distanceM <= 2500 ? ` · ${walkingMinutes(entry.distanceM)}m walk` : ""}
                      </span>
                    )}
                  </div>

                  {/* Now vs In Nh pair */}
                  <div className="park-card-metrics num">
                    <div className="mini-metric">
                      <div className="mini-metric-label">
                        {vehicle === "Y"
                          ? "Bike lots now"
                          : vehicle === "H"
                          ? "Heavy lots now"
                          : "Available now"}
                      </div>
                      <div className="mini-metric-val" style={{ color: tierColor(curTier) }}>
                        {vView?.lots_available ?? "—"}
                        <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-muted)" }}>
                          {" "}
                          / {vView?.total_lots ?? "—"}
                        </span>
                      </div>
                    </div>

                    <div
                      className="mini-metric"
                      style={{
                        borderColor:
                          predRate !== null ? "rgba(167, 139, 250, 0.35)" : "var(--border)",
                      }}
                    >
                      <div className="mini-metric-label" style={{ color: "var(--forecast)" }}>
                        {vehicle === "C" ? `In ${horizon}h (est.)` : "ML Forecast"}
                      </div>
                      {vehicle !== "C" ? (
                        <div style={{ fontSize: 11.5, color: "var(--text-subtle)", marginTop: 4 }}>
                          Car (C) lots only
                        </div>
                      ) : predLots !== null ? (
                        <>
                          <div
                            className="mini-metric-val"
                            style={{
                              color: tierColor(predTier),
                              display: "flex",
                              alignItems: "baseline",
                              gap: 5,
                            }}
                          >
                            <span>{predLots}</span>
                            {delta !== null && (
                              <span
                                style={{
                                  fontSize: 11,
                                  fontWeight: 600,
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
                          {band && (
                            <div style={{ fontSize: 10, color: "var(--text-muted)" }}>
                              80% range: {band.available_lots_low}–{band.available_lots_high}
                            </div>
                          )}
                        </>
                      ) : (
                        <div style={{ fontSize: 12, color: "var(--text-subtle)", marginTop: 3 }}>
                          Unavailable
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="park-card-footer">
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {entry.reason}
                    </span>
                    <div
                      style={{ display: "flex", gap: 4, flexShrink: 0 }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{
                          padding: "4px 6px",
                          color: isSaved ? "var(--accent)" : "var(--text-muted)",
                        }}
                        title={isSaved ? "Saved" : "Save car park"}
                        aria-label={isSaved ? "Remove from saved" : "Save car park"}
                        onClick={() => onToggleSave(cp.carpark_number)}
                      >
                        <Bookmark size={13} fill={isSaved ? "#BEF264" : "none"} />
                      </button>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{
                          padding: "4px 6px",
                          color: isCompared ? "var(--forecast)" : "var(--text-muted)",
                        }}
                        title={isCompared ? "In comparison" : "Add to compare"}
                        aria-label={isCompared ? "Remove from compare" : "Add to compare"}
                        onClick={() => onToggleCompare(cp.carpark_number)}
                      >
                        <Scale size={13} />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {selectedCarpark && (
        <CarparkDetail
          carpark={selectedCarpark}
          forecastMeta={forecastMeta}
          sourceTimeUtc={sourceTimeUtc}
          weather={weather}
          anchor={anchor}
          horizon={horizon}
          onHorizonChange={onHorizonChange}
          isSaved={savedSet.has(selectedCarpark.carpark_number)}
          savedTag={
            savedPlaces.find((s) => s.carpark_number === selectedCarpark.carpark_number)?.tag ??
            null
          }
          isCompared={compareSet.has(selectedCarpark.carpark_number)}
          onClose={() => onSelectId(null)}
          onSelectCarpark={(id) => onSelectId(id)}
          onSaveWithTag={(tag) => onToggleSave(selectedCarpark.carpark_number, tag)}
          onToggleCompare={() => onToggleCompare(selectedCarpark.carpark_number)}
        />
      )}
    </div>
  );
}
