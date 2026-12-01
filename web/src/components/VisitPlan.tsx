import { useEffect, useState } from "react";
import { Footprints, Navigation } from "lucide-react";
import type { CarparkItem, ForecastHorizon } from "../api";
import { findHdbBlock } from "../utils/hdbBlock";
import { estimateHdbFee } from "../utils/fees";
import {
  VISIT_RADIUS_M, forecastAvailableLots, formatDistance, formatSgtShort, googleMapsDirectionsUrl,
  parkingConfidenceVerdict, planVisit, type DestinationAnchor,
} from "../utils/parking";

type Lookup = { status: "loading" | "missing" | "failed" } | { status: "found"; block: DestinationAnchor };

interface Props {
  postal: string;
  carparks: CarparkItem[];
  loading: boolean;
  mode: "now" | "forecast";
  horizon: ForecastHorizon;
  targetTime: string | null;
  onUseLive?: () => void;
  group?: { cars: number; arrival: number };
  waitingMessage?: string;
}

export function VisitPlan({ postal, carparks, loading, mode, horizon, targetTime, onUseLive, group, waitingMessage }: Props) {
  const [lookup, setLookup] = useState<Lookup>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    findHdbBlock(postal).then(block => {
      if (active) setLookup(block ? { status: "found", block } : { status: "missing" });
    }).catch(() => {
      if (active) setLookup({ status: "failed" });
    });
    return () => { active = false; };
  }, [postal, attempt]);

  if (lookup.status === "failed") {
    return <div role="status">Could not load the HDB building directory.{" "}
      <button type="button" className="btn-secondary" onClick={() => {
        setLookup({ status: "loading" });
        setAttempt((value) => value + 1);
      }}>Retry lookup</button>
    </div>;
  }
  if (lookup.status === "missing") {
    return <p role="status">No HDB block found for {postal}. Check the postal code or search for a nearby street.</p>;
  }
  if (lookup.status !== "found") return <p role="status">Looking up {postal}…</p>;

  const { block } = lookup;
  const now = Date.now();
  const parsedTarget = targetTime ? Date.parse(targetTime) : NaN;
  const arrivalMs = group?.arrival ?? (mode === "forecast" && Number.isFinite(parsedTarget) ? parsedTarget : now);
  const choices = waitingMessage ? [] : planVisit(carparks, block, mode, horizon, targetTime, now, group);
  const expired = mode === "forecast" && !(Date.parse(targetTime ?? "") > now);
  return (
    <section className="visit-plan" aria-label="Visit parking plan" aria-live="polite">
      <header>
        <h2>Parking for {block.label} · {postal}</h2>
        {!waitingMessage && <p>{mode === "now" ? "Latest availability" : `Arrival forecast · ${formatSgtShort(targetTime)}`}</p>}
      </header>
      {waitingMessage ? <p>{waitingMessage}</p> : carparks.length === 0 ? (
        <p>{loading ? "Loading parking availability…" : "Parking data is unavailable. Try again after the next update."}</p>
      ) : choices.length === 0 ? (
        <div>
          <p>{expired ? "A current forecast is unavailable for this arrival time." :
            `No visitor car park within ${VISIT_RADIUS_M} m has ${mode === "now" ? "recently reported" : "forecast"} ${group && group.cars > 1 ? `enough spaces for ${group.cars} cars` : "free lots"} for this time.`}</p>
          {mode === "forecast" && onUseLive && <button className="btn-secondary" type="button" onClick={onUseLive}>Check live availability</button>}
        </div>
      ) : (
        <>
          <div className="visit-options">
            {choices.map(({ carpark, distanceM }, idx) => {
              const { lat, lon, carpark_number: id } = carpark;
              const lots = mode === "forecast" ? forecastAvailableLots(carpark, horizon) : carpark.lots_available;
              const verdict = parkingConfidenceVerdict(carpark, horizon, mode);
              const fee2h = estimateHdbFee(carpark, arrivalMs, 120);
              const walk = `https://www.google.com/maps/dir/?api=1&origin=${lat},${lon}&destination=${block.lat},${block.lon}&travelmode=walking`;
              return (
                <article className="visit-option" key={id}>
                  <h3>{idx === 0 ? "First choice" : "Backup"} · {id}</h3>
                  <strong>{carpark.address || id}</strong>
                  <div className="visit-meta-pills">
                    <span
                      className={`pill ${
                        verdict.level === "safe"
                          ? "pill-high"
                          : verdict.level === "risk" || verdict.level === "caution"
                          ? "pill-mod"
                          : verdict.level === "full"
                          ? "pill-low"
                          : ""
                      }`}
                      title={verdict.detail}
                    >
                      {verdict.label}
                    </span>
                    <span
                      className={`pill num ${fee2h.isFreeEntireStay ? "pill-high" : ""}`}
                      title={fee2h.rateHint}
                    >
                      {fee2h.isFreeEntireStay ? "FREE for 2h (Sun/PH)" : `Est. 2h: ${fee2h.formatted}`}
                    </span>
                  </div>
                  <p><b>{lots}</b> {mode === "forecast" ? "lots forecast" : "lots reported"} · {formatDistance(distanceM)} straight-line distance</p>
                  <p>Visitor parking · {carpark.short_term_parking?.toLowerCase()}</p>
                  <div className="visit-directions">
                    <a href={googleMapsDirectionsUrl(lat!, lon!) + "&travelmode=driving"} target="_blank" rel="noreferrer" aria-label={`Drive to ${id}`}><Navigation size={14} /> Drive here</a>
                    <a href={walk} target="_blank" rel="noreferrer" aria-label={`Walking route from ${id} to ${block.label}`}><Footprints size={14} /> Walk to block</a>
                  </div>
                </article>
              );
            })}
          </div>
          {choices.length === 1 && <p>No second visitor car park qualifies within {VISIT_RADIUS_M} m.</p>}
        </>
      )}
      {group && <p><a className="event-link" href={googleMapsDirectionsUrl(block.lat, block.lon) + "&travelmode=transit"}
        target="_blank" rel="noreferrer">Public transport to {block.label}</a></p>}
      <small>Block locations from <a href="https://data.gov.sg/datasets/d_16b157c52ed637edd6ba1232e026258d/view"
        target="_blank" rel="noreferrer">HDB Existing Building</a> · <a href="https://data.gov.sg/open-data-licence"
        target="_blank" rel="noreferrer">Singapore Open Data Licence</a></small>
    </section>
  );
}
