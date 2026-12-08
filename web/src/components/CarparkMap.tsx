import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import { Activity, Flame, MapPin, Pause, Play, Search, X } from "lucide-react";
import { api, type CarparkItem, type ForecastHorizon, type TrafficLiveResponse, type VehicleLotType } from "../api";
import {
  POPULAR_AREAS,
  availabilityTier,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  tierColor,
  vehicleLotView,
  type DestinationAnchor,
} from "../utils/parking";
import { AnimatePresence, motion } from "framer-motion";
import { landmarkKindLabel, landmarkToAnchor, searchLandmarks } from "../utils/landmarks";
import {
  SPRING_POP,
  SlidingSegmentButton,
  SlidingSegmentGroup,
} from "./MotionPrimitives";

interface Props {
  items: CarparkItem[];
  selectedId: string | null;
  anchor: DestinationAnchor | null;
  radiusM: number;
  mode: "now" | "forecast";
  horizon: ForecastHorizon;
  supportedHorizons: ForecastHorizon[];
  vehicle: VehicleLotType;
  searchText: string;
  onSearchTextChange: (val: string) => void;
  onSearchSubmit: () => void;
  onSelectAnchor: (anchor: DestinationAnchor, label: string) => void;
  onClearAnchor: () => void;
  onModeChange: (mode: "now" | "forecast") => void;
  onHorizonChange: (horizon: ForecastHorizon) => void;
  onSelect: (id: string) => void;
}

