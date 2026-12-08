import { useEffect, useState } from "react";
import {
  X,
  Navigation,
  Clock,
  AlertTriangle,
  Bookmark,
  Scale,
  ExternalLink,
  TrendingUp,
  TrendingDown,
  LocateFixed,
  Car,
  Lightbulb,
  ShieldCheck,
  Coins,
  ArrowRight,
} from "lucide-react";
import {
  ResponsiveContainer,
  ComposedChart,
  Area,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from "recharts";
import {
  api,
  fetchDrivingRoute,
  type AlternativesResponse,
  type CarparkItem,
  type DrivingRouteInfo,
  type ForecastHorizon,
  type ForecastMeta,
  type HistoryResponse,
  type VehicleLotType,
  type WeatherSnapshot,
} from "../api";
import {
  SAVED_TAGS,
  availabilityTier,
  currentAvailabilityRate,
  expectedDeltaFromNow,
  forecastAvailabilityRate,
  forecastAvailableLots,
  forecastConfidenceBand,
  formatDistance,
  formatFacilityLabel,
  formatSgtHour,
  formatSgtShort,
  googleMapsDirectionsUrl,
  horizonForecast,
  parkingConfidenceVerdict,
  projectCarparkForVehicle,
  recommendedHorizonForEta,
  tierColor,
  tierLabel,
  type DestinationAnchor,
} from "../utils/parking";
import { motion } from "framer-motion";
import { estimateHdbFee, estimateOvernightHdbFee } from "../utils/fees";
import {
  AnimatedNumber,
  AvailabilityMeter,
  SPRING_PANEL,
  SlidingSegmentButton,
  SlidingSegmentGroup,
  SpringCollapse,
} from "./MotionPrimitives";

interface Props {
  carpark: CarparkItem;
  vehicle?: VehicleLotType;
  forecastMeta: ForecastMeta | null;
  sourceTimeUtc: string | null;
  weather: WeatherSnapshot | null;
  anchor: DestinationAnchor | null;
  horizon: ForecastHorizon;
  onHorizonChange: (horizon: ForecastHorizon) => void;
  isSaved: boolean;
  savedTag: string | null;
  isCompared: boolean;
  onClose: () => void;
  onSelectCarpark: (id: string) => void;
  onSaveWithTag: (tag?: string) => void;
  onToggleCompare: () => void;
}

export function CarparkDetail({
  carpark,
  vehicle = "C",
  forecastMeta,
  sourceTimeUtc,
  weather,
  anchor,
  horizon,
  onHorizonChange,
  isSaved,
  savedTag,
  isCompared,
  onClose,
  onSelectCarpark,
  onSaveWithTag,
  onToggleCompare,
}: Props) {
  const [historyHours, setHistoryHours] = useState<12 | 24 | 48>(24);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [alts, setAlts] = useState<AlternativesResponse | null>(null);
  const [detailData, setDetailData] = useState<CarparkItem | null>(null);
  const [routeInfo, setRouteInfo] = useState<DrivingRouteInfo | null>(null);
  const [routeOriginLabel, setRouteOriginLabel] = useState<string | null>(null);
  const [etaLoading, setEtaLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tagMenuOpen, setTagMenuOpen] = useState(false);
  const [feeStay, setFeeStay] = useState<"1h" | "2h" | "3h" | "overnight">("2h");

  // Merge full detail payload (includes TreeSHAP explanation & data_quality_detail) with list item
  const rawActiveCp =
    detailData && detailData.carpark_number === carpark.carpark_number ? detailData : carpark;
  const activeCp = projectCarparkForVehicle(rawActiveCp, vehicle) ?? rawActiveCp;

  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    Promise.allSettled([
      api.carparkDetail(carpark.carpark_number, ctrl.signal),
      api.history(carpark.carpark_number, historyHours, ctrl.signal, vehicle),
      api.alternatives(carpark.carpark_number, 1200, ctrl.signal),
    ]).then(([detRes, histRes, altRes]) => {
      if (ctrl.signal.aborted) return;
      if (detRes.status === "fulfilled") setDetailData(detRes.value);
      setHistory(histRes.status === "fulfilled" ? histRes.value : null);
      setAlts(altRes.status === "fulfilled" ? altRes.value : null);
      setLoading(false);
    });
    return () => ctrl.abort();
  }, [carpark.carpark_number, historyHours, vehicle]);

  // Compute road-network driving ETA automatically when an origin anchor is active
  useEffect(() => {
    if (!anchor || carpark.lat === null || carpark.lon === null) {
      setRouteInfo(null);
      setRouteOriginLabel(null);
      return;
    }
    const ctrl = new AbortController();
    setEtaLoading(true);
    fetchDrivingRoute(anchor.lat, anchor.lon, carpark.lat, carpark.lon, ctrl.signal)
      .then((info) => {
        if (ctrl.signal.aborted) return;
        setRouteInfo(info);
        setRouteOriginLabel(anchor.label);
        setEtaLoading(false);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setEtaLoading(false);
      });
    return () => ctrl.abort();
  }, [anchor, carpark.lat, carpark.lon]);

  const handleCheckMyEta = () => {
    if (!navigator.geolocation || carpark.lat === null || carpark.lon === null) return;
    setEtaLoading(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const info = await fetchDrivingRoute(
          pos.coords.latitude,
          pos.coords.longitude,
          carpark.lat!,
          carpark.lon!
        );
        setRouteInfo(info);
        setRouteOriginLabel("Your location");
        setEtaLoading(false);
      },
      () => setEtaLoading(false),
      { timeout: 8000 }
    );
  };

  const curRate = currentAvailabilityRate(activeCp);
  const predRate = forecastAvailabilityRate(activeCp, horizon);
  const predLots = forecastAvailableLots(activeCp, horizon);
  const predBand = forecastConfidenceBand(activeCp, horizon);
  const activeHf = horizonForecast(activeCp, horizon);
  const curTier = availabilityTier(curRate);
  const predTier = availabilityTier(predRate);
  const delta = expectedDeltaFromNow(activeCp, horizon);
  const hasForecast = predRate !== null && predLots !== null;
  const explanation = activeCp.forecast?.explanation ?? null;
  const isStuck = activeCp.data_quality_flag === "constant_full" || activeCp.data_quality_flag === "constant_empty";

  const etaHorizon = routeInfo ? recommendedHorizonForEta(routeInfo.durationMin) : 1;
  const etaLots = forecastAvailableLots(activeCp, etaHorizon);
  const etaBand = forecastConfidenceBand(activeCp, etaHorizon);
  const verdict = parkingConfidenceVerdict(activeCp, horizon, "forecast");
  const smartBackup = alts?.alternatives?.[0] ?? null;
  const smartBackupLots = smartBackup
    ? forecastAvailableLots(smartBackup, horizon) ?? smartBackup.lots_available
    : null;
  const nowMs = Date.now();
  const feeDisplay =
    feeStay === "overnight"
      ? estimateOvernightHdbFee(activeCp, nowMs, vehicle).estimate
      : estimateHdbFee(
          activeCp,
          nowMs,
          feeStay === "1h" ? 60 : feeStay === "3h" ? 180 : 120,
          vehicle
        );

  // Build ComposedChart series: Observed % free + Past 1h-earlier prediction + Multi-horizon (+1h..+3h) + P10-P90
  const chartData: Array<{
    label: string;
    observedFreePct: number | null;
    predictedPastFreePct: number | null;
    forecastFreePct: number | null;
    bandRange: [number, number] | null;
  }> = [
    ...(history?.series.map((p) => ({
      label: p.hour_slot_sgt.slice(11, 16),
      observedFreePct:
        p.occupancy_rate !== null ? Number(((1 - p.occupancy_rate) * 100).toFixed(1)) : null,
      predictedPastFreePct:
        p.predicted_occupancy_rate !== null && p.predicted_occupancy_rate !== undefined
          ? Number(((1 - p.predicted_occupancy_rate) * 100).toFixed(1))
          : null,
      forecastFreePct: null as number | null,
      bandRange: null as [number, number] | null,
    })) ?? []),
  ];
  const hasPastPredictions = chartData.some((d) => d.predictedPastFreePct !== null);
  const forecastAcc = history?.forecast_accuracy ?? null;

  const availableHorizons: ForecastHorizon[] = ([1, 2, 3] as ForecastHorizon[]).filter(
    (h) => horizonForecast(activeCp, h) !== null
  );

  if (availableHorizons.length > 0 && chartData.length > 0) {
    const last = chartData[chartData.length - 1];
    if (last.observedFreePct !== null) {
      last.forecastFreePct = last.observedFreePct;
      last.bandRange = [last.observedFreePct, last.observedFreePct];
    }
    for (const h of availableHorizons) {
      const hf = horizonForecast(activeCp, h)!;
      const freePct = Number(((1 - hf.predicted_occupancy_rate) * 100).toFixed(1));
      const band = hf.confidence_band;
      // Higher occupancy P90 -> lower free %; lower occupancy P10 -> higher free %
      const bandLowPct = band ? Number(((1 - band.occupancy_p90) * 100).toFixed(1)) : freePct;
      const bandHighPct = band ? Number(((1 - band.occupancy_p10) * 100).toFixed(1)) : freePct;
      const slotLabel = hf.target_slot_sgt
        ? `${hf.target_slot_sgt.slice(11, 16)} (+${h}h)`
        : `+${h}h`;
      chartData.push({
        label: slotLabel,
        observedFreePct: null,
        predictedPastFreePct: null,
        forecastFreePct: freePct,
        bandRange: [Math.min(bandLowPct, bandHighPct), Math.max(bandLowPct, bandHighPct)],
      });
    }
  }

  return (
    <motion.aside
      className="detail-drawer"
      aria-label={`Car park details for ${activeCp.carpark_number}`}
      initial={{ opacity: 0, x: 28 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 28 }}
      transition={SPRING_PANEL}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
            <h2 className="num" style={{ fontSize: 19, fontWeight: 800 }}>
              {activeCp.carpark_number}
            </h2>
            {vehicle !== "C" && (
              <span className="pill pill-lime">
                {vehicle === "Y" ? "Motorcycle" : "Heavy"}
              </span>
            )}
            <span
              className={`pill ${
                curTier === "high" ? "pill-high" : curTier === "moderate" ? "pill-mod" : "pill-low"
              }`}
            >
              {tierLabel(curTier)}
            </span>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 3 }}>
            {activeCp.address ?? "Address unavailable"}
          </div>
        </div>
        <button
          type="button"
          className="btn-secondary"
          style={{ padding: 7 }}
          onClick={onClose}
          aria-label="Close details"
        >
          <X size={15} />
        </button>
      </div>

      {/* Stuck Sensor Data Quality Banner */}
      {isStuck && (
        <div className="sensor-banner" role="status">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
          <div>
            <strong>
              Sensor quality alert ({activeCp.data_quality_flag === "constant_full" ? "stuck at 0 free lots" : "stuck at 0% occupied"})
            </strong>
            <div style={{ marginTop: 2, color: "var(--text-muted)" }}>
              No occupancy variation recorded across{" "}
              {activeCp.data_quality_detail?.observed_hours_checked ?? "48+"} hours. Check nearby
              alternatives below before driving here.
            </div>
          </div>
        </div>
      )}

      {/* Primary Action Row */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {activeCp.lat !== null && activeCp.lon !== null && (
          <a
            href={googleMapsDirectionsUrl(activeCp.lat, activeCp.lon)}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary"
            style={{ flex: 1, padding: "9px 12px", fontSize: 13, textDecoration: "none" }}
          >
            <Navigation size={14} /> Get directions <ExternalLink size={12} />
          </a>
        )}
        <button
          type="button"
          className={`btn-secondary ${isCompared ? "active-violet" : ""}`}
          onClick={onToggleCompare}
        >
          <Scale size={14} /> {isCompared ? "Comparing" : "Compare"}
        </button>
        <button
          type="button"
          className={`btn-secondary ${isSaved ? "active-lime" : ""}`}
          aria-expanded={isSaved ? undefined : tagMenuOpen}
          onClick={() => (isSaved ? onSaveWithTag() : setTagMenuOpen((v) => !v))}
        >
          <Bookmark size={14} fill={isSaved ? "#BEF264" : "none"} />{" "}
          {isSaved ? savedTag ?? "Saved" : "Save"}
        </button>
      </div>

      {/* Road Driving ETA Strip (OSRM / fallback) */}
      {activeCp.lat !== null && activeCp.lon !== null && (
        routeInfo ? (
          <div className="eta-strip num">
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 700, color: "var(--accent)" }}>
                <Car size={14} /> ~{routeInfo.durationMin} min drive · {formatDistance(routeInfo.distanceM)}
                <span style={{ fontSize: 10, fontWeight: 500, color: "var(--text-muted)" }}>
                  ({routeInfo.source === "osrm" ? "Road route" : "Est."})
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                From {routeOriginLabel ?? "destination"} · Expected at +{etaHorizon}h:{" "}
                <strong style={{ color: "var(--text)" }}>
                  {etaLots !== null ? `${etaLots} lots` : `${activeCp.lots_available ?? "—"} now`}
                </strong>
                {etaBand ? ` (${etaBand.available_lots_low}–${etaBand.available_lots_high})` : ""}
              </div>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="btn-secondary"
            style={{ fontSize: 12, padding: "7px 10px", justifyContent: "space-between" }}
            onClick={handleCheckMyEta}
            disabled={etaLoading}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <LocateFixed size={13} color="#BEF264" />
              {etaLoading ? "Calculating road driving ETA..." : "Check driving ETA & arrival forecast"}
            </span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Road route</span>
          </button>
        )
      )}

      <SpringCollapse open={tagMenuOpen && !isSaved} className="detail-save-labels">
        <div
          style={{
            background: "var(--bg)",
            border: "1px solid var(--border-strong)",
            borderRadius: "var(--radius-md)",
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>Save with label</div>
          <div className="preset-row">
            {SAVED_TAGS.map((tag) => (
              <button
                key={tag}
                type="button"
                className="area-chip"
                onClick={() => {
                  onSaveWithTag(tag);
                  setTagMenuOpen(false);
                }}
              >
                {tag}
              </button>
            ))}
          </div>
        </div>
      </SpringCollapse>

      {/* Confidence Verdict + 1-Tap Smart Backup */}
      {!isStuck && (
        <div className={`verdict-banner verdict-${verdict.level}`} role="status">
          <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
            {verdict.level === "safe" ? (
              <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            ) : (
              <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
            )}
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 12.5 }}>
                {verdict.label}
                <span style={{ fontWeight: 400, color: "var(--text-muted)", marginLeft: 6, fontSize: 11.5 }}>
                  (+{horizon}h verdict)
                </span>
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                {verdict.detail}
              </div>
            </div>
          </div>
          {(verdict.level === "risk" || verdict.level === "full") && smartBackup && (
            <button
              type="button"
              className="smart-backup-btn num"
              onClick={() => onSelectCarpark(smartBackup.carpark_number)}
            >
              <span>
                Smart Backup: <strong>{smartBackup.carpark_number}</strong> ·{" "}
                {Math.round(smartBackup.distance_m ?? 0)}m · {smartBackupLots ?? "—"} lots
              </span>
              <ArrowRight size={13} />
            </button>
          )}
        </div>
      )}

      {/* Official HDB Parking Fee Estimator */}
      <div className="detail-section">
        <div className="detail-section-title">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <Coins size={13} color="#BEF264" /> Estimated fee
            {vehicle === "Y" ? " · Motorcycle" : vehicle === "H" ? " · Heavy" : ""}
          </span>
          {feeDisplay.isFreeEntireStay && (
            <span className="pill pill-high">FREE (Sun/PH)</span>
          )}
        </div>
        <SlidingSegmentGroup
          activeKey={feeStay}
          tone="lime-soft"
          className="fee-duration-row"
          role="group"
          aria-label="Parking stay duration"
        >
          {(
            [
              ["1h", "1h"],
              ["2h", "2h"],
              ["3h", "3h"],
              ["overnight", "Overnight"],
            ] as const
          ).map(([val, label]) => (
            <SlidingSegmentButton
              key={val}
              slideKey={val}
              className={`fee-seg-btn ${feeStay === val ? "active" : ""}`}
              onClick={() => setFeeStay(val)}
            >
              {label}
            </SlidingSegmentButton>
          ))}
        </SlidingSegmentGroup>
        <div className="fee-card-top num">
          <div
            style={{
              fontSize: 22,
              fontWeight: 800,
              color: feeDisplay.isFreeEntireStay
                ? "var(--avail-high)"
                : feeDisplay.formatted === "Not allowed"
                ? "var(--avail-low)"
                : "var(--text)",
            }}
          >
            {feeDisplay.formatted}
          </div>
          <div style={{ fontSize: 11.5, color: "var(--text-muted)", textAlign: "right" }}>
            <div>{feeDisplay.rateHint}</div>
            {feeDisplay.freeRuleLabel && !feeDisplay.isFreeEntireStay && (
              <div style={{ fontSize: 10.5, color: "var(--text-subtle)", marginTop: 1 }}>
                {feeDisplay.freeRuleLabel}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Multi-Horizon Forecast (+1h / +2h / +3h) with P10-P90 Confidence Bands */}
      <div className="detail-section">
        <div className="detail-section-title">
          <span>Availability outlook</span>
          {forecastMeta?.is_expired && (
            <span className="pill pill-mod">
              <AlertTriangle size={11} /> Expired
            </span>
          )}
        </div>

        <div className="park-card-metrics num">
          <div className="mini-metric">
            <div className="mini-metric-label">Available now</div>
            <div style={{ fontSize: 22, fontWeight: 800, color: tierColor(curTier), marginTop: 2 }}>
              <AnimatedNumber value={activeCp.lots_available} />
              <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>
                {" "}
                / {activeCp.total_lots ?? "—"}
              </span>
            </div>
            <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {curRate !== null ? `${Math.round(curRate * 100)}% available` : "No observation"}
            </div>
            <div style={{ marginTop: 7 }}>
              <AvailabilityMeter ratio={curRate} color={tierColor(curTier)} label="Current availability" />
            </div>
          </div>

          <div
            className="mini-metric"
            style={{ borderColor: hasForecast ? "rgba(167, 139, 250, 0.4)" : "var(--border)" }}
          >
            <div className="mini-metric-label" style={{ color: "var(--forecast)" }}>
              Estimated in +{horizon}h
            </div>
            {hasForecast ? (
              <>
                <div
                  style={{ fontSize: 22, fontWeight: 800, color: tierColor(predTier), marginTop: 2 }}
                >
                  <AnimatedNumber value={predLots} />
                  <span style={{ fontSize: 12, fontWeight: 400, color: "var(--text-muted)" }}>
                    {" "}
                    lots
                  </span>
                </div>
                <div
                  style={{
                    fontSize: 11.5,
                    color: (delta ?? 0) >= 0 ? "var(--avail-high)" : "var(--avail-low)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 3,
                  }}
                >
                  {(delta ?? 0) >= 0 ? <TrendingUp size={12} /> : <TrendingDown size={12} />}
                  {Math.round(predRate! * 100)}% free (
                  {(delta ?? 0) >= 0 ? `+${delta}` : delta})
                </div>
                {predBand && (
                  <div style={{ fontSize: 10.5, color: "var(--text-muted)", marginTop: 2 }}>
                    80% band: {predBand.available_lots_low}–{predBand.available_lots_high} lots
                  </div>
                )}
                <div style={{ marginTop: 6 }}>
                  <AvailabilityMeter ratio={predRate} color={tierColor(predTier)} label="Forecast availability" />
                </div>
              </>
            ) : (
              <>
                <div style={{ fontSize: 15, fontWeight: 700, color: "var(--text-muted)", marginTop: 6 }}>
                  Forecast unavailable
                </div>
                <div style={{ fontSize: 11, color: "var(--text-subtle)", marginTop: 2 }}>
                  Insufficient 168h history for this car park
                </div>
              </>
            )}
          </div>
        </div>

        {/* +1h / +2h / +3h Selectable Trajectory Tiles */}
        {availableHorizons.length > 1 && (
          <SlidingSegmentGroup
            activeKey={String(horizon)}
            tone="violet-soft"
            className="horizon-strip num"
            role="group"
            aria-label="Forecast horizon selector"
          >
            {availableHorizons.map((h) => {
              const hf = horizonForecast(activeCp, h)!;
              const d = expectedDeltaFromNow(activeCp, h);
              const b = hf.confidence_band;
              return (
                <SlidingSegmentButton
                  key={h}
                  slideKey={String(h)}
                  className={`horizon-tile ${horizon === h ? "active" : ""}`}
                  onClick={() => onHorizonChange(h)}
                >
                  <div style={{ width: "100%" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10.5, color: "var(--forecast)", fontWeight: 700 }}>
                      <span>+{h}h</span>
                      <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>
                        {hf.target_slot_sgt ? hf.target_slot_sgt.slice(11, 16) : ""}
                      </span>
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 800, color: "var(--text)", marginTop: 2 }}>
                      {hf.estimated_available_lots}
                      {d !== null && (
                        <span
                          style={{
                            fontSize: 10.5,
                            fontWeight: 600,
                            marginLeft: 4,
                            color: d >= 0 ? "var(--avail-high)" : "var(--avail-low)",
                          }}
                        >
                          {d >= 0 ? `+${d}` : d}
                        </span>
                      )}
                    </div>
                    {b && (
                      <div style={{ fontSize: 10, color: "var(--text-muted)" }}>
                        {b.available_lots_low}–{b.available_lots_high} lots
                      </div>
                    )}
                  </div>
                </SlidingSegmentButton>
              );
            })}
          </SlidingSegmentGroup>
        )}

        <div
          style={{
            marginTop: 9,
            fontSize: 11,
            color: "var(--text-muted)",
            display: "flex",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 4,
          }}
          className="num"
        >
          <span>
            <Clock size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
            Updated {formatSgtShort(sourceTimeUtc)} · Target{" "}
            {formatSgtHour(activeHf?.target_slot_sgt || forecastMeta?.target_slot_sgt)}
          </span>
          {weather?.is_raining === 1 && (
            <span style={{ color: "var(--historical)" }}>Rain factored</span>
          )}
        </div>
      </div>

      {/* TreeSHAP Explainability Section ("Why This Outlook") */}
      {explanation && explanation.top_factors.length > 0 && (
        <div className="detail-section">
          <div className="detail-section-title">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Lightbulb size={13} color="#BEF264" /> Why this outlook
            </span>
          </div>
          <p style={{ fontSize: 12, color: "var(--text)", margin: "0 0 10px" }}>
            {explanation.summary}
          </p>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {explanation.top_factors.map((f) => {
              const absImpact = Math.abs(f.impact_pp);
              const barPct = Math.min(100, Math.max(8, (absImpact / 12) * 100));
              const isTighter = f.impact_pp > 0;
              return (
                <div key={f.feature} className="shap-row">
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11.5 }}>
                    <span style={{ color: "var(--text-muted)" }}>{f.label}</span>
                    <span
                      className="num"
                      style={{
                        fontWeight: 700,
                        color: isTighter ? "var(--avail-low)" : "var(--avail-high)",
                      }}
                    >
                      {f.impact_pp > 0 ? `+${f.impact_pp.toFixed(1)}` : f.impact_pp.toFixed(1)} pp occ
                    </span>
                  </div>
                  <div className="shap-bar-track">
                    <motion.div
                      className="shap-bar-fill"
                      initial={{ width: 0 }}
                      animate={{ width: `${barPct}%` }}
                      transition={SPRING_PANEL}
                      style={{
                        background: isTighter ? "var(--avail-low)" : "var(--avail-high)",
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Availability Trend + Multi-Horizon Confidence Band + Past Predicted-vs-Actual Chart */}
      <div className="detail-section">
        <div className="detail-section-title">
          <span>Availability trend</span>
          <SlidingSegmentGroup
            activeKey={String(historyHours)}
            tone="lime-soft"
            className="mini-segment"
            role="group"
            aria-label="History window"
          >
            {([12, 24, 48] as const).map((h) => (
              <SlidingSegmentButton
                key={h}
                slideKey={String(h)}
                className={`mini-seg-btn ${historyHours === h ? "active" : ""}`}
                onClick={() => setHistoryHours(h)}
              >
                {h}h
              </SlidingSegmentButton>
            ))}
          </SlidingSegmentGroup>
        </div>

        {forecastAcc && forecastAcc.paired_hours > 0 && forecastAcc.mae_lots !== null && (
          <div
            className="num"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              fontSize: 11,
              color: "var(--text-muted)",
              background: "var(--surface)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "5px 9px",
              marginBottom: 8,
            }}
          >
            <span>Recent {historyHours}h accuracy</span>
            <strong style={{ color: "var(--avail-high)" }}>
              &plusmn;{forecastAcc.mae_lots} lots avg error
            </strong>
          </div>
        )}

        {loading ? (
          <div className="pa-skeleton" style={{ height: 170 }} aria-label="Loading trend chart" />
        ) : chartData.length > 0 ? (
          <>
            <div style={{ width: "100%", height: 170 }}>
              <ResponsiveContainer>
                <ComposedChart data={chartData} margin={{ top: 6, right: 8, left: -22, bottom: 0 }}>
                  <CartesianGrid stroke="#243247" strokeDasharray="3 3" />
                  <XAxis dataKey="label" tick={{ fill: "#94A3B8", fontSize: 10 }} interval="preserveStartEnd" />
                  <YAxis domain={[0, 100]} tick={{ fill: "#94A3B8", fontSize: 10 }} unit="%" />
                  <Tooltip
                    contentStyle={{
                      background: "#0B1120",
                      border: "1px solid #344763",
                      borderRadius: 8,
                      fontSize: 12,
                    }}
                    formatter={(v: any, name: string) => {
                      if (name === "bandRange" && Array.isArray(v)) {
                        return [`${v[0]}% – ${v[1]}% free`, "80% Band (P10–P90)"];
                      }
                      if (v !== null && v !== undefined) {
                        const label =
                          name === "observedFreePct"
                            ? "Observed"
                            : name === "predictedPastFreePct"
                            ? "Predicted 1h earlier"
                            : "ML Forecast";
                        return [`${v}% free`, label];
                      }
                      return ["Missing gap", name];
                    }}
                  />
                  <Area
                    type="monotone"
                    dataKey="bandRange"
                    stroke="none"
                    fill="rgba(167, 139, 250, 0.22)"
                    isAnimationActive={false}
                  />
                  {hasPastPredictions && (
                    <Line
                      type="monotone"
                      dataKey="predictedPastFreePct"
                      stroke="#FBBF24"
                      strokeWidth={1.6}
                      strokeDasharray="3 3"
                      dot={false}
                      connectNulls={false}
                      isAnimationActive={false}
                    />
                  )}
                  <Line
                    type="monotone"
                    dataKey="observedFreePct"
                    stroke="#38BDF8"
                    strokeWidth={2}
                    dot={false}
                    connectNulls={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="forecastFreePct"
                    stroke="#A78BFA"
                    strokeWidth={2}
                    strokeDasharray="4 4"
                    dot={{ r: 3.5, fill: "#A78BFA" }}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: 6,
                fontSize: 11,
                color: "var(--text-muted)",
                marginTop: 6,
              }}
            >
              <span>
                <span className="pa-dot" style={{ background: "#38BDF8", marginRight: 4 }} />
                Observed &nbsp;
                {hasPastPredictions && (
                  <>
                    <span className="pa-dot" style={{ background: "#FBBF24", marginRight: 4 }} />
                    Predicted 1h ago &nbsp;
                  </>
                )}
                <span className="pa-dot" style={{ background: "#A78BFA", marginRight: 4 }} />
                +1h..+3h &amp; P10–P90
              </span>
              {history && history.missing_hours > 0 && (
                <span className="num">{history.missing_hours} gap(s) preserved</span>
              )}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
            Hourly history is unavailable for this car park.
          </div>
        )}
      </div>

      {/* HDB Parking Information */}
      <div className="detail-section">
        <div className="detail-section-title">Facility details</div>
        <div className="area-chips" style={{ gap: 6 }}>
          {activeCp.car_park_type && (
            <span className="pill">{formatFacilityLabel(activeCp.car_park_type)}</span>
          )}
          {activeCp.type_of_parking_system && (
            <span className="pill">{formatFacilityLabel(activeCp.type_of_parking_system)}</span>
          )}
          {activeCp.car_park_decks !== null && (
            <span className="pill num">{activeCp.car_park_decks} decks</span>
          )}
          {activeCp.gantry_height !== null && activeCp.gantry_height > 0 ? (
            <span className="pill num">Gantry {activeCp.gantry_height}m</span>
          ) : (
            <span className="pill">No height limit</span>
          )}
          {activeCp.night_parking && (
            <span className="pill">Night: {formatFacilityLabel(activeCp.night_parking)}</span>
          )}
          {activeCp.free_parking && (
            <span className="pill">Free: {formatFacilityLabel(activeCp.free_parking)}</span>
          )}
          {activeCp.short_term_parking && (
            <span className="pill">Short-term: {formatFacilityLabel(activeCp.short_term_parking)}</span>
          )}
          {activeCp.lots_by_type?.Y && (
            <span className="pill pill-high num">
              Bike: {activeCp.lots_by_type.Y.lots_available}/{activeCp.lots_by_type.Y.total_lots}
            </span>
          )}
          {activeCp.lots_by_type?.H && (
            <span className="pill pill-mod num">
              Heavy: {activeCp.lots_by_type.H.lots_available}/{activeCp.lots_by_type.H.total_lots}
            </span>
          )}
        </div>
      </div>

      {/* Nearby Alternatives */}
      <div className="detail-section">
        <div className="detail-section-title">
          <span>Nearby Alternatives (&le;1.2 km)</span>
          {alts?.excluded_constant_full_count ? (
            <span style={{ fontSize: 10, color: "var(--text-subtle)", fontWeight: 500, textTransform: "none" }}>
              {alts.excluded_constant_full_count} stuck excluded
            </span>
          ) : null}
        </div>
        {alts && alts.alternatives.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {alts.alternatives.map((alt) => {
              const altLots = forecastAvailableLots(alt, horizon) ?? alt.lots_available;
              return (
                <button
                  key={alt.carpark_number}
                  type="button"
                  className="park-card"
                  style={{ padding: "9px 10px", textAlign: "left" }}
                  onClick={() => onSelectCarpark(alt.carpark_number)}
                >
                  <div className="park-card-top">
                    <div style={{ minWidth: 0 }}>
                      <div className="num" style={{ fontWeight: 700, fontSize: 13 }}>
                        {alt.carpark_number}{" "}
                        <span style={{ fontWeight: 400, color: "var(--text-muted)", fontSize: 11.5 }}>
                          · {Math.round(alt.distance_m ?? 0)}m
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 11.5,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          maxWidth: 210,
                        }}
                      >
                        {alt.address ?? "—"}
                      </div>
                    </div>
                    <div style={{ textAlign: "right" }} className="num">
                      <div style={{ fontWeight: 700, color: "var(--avail-high)", fontSize: 13.5 }}>
                        {altLots ?? "—"} lots
                      </div>
                      <div style={{ fontSize: 10.5, color: "var(--forecast)" }}>
                        {forecastAvailableLots(alt, horizon) !== null ? `est. in +${horizon}h` : "now"}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        ) : (
          <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
            {loading ? "Finding alternatives..." : "No nearby HDB carparks within 1.2 km."}
          </div>
        )}
      </div>
    </motion.aside>
  );
}
