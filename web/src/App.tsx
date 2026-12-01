import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Home,
  Compass,
  Sparkles,
  Scale,
  BarChart3,
  Bookmark,
  RefreshCw,
  AlertTriangle,
  CloudRain,
  Sun,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { BrandLogo } from "./components/BrandLogo";
import {
  api,
  type CarparksResponse,
  type ForecastHorizon,
  type ModelHealthResponse,
  type SummaryResponse,
} from "./api";
import { HomeView } from "./components/HomeView";
import { EventParking } from "./components/EventParking";
import { ExploreView } from "./components/ExploreView";
import { ForecastView } from "./components/ForecastView";
import { CompareView } from "./components/CompareView";
import { InsightsView } from "./components/InsightsView";
import { SavedView } from "./components/SavedView";
import {
  WEIGHT_PRESETS,
  formatSgtHour,
  loadRecentSearches,
  loadSavedPlaces,
  persistRecentSearches,
  persistSavedPlaces,
  rankCarparks,
  type DestinationAnchor,
  type SavedPlace,
} from "./utils/parking";

type PageId = "home" | "explore" | "forecast" | "compare" | "insights" | "saved";

export default function App() {
  const [page, setPage] = useState<PageId>("home");
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const changed = () => setHash(window.location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const [mode, setMode] = useState<"now" | "forecast">("forecast");
  const [horizon, setHorizon] = useState<ForecastHorizon>(1);
  const [shelteredQuickFilter, setShelteredQuickFilter] = useState(false);
  const [anchor, setAnchor] = useState<DestinationAnchor | null>(null);
  const [searchText, setSearchText] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [carparksResp, setCarparksResp] = useState<CarparksResponse | null>(null);
  const [modelHealth, setModelHealth] = useState<ModelHealthResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [savedPlaces, setSavedPlaces] = useState<SavedPlace[]>(() => loadSavedPlaces());
  const [recentSearches, setRecentSearches] = useState<string[]>(() => loadRecentSearches());
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("parkahead_rail_collapsed") === "1";
    } catch {
      return false;
    }
  });

  const toggleRail = useCallback(() => {
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("parkahead_rail_collapsed", next ? "1" : "0");
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  }, []);

  const activeRefresh = useRef<AbortController | null>(null);
  const fetchCore = useCallback(async () => {
    activeRefresh.current?.abort();
    const controller = new AbortController();
    activeRefresh.current = controller;
    const { signal } = controller;
    setLoading(true);
    setError(null);
    // The parking plan can render while optional analytics are loading or unavailable.
    void api.summary(signal).then(value => {
      if (!signal.aborted) setSummary(value);
    }, () => {});
    void api.modelHealth(signal).then(value => {
      if (!signal.aborted && value) setModelHealth(value);
    }, () => {});
    try {
      const result = await api.carparks({ limit: 2500, sort: "available_desc" }, signal);
      if (!signal.aborted) setCarparksResp(result);
    } catch (err) {
      if (!signal.aborted) setError(err instanceof Error ? err.message : "Could not reach Azure Functions API");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchCore();
    const timer = window.setInterval(fetchCore, 120_000);
    return () => {
      window.clearInterval(timer);
      activeRefresh.current?.abort();
    };
  }, [fetchCore]);

  const carparks = carparksResp?.items ?? [];
  const forecastMeta = carparksResp?.forecast_meta ?? null;
  const sourceTimeUtc = carparksResp?.source_time_utc ?? summary?.source_time_utc ?? null;
  const weather = summary?.weather ?? null;

  const isStale = useMemo(() => {
    if (!sourceTimeUtc) return true;
    return (Date.now() - new Date(sourceTimeUtc).getTime()) / 60000 > 20;
  }, [sourceTimeUtc]);

  const handleStartSearch = useCallback(
    (
      query: string,
      nextAnchor: DestinationAnchor | null,
      nextMode: "now" | "forecast",
      nextHorizon?: ForecastHorizon,
      onlySheltered?: boolean
    ) => {
      setSearchText(query);
      setAnchor(nextAnchor);
      setMode(nextMode);
      if (nextHorizon) setHorizon(nextHorizon);
      if (onlySheltered !== undefined) setShelteredQuickFilter(onlySheltered);
      setSelectedId(null);
      if (query.trim()) {
        setRecentSearches((prev) => {
          const next = [query.trim(), ...prev.filter((x) => x !== query.trim())].slice(0, 6);
          persistRecentSearches(next);
          return next;
        });
      }
      setPage("explore");
    },
    []
  );

  const handleOpenCarpark = useCallback((id: string) => {
    setSelectedId(id);
    setPage("explore");
  }, []);

  const handleToggleSave = useCallback((id: string, tag?: string) => {
    setSavedPlaces((prev) => {
      const exists = prev.some((s) => s.carpark_number === id);
      let next: SavedPlace[];
      if (exists && !tag) {
        next = prev.filter((s) => s.carpark_number !== id);
      } else if (exists && tag) {
        next = prev.map((s) => (s.carpark_number === id ? { ...s, tag } : s));
      } else {
        next = [
          { carpark_number: id, tag: tag || "Near home", savedAt: new Date().toISOString() },
          ...prev,
        ];
      }
      persistSavedPlaces(next);
      return next;
    });
  }, []);

  const handleToggleCompare = useCallback((id: string) => {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 3) return [...prev.slice(1), id];
      return [...prev, id];
    });
  }, []);

  const handleAutoFillCompare = useCallback(() => {
    const dynamicOnly = carparks.filter((c) => c.data_quality_flag !== "constant_full");
    const ranked = rankCarparks(dynamicOnly, {
      anchor,
      mode,
      horizon,
      radiusM: anchor ? 1500 : 50000,
      weights: WEIGHT_PRESETS.balanced,
    });
    const top3 = ranked.slice(0, 3).map((r) => r.carpark.carpark_number);
    setCompareIds(top3);
  }, [carparks, anchor, mode, horizon]);

  const navItems: Array<{ id: PageId; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: "home", label: "Home", icon: <Home size={16} /> },
    { id: "explore", label: "Explore", icon: <Compass size={16} /> },
    { id: "forecast", label: "Forecast", icon: <Sparkles size={16} /> },
    { id: "compare", label: "Compare", icon: <Scale size={16} />, badge: compareIds.length || undefined },
    { id: "insights", label: "Insights", icon: <BarChart3 size={16} /> },
    { id: "saved", label: "Saved", icon: <Bookmark size={16} />, badge: savedPlaces.length || undefined },
  ];

  const mobileNavItems: Array<{ id: PageId; label: string; icon: React.ReactNode }> = [
    { id: "home", label: "Home", icon: <Home size={18} /> },
    { id: "explore", label: "Explore", icon: <Compass size={18} /> },
    { id: "forecast", label: "Forecast", icon: <Sparkles size={18} /> },
    { id: "insights", label: "Insights", icon: <BarChart3 size={18} /> },
    { id: "saved", label: "Saved", icon: <Bookmark size={18} /> },
  ];

  const cohortCount = modelHealth?.active_model?.cohort_size;
  const horizonsLabel = (forecastMeta?.supported_horizons_hours ?? [1, 2, 3])
    .map((h) => `+${h}h`)
    .join("/");

  if (hash === "#event" || hash.startsWith("#event?")) {
    return <EventParking hash={hash} carparks={carparks} forecastMeta={forecastMeta} loading={loading} />;
  }

  return (
    <div className="pa-shell">
      {/* Desktop Navigation Rail (Shrinkable) */}
      <aside className={`pa-rail ${railCollapsed ? "collapsed" : ""}`} aria-label="Primary navigation">
        <div className="pa-rail-top">
          <button
            type="button"
            className="pa-brand"
            onClick={() => setPage("home")}
            title="ParkAhead — Know before you go."
          >
            <BrandLogo size={34} className="pa-brand-svg" />
            <div className="pa-brand-text">
              <div className="pa-brand-name">
                Park<span>Ahead</span>
              </div>
              <div className="pa-brand-tagline">Know before you go.</div>
            </div>
          </button>
          <button
            type="button"
            className="pa-collapse-btn"
            onClick={toggleRail}
            aria-label={railCollapsed ? "Expand navigation sidebar" : "Collapse navigation sidebar"}
            aria-expanded={!railCollapsed}
            title={railCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {railCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
          </button>
        </div>

        <nav className="pa-nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`pa-nav-btn ${page === item.id ? "active" : ""}`}
              onClick={() => setPage(item.id)}
              title={railCollapsed ? item.label : undefined}
              aria-label={item.label}
            >
              <span className="pa-nav-btn-left">
                {item.icon}
                <span className="pa-nav-label">{item.label}</span>
              </span>
              {item.badge !== undefined && <span className="pa-badge-count num">{item.badge}</span>}
            </button>
          ))}
        </nav>

        <div className="pa-rail-footer">
          {weather && (
            <div
              className={`weather-chip num ${weather.is_raining ? "raining" : ""} ${
                railCollapsed ? "compact" : ""
              }`}
              style={{
                justifyContent: railCollapsed ? "center" : "space-between",
                width: "100%",
                borderRadius: "var(--radius-sm)",
                padding: railCollapsed ? "7px 4px" : "6px 9px",
              }}
              title={`NEA Rainfall: ${weather.is_raining ? "Rain" : "Dry"} · ${weather.rainfall_island_mean_mm.toFixed(1)} mm/h (${weather.station_count ?? 0} stations)`}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                {weather.is_raining ? <CloudRain size={14} /> : <Sun size={14} color="#FBBF24" />}
                {!railCollapsed && (weather.is_raining ? "SG Rain" : "SG Dry")}
              </span>
              {!railCollapsed && <span>{weather.rainfall_island_mean_mm.toFixed(1)} mm/h</span>}
            </div>
          )}

          {railCollapsed ? (
            <div
              className="pa-freshness-mini"
              title={`${isStale ? "Data delayed" : "Latest observation"} · Updated ${formatSgtHour(sourceTimeUtc)} · Forecast ${horizonsLabel}`}
            >
              <span
                className="pa-dot pa-dot-pulse"
                style={{ background: isStale ? "var(--avail-mod)" : "var(--avail-high)" }}
              />
              <button
                type="button"
                className="pa-mini-refresh"
                onClick={fetchCore}
                disabled={loading}
                aria-label="Refresh availability data"
                title="Refresh availability data"
              >
                <RefreshCw size={12} className={loading ? "spin" : ""} />
              </button>
            </div>
          ) : (
            <div className="pa-freshness-box num">
              <div className="pa-status-row">
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text)" }}>
                  <span
                    className="pa-dot pa-dot-pulse"
                    style={{ background: isStale ? "var(--avail-mod)" : "var(--avail-high)" }}
                  />
                  {isStale ? "Data delayed" : "Latest observation"}
                </span>
                <button
                  type="button"
                  className="pa-mini-refresh"
                  onClick={fetchCore}
                  disabled={loading}
                  aria-label="Refresh availability data"
                  title="Refresh availability data"
                >
                  <RefreshCw size={12} className={loading ? "spin" : ""} />
                </button>
              </div>
              <div>Updated {formatSgtHour(sourceTimeUtc)}</div>
              <div style={{ color: "var(--forecast)" }}>
                Forecast {horizonsLabel} · {formatSgtHour(forecastMeta?.target_slot_sgt)}
              </div>
              <div style={{ fontSize: 10.5, color: "var(--text-subtle)" }}>
                {forecastMeta?.model_type ?? "LightGBM"} ·{" "}
                {cohortCount ? `${cohortCount.toLocaleString()} cohort` : `${carparks.length.toLocaleString()} lots`}
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Stage */}
      <main className="pa-main">
        {error && (
          <div className="pa-alert-strip" role="alert">
            <AlertTriangle size={14} />
            <span>Connection warning: {error}. Showing last cached availability if available.</span>
          </div>
        )}

        {page === "home" && (
          <HomeView
            carparks={carparks}
            loading={loading}
            forecastMeta={forecastMeta}
            sourceTimeUtc={sourceTimeUtc}
            weather={weather}
            savedPlaces={savedPlaces}
            recentSearches={recentSearches}
            mode={mode}
            horizon={horizon}
            onModeChange={setMode}
            onHorizonChange={setHorizon}
            onStartSearch={handleStartSearch}
            onOpenCarpark={handleOpenCarpark}
            onNavigateTab={(t) => setPage(t)}
          />
        )}

        {page === "explore" && (
          <ExploreView
            carparks={carparks}
            forecastMeta={forecastMeta}
            sourceTimeUtc={sourceTimeUtc}
            weather={weather}
            mode={mode}
            horizon={horizon}
            shelteredOnly={shelteredQuickFilter}
            onShelteredOnlyChange={setShelteredQuickFilter}
            onModeChange={setMode}
            onHorizonChange={setHorizon}
            anchor={anchor}
            onAnchorChange={setAnchor}
            searchText={searchText}
            onSearchTextChange={setSearchText}
            selectedId={selectedId}
            onSelectId={setSelectedId}
            savedPlaces={savedPlaces}
            onToggleSave={handleToggleSave}
            compareIds={compareIds}
            onToggleCompare={handleToggleCompare}
          />
        )}

        {page === "forecast" && (
          <ForecastView
            carparks={carparks}
            forecastMeta={forecastMeta}
            horizon={horizon}
            onHorizonChange={setHorizon}
            onOpenCarpark={handleOpenCarpark}
          />
        )}

        {page === "compare" && (
          <CompareView
            carparks={carparks}
            compareIds={compareIds}
            anchor={anchor}
            forecastMeta={forecastMeta}
            horizon={horizon}
            onAddCompare={handleToggleCompare}
            onRemoveCompare={handleToggleCompare}
            onClearCompare={() => setCompareIds([])}
            onAutoFillTop3={handleAutoFillCompare}
            onOpenCarpark={handleOpenCarpark}
          />
        )}

        {page === "insights" && (
          <InsightsView
            summary={summary}
            modelHealth={modelHealth}
            onOpenCarpark={handleOpenCarpark}
          />
        )}

        {page === "saved" && (
          <SavedView
            carparks={carparks}
            savedPlaces={savedPlaces}
            compareIds={compareIds}
            onUpdateTag={(id, tag) => handleToggleSave(id, tag)}
            onRemoveSaved={(id) => handleToggleSave(id)}
            onToggleCompare={handleToggleCompare}
            onOpenCarpark={handleOpenCarpark}
            onGoExplore={() => setPage("explore")}
          />
        )}

        {/* Mobile Floating Compare Button when items queued */}
        {compareIds.length > 0 && page !== "compare" && (
          <button
            type="button"
            className="btn-primary"
            onClick={() => setPage("compare")}
            style={{
              position: "fixed",
              right: 16,
              bottom: 74,
              zIndex: 850,
              boxShadow: "0 6px 20px rgba(0,0,0,0.45)",
              padding: "9px 14px",
              fontSize: 12.5,
            }}
          >
            <Scale size={14} /> Compare ({compareIds.length})
          </button>
        )}
      </main>

      {/* Mobile 5-Item Bottom Navigation */}
      <nav className="pa-mobile-nav" aria-label="Mobile navigation">
        {mobileNavItems.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`pa-mobile-btn ${page === item.id ? "active" : ""}`}
            onClick={() => setPage(item.id)}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