export function CarparkMap({
  items,
  selectedId,
  anchor,
  radiusM,
  mode,
  horizon,
  supportedHorizons,
  vehicle,
  searchText,
  onSearchTextChange,
  onSearchSubmit,
  onSelectAnchor,
  onClearAnchor,
  onModeChange,
  onHorizonChange,
  onSelect,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const anchorLayerRef = useRef<L.LayerGroup | null>(null);
  const trafficLayerRef = useRef<L.LayerGroup | null>(null);
  const rendererRef = useRef<L.Canvas | null>(null);
  const heatCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const [mapView, setMapView] = useState<"markers" | "heatmap">("markers");
  const [showTraffic, setShowTraffic] = useState(false);
  const [trafficData, setTrafficData] = useState<TrafficLiveResponse | null>(null);
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);

  const isCar = vehicle === "C";
  const hasVehicleForecast = useMemo(
    () =>
      isCar ||
      items.some(
        (c) =>
          c.forecast?.predicted_occupancy_rate !== null &&
          c.forecast?.predicted_occupancy_rate !== undefined
      ),
    [isCar, items]
  );
  const effectiveMode: "now" | "forecast" = hasVehicleForecast ? mode : "now";

  // Stop time-scrubber playback only when no forecast is available for the active vehicle type
  useEffect(() => {
    if (!hasVehicleForecast && isPlaying) setIsPlaying(false);
  }, [hasVehicleForecast, isPlaying]);

  // Animated time-scrubber stepping Now -> +1h -> +2h -> +3h -> Now
  useEffect(() => {
    if (!isPlaying || !hasVehicleForecast) return;
    const steps: Array<{ mode: "now" | "forecast"; horizon: ForecastHorizon }> = [
      { mode: "now", horizon: 1 },
      ...supportedHorizons.map((h) => ({ mode: "forecast" as const, horizon: h })),
    ];
    const timer = window.setInterval(() => {
      const idx = steps.findIndex(
        (s) => s.mode === mode && (s.mode === "now" || s.horizon === horizon)
      );
      const next = steps[(idx + 1) % steps.length];
      onModeChange(next.mode);
      if (next.mode === "forecast") {
        onHorizonChange(next.horizon);
      }
    }, 1400);
    return () => window.clearInterval(timer);
  }, [isPlaying, hasVehicleForecast, mode, horizon, supportedHorizons, onModeChange, onHorizonChange]);

  const mapSuggestions = useMemo(() => {
    const q = searchText.trim();
    if (!searchFocused || q.length < 2) return { landmarks: [], areas: [] as DestinationAnchor[] };
    const landmarks = searchLandmarks(q, 5);
    const ql = q.toLowerCase();
    const areas = POPULAR_AREAS.filter((a) => a.label.toLowerCase().includes(ql)).slice(0, 2);
    return { landmarks, areas };
  }, [searchText, searchFocused]);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, {
      center: [1.3521, 103.8198],
      zoom: 12,
      minZoom: 11,
      maxZoom: 18,
      preferCanvas: true,
      trackResize: false,
    });
    L.tileLayer("https://www.onemap.gov.sg/maps/tiles/Night/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.onemap.gov.sg/">OneMap</a> SLA Singapore',
      maxZoom: 19,
      minZoom: 11,
      detectRetina: true,
    }).addTo(map);

    rendererRef.current = L.canvas({ padding: 0.5 });
    anchorLayerRef.current = L.layerGroup().addTo(map);
    trafficLayerRef.current = L.layerGroup().addTo(map);
    markersLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    // Batch resize notifications during sidebar motion and update once more at the final size.
    let resizeTimer: number | undefined;
    const ro = new ResizeObserver(() => {
      if (resizeTimer !== undefined) return;
      resizeTimer = window.setTimeout(() => {
        resizeTimer = undefined;
        map.invalidateSize({ animate: false, debounceMoveend: true });
      }, 75);
    });
    ro.observe(containerRef.current);

    return () => {
      window.clearTimeout(resizeTimer);
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Render destination anchor pin & radius ring
  useEffect(() => {
    const map = mapRef.current;
    const anchorLayer = anchorLayerRef.current;
    if (!map || !anchorLayer) return;
    anchorLayer.clearLayers();

    if (anchor) {
      L.circle([anchor.lat, anchor.lon], {
        radius: radiusM,
        color: "#BEF264",
        weight: 1.5,
        dashArray: "6 6",
        fillColor: "#BEF264",
        fillOpacity: 0.06,
      }).addTo(anchorLayer);

      L.circleMarker([anchor.lat, anchor.lon], {
        radius: 7,
        color: "#0B1120",
        weight: 2,
        fillColor: "#BEF264",
        fillOpacity: 1,
      })
        .bindTooltip(`<strong>Destination:</strong> ${anchor.label}`, { direction: "top" })
        .addTo(anchorLayer);

      const zoom = radiusM <= 900 ? 15 : radiusM <= 1600 ? 14 : 13;
      map.setView([anchor.lat, anchor.lon], zoom, { animate: true });
    }
  }, [anchor, radiusM]);

  // Lazily fetch live LTA traffic congestion segments + incidents when Traffic overlay is toggled on
  useEffect(() => {
    if (!showTraffic || trafficData) return;
    const ctrl = new AbortController();
    setTrafficLoading(true);
    api
      .traffic(ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted) setTrafficData(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!ctrl.signal.aborted) setTrafficLoading(false);
      });
    return () => ctrl.abort();
  }, [showTraffic, trafficData]);

  // Render live LTA DataMall congested road segments & incidents on Leaflet
  useEffect(() => {
    const layer = trafficLayerRef.current;
    const renderer = rendererRef.current;
    if (!layer || !renderer) return;
    layer.clearLayers();
    if (!showTraffic || !trafficData) return;

    for (const seg of trafficData.congested_segments ?? []) {
      const [sLat, sLon, eLat, eLon, band, roadName, cat] = seg;
      const color = band <= 1 ? "#FB7185" : band <= 2 ? "#F97316" : "#FBBF24";
      L.polyline(
        [
          [sLat, sLon],
          [eLat, eLon],
        ],
        {
          renderer,
          color,
          weight: band <= 1 ? 4.5 : 3.2,
          opacity: 0.85,
        }
      )
        .bindTooltip(
          `<div style="font-family:Inter,sans-serif;font-size:11.5px">
            <strong>${roadName}</strong> (${cat})<br/>
            <span style="color:${color}">LTA SpeedBand ${band}</span> (${(band - 1) * 10}–${band * 10 - 1} km/h)
          </div>`,
          { sticky: true }
        )
        .addTo(layer);
    }

    for (const inc of trafficData.incidents ?? []) {
      L.circleMarker([inc.lat, inc.lon], {
        renderer,
        radius: 7,
        color: "#FFFFFF",
        weight: 2,
        fillColor: "#EF4444",
        fillOpacity: 0.95,
      })
        .bindTooltip(
          `<div style="font-family:Inter,sans-serif;font-size:11.5px;max-width:240px;white-space:normal">
            <strong style="color:#FB7185">LTA ${inc.type}</strong><br/>${inc.message}
          </div>`,
          { direction: "top", sticky: true }
        )
        .addTo(layer);
    }
  }, [showTraffic, trafficData]);

  // Render interactive pressure heatmap onto overlay canvas synchronized with Leaflet pan/zoom
  useEffect(() => {
    const map = mapRef.current;
    const canvas = heatCanvasRef.current;
    if (!map || !canvas || mapView !== "heatmap") return;

    const points = items.flatMap(cp => {
      if (cp.lat === null || cp.lon === null || (isCar && cp.data_quality_flag === "constant_full")) return [];
      const freeRate = effectiveMode === "forecast"
        ? forecastAvailabilityRate(cp, horizon)
        : vehicleLotView(cp, vehicle)?.availability_rate ?? null;
      if (freeRate === null) return [];
      const pressure = 1 - freeRate;
      return [{ position: L.latLng(cp.lat, cp.lon), band: pressure >= 0.8 ? 0 : pressure >= 0.5 ? 1 : 2 }];
    });
    let sprites: HTMLCanvasElement[] = [];
    let spriteRadius = 0;
    let spriteDpr = 0;
    let drawFrame = 0;

    function getSprites(radius: number, dpr: number) {
      if (radius === spriteRadius && dpr === spriteDpr) return sprites;
      spriteRadius = radius;
      spriteDpr = dpr;
      const colors = [
        ["251, 113, 133", 0.52, 0.22],
        ["251, 191, 36", 0.42, 0.16],
        ["74, 222, 128", 0.28, 0.10],
      ] as const;
      sprites = colors.map(([rgb, center, middle]) => {
        const image = document.createElement("canvas");
        image.width = image.height = Math.ceil(radius * 2 * dpr);
        const ctx = image.getContext("2d");
        if (!ctx) return image;
        const half = image.width / 2;
        const grad = ctx.createRadialGradient(half, half, 0, half, half, half);
        grad.addColorStop(0, `rgba(${rgb}, ${center})`);
        grad.addColorStop(0.55, `rgba(${rgb}, ${middle})`);
        grad.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, image.width, image.height);
        return image;
      });
      return sprites;
    }

    const drawHeatmap = () => {
      drawFrame = 0;
      const size = map.getSize();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(size.x * dpr) || canvas.height !== Math.round(size.y * dpr)) {
        canvas.width = Math.round(size.x * dpr);
        canvas.height = Math.round(size.y * dpr);
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size.x, size.y);

      const zoom = map.getZoom();
      const radiusPx = Math.max(16, Math.min(46, (zoom - 9.5) * 7.5));
      const images = getSprites(radiusPx, dpr);
      ctx.globalCompositeOperation = "lighter";

      for (const { position, band } of points) {
        const pt = map.latLngToContainerPoint(position);
        if (
          pt.x < -radiusPx ||
          pt.y < -radiusPx ||
          pt.x > size.x + radiusPx ||
          pt.y > size.y + radiusPx
        ) {
          continue;
        }

        ctx.drawImage(images[band], pt.x - radiusPx, pt.y - radiusPx, radiusPx * 2, radiusPx * 2);
      }
    };

    const scheduleHeatmap = () => {
      if (!drawFrame) drawFrame = window.requestAnimationFrame(drawHeatmap);
    };
    scheduleHeatmap();
    map.on("move zoom resize viewreset", scheduleHeatmap);
    return () => {
      window.cancelAnimationFrame(drawFrame);
      map.off("move zoom resize viewreset", scheduleHeatmap);
    };
  }, [items, mapView, effectiveMode, horizon, vehicle, isCar]);

  // Render carpark markers (subtle interactive targets in heatmap mode so tooltips & clicks still work)
  useEffect(() => {
    const map = mapRef.current;
    const group = markersLayerRef.current;
    const renderer = rendererRef.current;
    if (!map || !group || !renderer) return;

    group.clearLayers();
    let selectedCoords: [number, number] | null = null;
    const inHeat = mapView === "heatmap";
    const vehicleTag = vehicle === "Y" ? "Motorcycle (Y)" : vehicle === "H" ? "Heavy (H)" : "Car (C)";

    for (const cp of items) {
      if (cp.lat === null || cp.lon === null) continue;
      const isSelected = cp.carpark_number === selectedId;
      const isStuck = isCar && cp.data_quality_flag === "constant_full";
      const vView = vehicleLotView(cp, vehicle);
      const rate =
        effectiveMode === "forecast"
          ? forecastAvailabilityRate(cp, horizon)
          : vView?.availability_rate ?? null;
      const predLots = forecastAvailableLots(cp, horizon);
      const band = forecastConfidenceBand(cp, horizon);
      const tier = availabilityTier(rate);
      const fill = isStuck ? "#94A3B8" : tierColor(tier);
      const stroke = isSelected
        ? "#BEF264"
        : isStuck
        ? "#FBBF24"
        : effectiveMode === "forecast" && rate !== null
        ? "#A78BFA"
        : fill;

      const marker = L.circleMarker([cp.lat, cp.lon], {
        renderer,
        radius: isSelected ? 9 : inHeat ? 3.5 : anchor ? 7 : 5,
        color: stroke,
        weight: isSelected ? 3 : inHeat ? 0.5 : effectiveMode === "forecast" && rate !== null ? 1.5 : 1,
        fillColor: fill,
        fillOpacity: isSelected ? 1 : inHeat ? 0.32 : tier === "unavailable" || isStuck ? 0.5 : 0.85,
      });

      const pctText = rate !== null ? `${Math.round(rate * 100)}% free` : "Forecast unavailable";
      const bandText =
        effectiveMode === "forecast" && band
          ? ` (80% range: ${band.available_lots_low}–${band.available_lots_high})`
          : "";
      const lotsText =
        effectiveMode === "forecast"
          ? predLots !== null
            ? `~${predLots} est. lots${bandText}`
            : "Forecast unavailable"
          : `${vView?.lots_available ?? "—"} / ${vView?.total_lots ?? "—"} free lots`;
      const warnLine = isStuck
        ? `<br/><span style="color:#FBBF24">Sensor stuck at 0 lots (&ge;48h)</span>`
        : "";

      marker.bindTooltip(
        `<div style="font-family:Inter,sans-serif;font-size:12px">
          <strong>${cp.carpark_number}</strong> · ${cp.address ?? "HDB Car Park"}<br/>
          <span style="color:${effectiveMode === "forecast" ? "#A78BFA" : "#BEF264"}">${
            effectiveMode === "forecast" ? `${vehicleTag} +${horizon}h Forecast` : `${vehicleTag} Live`
          }:</span> ${lotsText} (${pctText})${warnLine}
        </div>`,
        { direction: "top", sticky: true }
      );
      marker.on("click", () => onSelect(cp.carpark_number));
      marker.addTo(group);

      if (isSelected) {
        selectedCoords = [cp.lat, cp.lon];
      }
    }

    if (selectedCoords) {
      map.panTo(selectedCoords, { animate: true });
    }
  }, [items, selectedId, effectiveMode, horizon, anchor, onSelect, mapView, vehicle, isCar]);

  return (
    <div className="map-stage">
      <div ref={containerRef} style={{ width: "100%", height: "100%" }} />
      <canvas
        ref={heatCanvasRef}
        className="map-heatmap-canvas"
        aria-hidden="true"
        style={{ display: mapView === "heatmap" ? "block" : "none" }}
      />

      <div className="map-top-bar">
        <div className="map-search-wrap">
          <form
            className="map-search-pill"
            onSubmit={(e) => {
              e.preventDefault();
              setSearchFocused(false);
              onSearchSubmit();
            }}
          >
            <Search size={14} color="#94A3B8" />
            <input
              id="map-search-input"
              name="mapSearch"
              type="search"
              autoComplete="off"
              value={searchText}
              onFocus={() => setSearchFocused(true)}
              onBlur={() => window.setTimeout(() => setSearchFocused(false), 180)}
              onChange={(e) => onSearchTextChange(e.target.value)}
              placeholder="Search MRT, mall, hospital, area, or code..."
              aria-label="Search on map"
            />
            {(searchText || anchor) && (
              <button
                type="button"
                onClick={onClearAnchor}
                aria-label="Clear destination filter"
                style={{
                  border: "none",
                  background: "transparent",
                  color: "#94A3B8",
                  padding: 2,
                  display: "grid",
                  placeItems: "center",
                }}
              >
                <X size={14} />
              </button>
            )}
          </form>

          <AnimatePresence>
            {(mapSuggestions.landmarks.length > 0 || mapSuggestions.areas.length > 0) && (
              <motion.div
                className="map-search-dropdown"
                role="listbox"
                aria-label="Destination suggestions"
                initial={{ opacity: 0, y: -6, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -6, scale: 0.97 }}
                transition={SPRING_POP}
              >
                {mapSuggestions.landmarks.map((lm) => (
                  <button
                    key={`${lm.kind}-${lm.name}`}
                    type="button"
                    className="map-search-item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setSearchFocused(false);
                      onSelectAnchor(landmarkToAnchor(lm), lm.name);
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <MapPin size={12} color="#38BDF8" style={{ flexShrink: 0 }} />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {lm.name}
                      </span>
                    </span>
                    <span className="pill" style={{ fontSize: 10, padding: "1px 6px", flexShrink: 0 }}>
                      {landmarkKindLabel(lm.kind)}
                    </span>
                  </button>
                ))}
                {mapSuggestions.areas.map((area) => (
                  <button
                    key={area.label}
                    type="button"
                    className="map-search-item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setSearchFocused(false);
                      onSelectAnchor(area, area.label);
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <MapPin size={12} color="#BEF264" /> {area.label}
                    </span>
                    <span style={{ fontSize: 10, color: "var(--text-muted)" }}>Area</span>
                  </button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <div className="map-controls-group">
          <div className="map-layer-pill-group">
            <SlidingSegmentGroup
              activeKey={mapView}
              tone={mapView === "heatmap" ? "violet" : "lime"}
              className="segmented"
              role="group"
              aria-label="Map layer mode"
            >
              <SlidingSegmentButton
                slideKey="markers"
                className={`seg-btn ${mapView === "markers" ? "active-now" : ""}`}
                onClick={() => setMapView("markers")}
              >
                Markers
              </SlidingSegmentButton>
              <SlidingSegmentButton
                slideKey="heatmap"
                className={`seg-btn ${mapView === "heatmap" ? "active-forecast" : ""}`}
                onClick={() => setMapView("heatmap")}
                title="Visualize island-wide parking pressure hotspots"
              >
                <Flame size={12} /> Heatmap
              </SlidingSegmentButton>
            </SlidingSegmentGroup>

            <motion.button
              type="button"
              whileTap={{ scale: 0.95 }}
              transition={SPRING_POP}
              className={`map-traffic-toggle ${showTraffic ? "active" : ""}`}
              onClick={() => setShowTraffic((v) => !v)}
              aria-pressed={showTraffic}
              title="Overlay live LTA DataMall congested roads & traffic incidents"
            >
              <Activity size={12} className={trafficLoading ? "spin" : ""} />{" "}
              {trafficLoading ? "LTA..." : "Traffic"}
            </motion.button>
          </div>

          <SlidingSegmentGroup
            activeKey={effectiveMode === "now" ? "now" : String(horizon)}
            tone={effectiveMode === "now" ? "lime" : "violet"}
            className="segmented"
            role="group"
            aria-label="Availability time horizon"
          >
            <SlidingSegmentButton
              slideKey="now"
              className={`seg-btn ${effectiveMode === "now" ? "active-now" : ""}`}
              onClick={() => {
                setIsPlaying(false);
                onModeChange("now");
              }}
            >
              Now
            </SlidingSegmentButton>
            {hasVehicleForecast &&
              supportedHorizons.map((h) => (
                <SlidingSegmentButton
                  key={h}
                  slideKey={String(h)}
                  className={`seg-btn num ${
                    effectiveMode === "forecast" && horizon === h ? "active-forecast" : ""
                  }`}
                  onClick={() => {
                    setIsPlaying(false);
                    onModeChange("forecast");
                    onHorizonChange(h);
                  }}
                >
                  +{h}h
                </SlidingSegmentButton>
              ))}
            {hasVehicleForecast && supportedHorizons.length > 0 && (
              <motion.button
                type="button"
                whileTap={{ scale: 0.93 }}
                transition={SPRING_POP}
                className={`seg-btn map-play-btn ${isPlaying ? "is-playing" : ""}`}
                onClick={() => setIsPlaying((p) => !p)}
                aria-label={isPlaying ? "Pause forecast timeline" : "Animate forecast timeline"}
                title={isPlaying ? "Pause Now → +3h loop" : "Play Now → +1h → +2h → +3h timeline"}
              >
                {isPlaying ? <Pause size={12} /> : <Play size={12} />}
              </motion.button>
            )}
          </SlidingSegmentGroup>
        </div>
      </div>

      <div className="map-legend">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={mapView}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            style={{ display: "inline-flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}
          >
        {mapView === "heatmap" ? (
          <>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#FB7185" }} /> High pressure (&ge;80% full)
            </span>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#FBBF24" }} /> Moderate (50–80% full)
            </span>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#4ADE80" }} /> Ample (&lt;50% full)
            </span>
          </>
        ) : (
          <>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#4ADE80" }} /> &gt;50% Free
            </span>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#FBBF24" }} /> 20–50% Free
            </span>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#FB7185" }} /> &lt;20% Free
            </span>
            <span className="legend-item">
              <span className="pa-dot" style={{ background: "#94A3B8" }} /> Unavailable
            </span>
          </>
        )}
        {effectiveMode === "forecast" && (
          <span className="legend-item" style={{ color: "#A78BFA" }}>
            <span className="pa-dot" style={{ background: "#A78BFA" }} /> +{horizon}h ML forecast
          </span>
        )}
        {!isCar && (
          <span className="legend-item" style={{ color: "#BEF264" }}>
            {vehicle === "Y"
              ? hasVehicleForecast ? "Motorcycle (Y) · LightGBM" : "Motorcycle (Y) live lots"
              : hasVehicleForecast ? "Heavy (H) · LightGBM" : "Heavy Vehicle (H) live lots"}
          </span>
        )}
        {showTraffic && (
          <span className="legend-item" style={{ color: "#FB7185" }}>
            <span className="pa-dot" style={{ background: "#EF4444" }} /> LTA Jam &amp; Incidents (
            {trafficData?.incidents_count ?? 0})
          </span>
        )}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}
