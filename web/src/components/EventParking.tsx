import { useState, type FormEvent } from "react";
import { ArrowLeft, CalendarDays, Car, Copy, MessageCircle } from "lucide-react";
import type { CarparkItem, ForecastMeta } from "../api";
import { eventHash, eventInstant, eventWindow, readEvent, type ParkingEvent } from "../utils/event";
import { findHdbBlock } from "../utils/hdbBlock";
import { VisitPlan } from "./VisitPlan";

function formatEventTime(ms: number): string {
  return new Intl.DateTimeFormat("en-SG", {
    timeZone: "Asia/Singapore", dateStyle: "medium", timeStyle: "short",
  }).format(ms) + " SGT";
}

function EventForm() {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const invitation: ParkingEvent = {
      title: String(data.get("title") ?? "").trim(), postal: String(data.get("postal") ?? "").trim(),
      arrival: String(data.get("arrival") ?? ""), cars: Number(data.get("cars")),
    };
    const hash = eventHash(invitation);
    if (!readEvent(hash) || !(eventInstant(invitation.arrival) > Date.now())) {
      setError("Choose a future arrival time in Singapore and enter a valid postal code and number of cars.");
      return;
    }
    setChecking(true);
    setError("");
    try {
      const block = await findHdbBlock(invitation.postal);
      if (!form.isConnected) return;
      if (!block) setError("No HDB block found for that postal code. Check the venue address.");
      else window.location.hash = hash;
    } catch {
      if (form.isConnected) setError("Could not check the HDB postal code. Please try again.");
    } finally {
      if (form.isConnected) setChecking(false);
    }
  }

  return (
    <>
      <h1>Plan parking for an event</h1>
      <p className="event-intro">Give guests one link to the meeting block, parking for your group, and public transport directions.</p>
      <form onSubmit={create}>
        <fieldset disabled={checking} className="event-fields">
          <label>Event name (optional)
            <input name="title" maxLength={100} placeholder="e.g. Bedok community breakfast" />
          </label>
          <label>HDB postal code
            <input name="postal" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="460218" required />
          </label>
          <label>Arrival in Singapore (SGT)
            <input name="arrival" type="datetime-local" required />
          </label>
          <label>Cars expected
            <input name="cars" type="number" min="1" max="999" step="1" defaultValue="1" required />
          </label>
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="btn-primary">{checking ? "Checking block…" : "Create event link"}</button>
        </fieldset>
      </form>
    </>
  );
}

interface Props {
  hash: string;
  carparks: CarparkItem[];
  forecastMeta: ForecastMeta | null;
  loading: boolean;
}

function Invitation({ event, carparks, forecastMeta, loading }: Omit<Props, "hash"> & { event: ParkingEvent }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "manual">("idle");
  const now = Date.now();
  const arrival = eventInstant(event.arrival);
  const slot = eventWindow(arrival, forecastMeta, now);
  const title = event.title || "Event parking";
  const link = new URL(eventHash(event), window.location.href).href;
  const shareText = `${title} · ${formatEventTime(arrival)}\nParking and directions: ${link}`;
  let waitingMessage: string | undefined;
  if (slot.kind === "early") {
    waitingMessage = `Parking forecasts cover the next three hours. Open this link again from ${formatEventTime(arrival - 3 * 3600_000)} for arrival estimates.`;
  } else if (slot.kind === "unavailable") {
    waitingMessage = loading && !forecastMeta ? "Checking the available forecast times…" :
      "There is currently no forecast close enough to the scheduled arrival. Check this link again before setting off.";
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied("copied");
    } catch {
      setCopied("manual");
    }
  }

  return (
    <>
      <h1>{title}</h1>
      <div className="event-summary">
        <span><CalendarDays size={17} />{formatEventTime(arrival)}</span>
        <span><Car size={17} />{event.cars} {event.cars === 1 ? "car" : "cars"} expected</span>
      </div>
      {slot.kind === "past" && <p>The scheduled arrival has passed. Showing live parking for guests arriving now.</p>}
      {slot.kind === "live" && <p>The group is due within 15 minutes. Showing live parking.</p>}
      <VisitPlan postal={event.postal} carparks={carparks} loading={loading}
        mode={slot.kind === "forecast" ? "forecast" : "now"} horizon={slot.kind === "forecast" ? slot.horizon : 1}
        targetTime={slot.kind === "forecast" ? slot.target : null} waitingMessage={waitingMessage}
        group={{ cars: event.cars, arrival: Math.max(arrival, now) }} />
      <div className="event-share">
        <button type="button" className="btn-secondary" onClick={copyLink}>
          <Copy size={15} />{copied === "copied" ? "Link copied" : "Copy event link"}
        </button>
        <a className="btn-primary" href={`https://wa.me/?text=${encodeURIComponent(shareText)}`} target="_blank" rel="noreferrer">
          <MessageCircle size={16} /> Share on WhatsApp
        </a>
      </div>
      {copied === "manual" && <label className="event-manual-link">Select and copy this event link
        <input readOnly value={link} onFocus={e => e.target.select()} />
      </label>}
      <a className="event-link" href="#event">Plan another event</a>
    </>
  );
}

export function EventParking({ hash, ...data }: Props) {
  const event = readEvent(hash);
  return (
    <main className="event-page">
      <a className="event-back" href="#"><ArrowLeft size={15} /> ParkAhead home</a>
      <section className="event-panel">
        {hash === "#event" ? <EventForm /> : event ? <Invitation key={hash} event={event} {...data} /> : (
          <><h1>Incomplete event link</h1><p>Ask the organiser to resend the invitation or <a className="event-link" href="#event">create an event link</a>.</p></>
        )}
      </section>
    </main>
  );
}
