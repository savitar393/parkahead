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
  ChevronLeft,
  KeyRound,
  Lock,
  LogOut,
} from "lucide-react";
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from "framer-motion";
import { BrandLogo } from "./components/BrandLogo";
import { SPRING_HOVER, SPRING_INDICATOR, SPRING_POP } from "./components/MotionPrimitives";
import {
  api,
  clearAuthSession,
  getSessionRemainingSeconds,
  getStoredAuthSession,
  type AuthSession,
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
import { BulkAccessView } from "./components/BulkAccessView";
import { SHOW_EXTERNAL_FEED_TELEMETRY } from "./featureVisibility";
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

type PageId = "home" | "explore" | "forecast" | "compare" | "insights" | "saved" | "access";

const PAGE_ORDER: PageId[] = ["home", "explore", "forecast", "compare", "saved", "insights", "access"];

const PAGE_LABELS: Record<PageId, string> = {
  home: "Home",
  explore: "Explore Map",
  forecast: "AI Forecast",
  compare: "Compare",
  insights: "Insights",
  saved: "Saved Places",
  access: "Sign in",
};

export default function App() {
  const [authSession, setAuthSession] = useState<AuthSession | null>(() => getStoredAuthSession());
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState(false);
  const [authInitialTab, setAuthInitialTab] = useState<"login" | "register">("register");
  const [pendingPage, setPendingPage] = useState<PageId | null>(null);
  const [lockedFeatureLabel, setLockedFeatureLabel] = useState<string | null>(null);

  // Guests land on Explore (Map-only classification + "Apa itu ParkAhead?")
  const [page, setPage] = useState<PageId>(() => (getStoredAuthSession() ? "home" : "explore"));
  const [navDir, setNavDir] = useState<1 | -1>(1);
  const pageRef = useRef<PageId>(page);
  const changePage = useCallback((next: PageId) => {
    const prevIdx = PAGE_ORDER.indexOf(pageRef.current);
    const nextIdx = PAGE_ORDER.indexOf(next);
    if (prevIdx !== -1 && nextIdx !== -1 && nextIdx !== prevIdx) {
      setNavDir(nextIdx > prevIdx ? 1 : -1);
    }
    pageRef.current = next;
    setPage(next);
  }, []);
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const changed = () => setHash(window.location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  const [mode, setMode] = useState<"now" | "forecast">(() =>
    getStoredAuthSession() ? "forecast" : "now"
  );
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
  const [hoveredNavId, setHoveredNavId] = useState<PageId | null>(null);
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
    const hasSession = getStoredAuthSession() !== null;
    if (hasSession) {
      // Optional analytics endpoints are fetched once authenticated (12h session)
      void api.summary(signal).then(value => {
        if (!signal.aborted) setSummary(value);
      }, () => {});
      void api.modelHealth(signal).then(value => {
        if (!signal.aborted && value) setModelHealth(value);
      }, () => {});
    }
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

  // Auto-expire 12-hour session in the UI without requiring re-registration (just re-login)
  useEffect(() => {
    if (!authSession) return;
    const checkExpiry = () => {
      if (getSessionRemainingSeconds(authSession) <= 0) {
        clearAuthSession();
        setAuthSession(null);
        setSessionExpiredNotice(true);
        setAuthInitialTab("login");
        setMode("now");
        changePage("access");
      }
    };
    checkExpiry();
    const id = window.setInterval(checkExpiry, 10_000);
    return () => window.clearInterval(id);
  }, [authSession, changePage]);

  const navigateTo = useCallback(
    (target: PageId) => {
      if (!authSession && target !== "explore") {
        setPendingPage(target === "access" ? null : target);
        setLockedFeatureLabel(target === "access" ? null : PAGE_LABELS[target]);
        setAuthInitialTab(target === "access" || sessionExpiredNotice ? "login" : "register");
        changePage("access");
        return;
      }
      if (target === "insights" && authSession?.user.role !== "admin") {
        return;
      }
      changePage(target);
    },
    [authSession, sessionExpiredNotice, changePage]
  );

  const handleRequestAuth = useCallback((tab: "login" | "register" = "register", featureLabel?: string) => {
    setAuthInitialTab(tab);
    setLockedFeatureLabel(featureLabel ?? null);
    setPendingPage(null);
    changePage("access");
  }, [changePage]);

  const handleAuthenticated = useCallback(
    (nextSession: AuthSession) => {
      setAuthSession(nextSession);
      setSessionExpiredNotice(false);
      setLockedFeatureLabel(null);
      setMode("forecast");
      const dest =
        pendingPage && (pendingPage !== "insights" || nextSession.user.role === "admin")
          ? pendingPage
          : nextSession.user.role === "admin"
          ? "insights"
          : "explore";
      setPendingPage(null);
      changePage(dest);
      void fetchCore();
    },
    [pendingPage, fetchCore, changePage]
  );

  const handleLogout = useCallback(() => {
    clearAuthSession();
    setAuthSession(null);
    setSessionExpiredNotice(false);
    setMode("now");
    setSelectedId(null);
    changePage("explore");
  }, [changePage]);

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
      changePage("explore");
    },
    [changePage]
  );

  const handleOpenCarpark = useCallback((id: string) => {
    setSelectedId(id);
    changePage("explore");
  }, [changePage]);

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

  const isAuthenticated = authSession !== null;
  const isAdmin = authSession?.user.role === "admin";

  const navItems: Array<{ id: PageId; label: string; icon: React.ReactNode; badge?: number; locked?: boolean }> = [
    { id: "home", label: "Home", icon: <Home size={18} />, locked: !isAuthenticated },
    { id: "explore", label: "Explore", icon: <Compass size={18} /> },
    { id: "forecast", label: "Forecast", icon: <Sparkles size={18} />, locked: !isAuthenticated },
    { id: "compare", label: "Compare", icon: <Scale size={18} />, badge: isAuthenticated ? (compareIds.length || undefined) : undefined, locked: !isAuthenticated },
    { id: "saved", label: "Saved", icon: <Bookmark size={18} />, badge: isAuthenticated ? (savedPlaces.length || undefined) : undefined, locked: !isAuthenticated },
    ...(isAdmin ? [{ id: "insights" as PageId, label: "Insights", icon: <BarChart3 size={18} /> }] : []),
    ...(!isAuthenticated ? [{ id: "access" as PageId, label: "Sign in", icon: <KeyRound size={18} /> }] : []),
  ];

  const mobileNavItems: Array<{ id: PageId; label: string; icon: React.ReactNode }> = [
    { id: "home", label: "Home", icon: <Home size={18} /> },
    { id: "explore", label: "Explore", icon: <Compass size={18} /> },
    { id: "forecast", label: "Forecast", icon: <Sparkles size={18} /> },
    isAuthenticated
      ? { id: "saved", label: "Saved", icon: <Bookmark size={18} /> }
      : { id: "access", label: "Sign in", icon: <KeyRound size={18} /> },
    ...(isAdmin ? [{ id: "insights" as PageId, label: "Insights", icon: <BarChart3 size={18} /> }] : []),
  ];

  const stageKey = isAuthenticated ? page : page === "explore" ? "guest-explore" : "guest-auth";
  const isMapStage = page === "explore";
  const cohortCount = modelHealth?.active_model?.cohort_size;
  const horizonsLabel = (forecastMeta?.supported_horizons_hours ?? [1, 2, 3])
    .map((h) => `+${h}h`)
    .join("/");

  if (hash === "#event" || hash.startsWith("#event?")) {
    return <EventParking hash={hash} carparks={carparks} forecastMeta={forecastMeta} loading={loading} />;
  }

  return (
    <MotionConfig reducedMotion="user">
    <div className={`pa-shell ${page === "explore" ? "explore-active" : ""}`}>
      {/* Desktop Navigation Rail (Shrinkable, fixed border-edge arrow) */}
      <aside className={`pa-rail ${railCollapsed ? "collapsed" : ""}`} aria-label="Primary navigation">
        <div className="pa-rail-track">
          <button
            type="button"
            className="pa-edge-toggle pa-edge-toggle-left"
            onClick={toggleRail}
            aria-label={railCollapsed ? "Expand navigation sidebar" : "Collapse navigation sidebar"}
            aria-expanded={!railCollapsed}
            aria-controls="navigation-sidebar"
            title={railCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <ChevronLeft size={15} aria-hidden="true" />
          </button>

          <div className="pa-rail-clip">
            <div className="pa-rail-inner" id="navigation-sidebar">
              <button
                type="button"
                className="pa-brand"
                onClick={() => navigateTo(isAuthenticated ? "home" : "explore")}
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

              <LayoutGroup id="pa-desktop-nav">
                <nav
                  className="pa-nav"
                  onMouseLeave={() => setHoveredNavId(null)}
                >
                  {navItems.map((item) => {
                    const isActive = page === item.id;
                    const isHovered = hoveredNavId === item.id && !isActive;
                    return (
                      <motion.button
                        key={item.id}
                        type="button"
                        whileTap={{ scale: 0.98 }}
                        transition={SPRING_POP}
                        className={`pa-nav-btn ${isActive ? "active" : ""}`}
                        onClick={() => navigateTo(item.id)}
                        onMouseEnter={() => setHoveredNavId(item.id)}
                        onFocus={() => setHoveredNavId(item.id)}
                        onBlur={() => setHoveredNavId(null)}
                        title={railCollapsed ? item.label : undefined}
                        aria-label={item.label}
                        aria-current={isActive ? "page" : undefined}
                      >
                        <AnimatePresence>
                          {isHovered && (
                            <motion.span
                              layoutId="pa-nav-hover-pill"
                              aria-hidden="true"
                              className="pa-fm-nav-hover"
                              initial={{ opacity: 0 }}
                              animate={{ opacity: 1 }}
                              exit={{ opacity: 0 }}
                              transition={SPRING_HOVER}
                            />
                          )}
                        </AnimatePresence>
                        {isActive && (
                          <motion.span
                            layoutId="pa-nav-active-pill"
                            aria-hidden="true"
                            className="pa-fm-nav-active"
                            transition={SPRING_INDICATOR}
                          />
                        )}
                        <span className="pa-nav-btn-left">
                          <span className="pa-nav-icon">{item.icon}</span>
                          <span className="pa-nav-label">{item.label}</span>
                        </span>
                        {item.locked && <Lock size={13} className="pa-nav-lock" aria-hidden="true" />}
                        {!item.locked && item.badge !== undefined && (
                          <motion.span
                            key={item.badge}
                            initial={{ scale: 0.72, opacity: 0.5 }}
                            animate={{ scale: 1, opacity: 1 }}
                            transition={SPRING_POP}
                            className="pa-badge-count num"
                          >
                            {item.badge}
                          </motion.span>
                        )}
                      </motion.button>
                    );
                  })}
                </nav>
              </LayoutGroup>

              <div className="pa-rail-footer">
                {SHOW_EXTERNAL_FEED_TELEMETRY && weather && (
                  <div
                    className={`weather-chip num pa-rail-weather ${weather.is_raining ? "raining" : ""}`}
                    title={`NEA Rainfall: ${weather.is_raining ? "Rain" : "Dry"} · ${weather.rainfall_island_mean_mm.toFixed(1)} mm/h (${weather.station_count ?? 0} stations)`}
                  >
                    <span className="pa-rail-weather-left">
                      <span className="pa-nav-icon">
                        {weather.is_raining ? <CloudRain size={15} /> : <Sun size={15} color="#FBBF24" />}
                      </span>
                      <span className="pa-rail-fade">{weather.is_raining ? "SG Rain" : "SG Dry"}</span>
                    </span>
                    <span className="pa-rail-fade">{weather.rainfall_island_mean_mm.toFixed(1)} mm/h</span>
                  </div>
                )}

                <div
                  className="pa-freshness-box num"
                  title={`${isStale ? "Feed delayed" : "Live feed"} · Updated ${formatSgtHour(sourceTimeUtc)} · Forecast ${horizonsLabel}`}
                >
                  <div className="pa-status-row">
                    <span className="pa-status-left">
                      <span
                        className={`pa-dot ${!isStale ? "pa-dot-live" : ""}`}
                        style={{ background: isStale ? "var(--avail-mod)" : "var(--avail-high)" }}
                      />
                      <span className="pa-rail-fade">{isStale ? "Feed delayed" : "Live feed"}</span>
                    </span>
                    <button
                      type="button"
                      className="pa-mini-refresh"
                      onClick={fetchCore}
                      disabled={loading}
                      aria-label="Refresh availability data"
                      title="Refresh availability"
                    >
                      <RefreshCw size={12} className={loading ? "spin" : ""} />
                    </button>
                  </div>
                  <div className="pa-freshness-extra">
                    <div className="pa-freshness-details">
                      <div>Updated {formatSgtHour(sourceTimeUtc)}</div>
                      {isAuthenticated && (
                        <div style={{ color: "var(--forecast)" }}>
                          Forecast {horizonsLabel} · {formatSgtHour(forecastMeta?.target_slot_sgt)}
                        </div>
                      )}
                      <div style={{ fontSize: 10.5, color: "var(--text-subtle)" }}>
                        {(cohortCount ?? carparks.length).toLocaleString()} active lots
                      </div>
                    </div>
                  </div>
                </div>

                {isAuthenticated && authSession && (
                  <button
                    type="button"
                    className="btn-danger-soft"
                    onClick={handleLogout}
                    title="Sign out"
                    aria-label="Sign out"
                    style={{
                      width: "100%",
                      justifyContent: railCollapsed ? "center" : "flex-start",
                    }}
                  >
                    <LogOut size={15} style={{ flexShrink: 0 }} />
                    <span className="pa-rail-fade">Sign out</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content Stage */}
      <main className="pa-main">
        {error && (
          <div className="pa-alert-strip" role="alert">
            <AlertTriangle size={14} />
            <span>Live feed interrupted — showing cached data.</span>
          </div>
        )}

        <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={stageKey}
          className="pa-view-stage"
          initial={isMapStage ? { opacity: 0 } : { opacity: 0, y: navDir * 14, scale: 0.992 }}
          animate={isMapStage ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
          exit={isMapStage ? { opacity: 0 } : { opacity: 0, y: navDir * -8, scale: 0.995 }}
          transition={
            isMapStage
              ? { duration: 0.18, ease: [0.22, 1, 0.36, 1] }
              : {
                  opacity: { duration: 0.16 },
                  y: { type: "spring", stiffness: 380, damping: 32, mass: 0.8 },
                  scale: { type: "spring", stiffness: 380, damping: 32, mass: 0.8 },
                }
          }
        >
          {page === "home" && isAuthenticated && (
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
              onNavigateTab={(t) => navigateTo(t)}
            />
          )}

          {page === "explore" && (
            <ExploreView
              carparks={carparks}
              forecastMeta={forecastMeta}
              sourceTimeUtc={sourceTimeUtc}
              weather={weather}
              mode={isAuthenticated ? mode : "now"}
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
              mapOnlyGuest={!isAuthenticated}
              onRequestAuth={handleRequestAuth}
            />
          )}

          {page === "forecast" && isAuthenticated && (
            <ForecastView
              carparks={carparks}
              forecastMeta={forecastMeta}
              horizon={horizon}
              onHorizonChange={setHorizon}
              onOpenCarpark={handleOpenCarpark}
            />
          )}

          {page === "compare" && isAuthenticated && (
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

          {page === "insights" && isAdmin && (
            <InsightsView
              summary={summary}
              modelHealth={modelHealth}
              onOpenCarpark={handleOpenCarpark}
              onRefreshCore={fetchCore}
            />
          )}

          {page === "saved" && isAuthenticated && (
            <SavedView
              carparks={carparks}
              savedPlaces={savedPlaces}
              compareIds={compareIds}
              onUpdateTag={(id, tag) => handleToggleSave(id, tag)}
              onRemoveSaved={(id) => handleToggleSave(id)}
              onToggleCompare={handleToggleCompare}
              onOpenCarpark={handleOpenCarpark}
              onGoExplore={() => changePage("explore")}
            />
          )}

          {!isAuthenticated && page !== "explore" && (
            <BulkAccessView
              session={authSession}
              initialTab={authInitialTab}
              expiredNotice={sessionExpiredNotice}
              lockedFeatureLabel={lockedFeatureLabel}
              onAuthenticated={handleAuthenticated}
              onLogout={handleLogout}
              onBackToMap={() => changePage("explore")}
            />
          )}
        </motion.div>
        </AnimatePresence>

        {/* Mobile Floating Compare Button when items queued */}
        <AnimatePresence>
          {isAuthenticated && compareIds.length > 0 && page !== "compare" && (
            <motion.button
              type="button"
              className="btn-primary"
              onClick={() => changePage("compare")}
              initial={{ opacity: 0, y: 18, scale: 0.86 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 14, scale: 0.86 }}
              whileHover={{ scale: 1.03 }}
              whileTap={{ scale: 0.95 }}
              transition={SPRING_POP}
              style={{
                position: "fixed",
                right: 16,
                bottom: 74,
                zIndex: 850,
                boxShadow: "0 8px 24px rgba(0,0,0,0.48)",
                padding: "9px 14px",
                fontSize: 12.5,
              }}
            >
              <Scale size={14} /> Compare ({compareIds.length})
            </motion.button>
          )}
        </AnimatePresence>
      </main>

      {/* Mobile Bottom Navigation */}
      <LayoutGroup id="pa-mobile-nav">
        <nav
          className="pa-mobile-nav"
          aria-label="Mobile navigation"
          style={{ gridTemplateColumns: `repeat(${mobileNavItems.length}, 1fr)` }}
        >
          {mobileNavItems.map((item) => {
            const isActive = page === item.id;
            return (
              <motion.button
                key={item.id}
                type="button"
                whileTap={{ scale: 0.94 }}
                transition={SPRING_POP}
                className={`pa-mobile-btn ${isActive ? "active" : ""}`}
                onClick={() => navigateTo(item.id)}
                aria-current={isActive ? "page" : undefined}
              >
                {isActive && (
                  <motion.span
                    layoutId="pa-mobile-active-pill"
                    aria-hidden="true"
                    className="pa-fm-mobile-active"
                    transition={SPRING_INDICATOR}
                  />
                )}
                <span className="pa-mobile-btn-inner">
                  {item.icon}
                  <span>{item.label}</span>
                </span>
              </motion.button>
            );
          })}
        </nav>
      </LayoutGroup>
    </div>
    </MotionConfig>
  );
}
