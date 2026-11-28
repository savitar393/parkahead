import { useEffect, useRef } from "react";
import L from "leaflet";
import { Search, X } from "lucide-react";
import type { CarparkItem, ForecastHorizon } from "../api";
import {
  availabilityTier,
  currentAvailabilityRate,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  tierColor,
  type DestinationAnchor,
} from "../utils/parking";

interface Props {
  items: CarparkItem[];
  selectedId: string | null;
  anchor: DestinationAnchor | null;
  radiusM: number;
  mode: "now" | "forecast";
  horizon: ForecastHorizon;
  supportedHorizons: ForecastHorizon[];
  searchText: string;
  onSearchTextChange: (val: string) => void;
  onSearchSubmit: () => void;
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
  searchText,
  onSearchTextChange,
  onSearchSubmit,
  onClearAnchor,
  onModeChange,
  onHorizonChange,
  onSelect,
}: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const anchorLayerRef = useRef<L.LayerGroup | null>(null);
  const rendererRef = useRef<L.Canvas | null>(null);

  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    const map = L.map(containerRef.current, {
      center: [1.3521, 103.8198],
      zoom: 12,
      minZoom: 11,
      maxZoom: 18,
      preferCanvas: true,
    });
    L.tileLayer("https://www.onemap.gov.sg/maps/tiles/Night/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.onemap.gov.sg/">OneMap</a> SLA Singapore',
      maxZoom: 19,
      minZoom: 11,
      detectRetina: true,
    }).addTo(map);

    rendererRef.current = L.canvas({ padding: 0.5 });
    anchorLayerRef.current = L.layerGroup().addTo(map);
    markersLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    return () => {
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

  // Render carpark markers
  useEffect(() => {
    const map = mapRef.current;
    const group = markersLayerRef.current;
    const renderer = rendererRef.current;
    if (!map || !group || !renderer) return;

    group.clearLayers();
    let selectedCoords: [number, number] | null = null;

    for (const cp of items) {
      if (cp.lat === null || cp.lon === null) continue;
      const isSelected = cp.carpark_number === selectedId;
      const isStuck = cp.data_quality_flag === "constant_full";
      const rate =
        mode === "forecast"
          ? forecastAvailabilityRate(cp, horizon)
          : currentAvailabilityRate(cp);
      const predLots = forecastAvailableLots(cp, horizon);
      const band = forecastConfidenceBand(cp, horizon);
      const tier = availabilityTier(rate);
      const fill = isStuck ? "#94A3B8" : tierColor(tier);
      const stroke = isSelected
        ? "#BEF264"
        : isStuck
        ? "#FBBF24"
        : mode === "forecast" && rate !== null
        ? "#A78BFA"
        : fill;

      const marker = L.circleMarker([cp.lat, cp.lon], {
        renderer,
        radius: isSelected ? 9 : anchor ? 7 : 5,
        color: stroke,
        weight: isSelected ? 3 : mode === "forecast" && rate !== null ? 1.5 : 1,
        fillColor: fill,
        fillOpacity: isSelected ? 1 : tier === "unavailable" || isStuck ? 0.5 : 0.85,
      });

      const pctText = rate !== null ? `${Math.round(rate * 100)}% free` : "Forecast unavailable";
      const bandText =
        mode === "forecast" && band
          ? ` (80% range: ${band.available_lots_low}–${band.available_lots_high})`
          : "";
      const lotsText =
        mode === "forecast"
          ? predLots !== null
            ? `~${predLots} est. lots${bandText}`
            : "Forecast unavailable"
          : `${cp.lots_available ?? "—"} free lots`;
      const warnLine = isStuck
        ? `<br/><span style="color:#FBBF24">Sensor stuck at 0 lots (&ge;48h)</span>`
        : "";

      marker.bindTooltip(
        `<div style="font-family:Inter,sans-serif;font-size:12px">
          <strong>${cp.carpark_number}</strong> · ${cp.address ?? "HDB Car Park"}<br/>
          <span style="color:${mode === "forecast" ? "#A78BFA" : "#BEF264"}">${
            mode === "forecast" ? `+${horizon}h Forecast` : "Latest Observation"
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
  }, [items, selectedId, mode, horizon, anchor, onSelect]);

  return (
    <div className="map-stage">
      <div ref={containerRef} style={{ width: "100%", height: "100%" }} />

      <div className="map-top-bar">
        <form
          className="map-search-pill"
          onSubmit={(e) => {
            e.preventDefault();
            onSearchSubmit();
          }}
        >
          <Search size={14} color="#94A3B8" />
          <input
            type="search"
            value={searchText}
            onChange={(e) => onSearchTextChange(e.target.value)}
            placeholder="Search area, street, or code..."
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

        <div className="segmented" role="group" aria-label="Availability time horizon">
          <button
            type="button"
            className={`seg-btn ${mode === "now" ? "active-now" : ""}`}
            onClick={() => onModeChange("now")}
          >
            Now
          </button>
          {supportedHorizons.map((h) => (
            <button
              key={h}
              type="button"
              className={`seg-btn num ${mode === "forecast" && horizon === h ? "active-forecast" : ""}`}
              onClick={() => {
                onModeChange("forecast");
                onHorizonChange(h);
              }}
            >
              +{h}h
            </button>
          ))}
        </div>
      </div>

      <div className="map-legend">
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
        {mode === "forecast" && (
          <span className="legend-item" style={{ color: "#A78BFA" }}>
            <span className="pa-dot" style={{ background: "#A78BFA" }} /> Violet ring = +{horizon}h ML forecast
          </span>
        )}
      </div>
    </div>
  );
}
