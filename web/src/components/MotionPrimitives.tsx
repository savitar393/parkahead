import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";

export interface SlideRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function measureRelative(container: HTMLElement, target: HTMLElement): SlideRect {
  if (target.offsetParent === container) {
    return {
      x: target.offsetLeft,
      y: target.offsetTop,
      width: target.offsetWidth,
      height: target.offsetHeight,
    };
  }
  const cRect = container.getBoundingClientRect();
  const tRect = target.getBoundingClientRect();
  return {
    x: tRect.left - cRect.left + container.scrollLeft,
    y: tRect.top - cRect.top + container.scrollTop,
    width: tRect.width,
    height: tRect.height,
  };
}

function findSlideItem(container: HTMLElement, key: string | null): HTMLElement | null {
  if (key === null || key === "") return null;
  const items = container.querySelectorAll<HTMLElement>("[data-slide-key]");
  for (let i = 0; i < items.length; i += 1) {
    if (items[i].getAttribute("data-slide-key") === key) {
      return items[i];
    }
  }
  return null;
}

/**
 * Tracks the bounding geometry of the active `[data-slide-key]` child inside a
 * `position: relative` container. Snaps cleanly on first mount (no fly-in from 0,0)
 * and smoothly glides via GPU transforms on every subsequent change or resize.
 */
export function useSlidingIndicator<T extends HTMLElement = HTMLDivElement>(
  activeKey: string | null,
  depsKey = ""
) {
  const containerRef = useRef<T | null>(null);
  const [rect, setRect] = useState<SlideRect | null>(null);
  const [animate, setAnimate] = useState(false);
  const hasMeasuredRef = useRef(false);

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const target = findSlideItem(container, activeKey);
    if (!target) {
      setRect(null);
      return;
    }
    const next = measureRelative(container, target);
    if (next.width <= 0 || next.height <= 0) return;
    setRect((prev) => {
      if (
        prev &&
        Math.abs(prev.x - next.x) < 0.5 &&
        Math.abs(prev.y - next.y) < 0.5 &&
        Math.abs(prev.width - next.width) < 0.5 &&
        Math.abs(prev.height - next.height) < 0.5
      ) {
        return prev;
      }
      return next;
    });
    if (!hasMeasuredRef.current) {
      hasMeasuredRef.current = true;
      window.requestAnimationFrame(() => {
        setAnimate(true);
      });
    }
  }, [activeKey]);

  useLayoutEffect(() => {
    measure();
  }, [measure, depsKey]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const target = findSlideItem(container, activeKey);
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            measure();
          })
        : null;

    if (ro) {
      ro.observe(container);
      if (target) ro.observe(target);
    }

    window.addEventListener("resize", measure, { passive: true });
    let cancelled = false;
    if (document.fonts && typeof document.fonts.ready?.then === "function") {
      void document.fonts.ready.then(() => {
        if (!cancelled) measure();
      });
    }

    return () => {
      cancelled = true;
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [activeKey, depsKey, measure]);

  return { containerRef, rect, animate };
}

export type SlideTone = "lime" | "violet" | "lime-soft" | "violet-soft" | "surface";

interface SlidingSegmentGroupProps {
  activeKey: string | null;
  tone?: SlideTone;
  className?: string;
  role?: string;
  "aria-label"?: string;
  depsKey?: string;
  style?: CSSProperties;
  children: ReactNode;
}

/**
 * Drop-in segmented / tab bar wrapper with a fluid sliding pill highlight behind
 * whichever child carries `data-slide-key={activeKey}`.
 */
export function SlidingSegmentGroup({
  activeKey,
  tone = "lime",
  className = "segmented",
  role,
  "aria-label": ariaLabel,
  depsKey = "",
  style,
  children,
}: SlidingSegmentGroupProps) {
  const { containerRef, rect, animate } = useSlidingIndicator<HTMLDivElement>(activeKey, depsKey);

  return (
    <div
      ref={containerRef}
      className={`pa-slide-group ${className}`}
      role={role}
      aria-label={ariaLabel}
      style={style}
    >
      <span
        aria-hidden="true"
        className={`pa-slide-thumb pa-slide-thumb-${tone} ${animate ? "is-ready" : ""} ${
          rect ? "is-visible" : ""
        }`}
        style={
          rect
            ? {
                width: `${rect.width}px`,
                height: `${rect.height}px`,
                transform: `translate3d(${rect.x}px, ${rect.y}px, 0)`,
              }
            : undefined
        }
      />
      {children}
    </div>
  );
}

interface AnimatedNumberProps {
  value: number | null | undefined;
  decimals?: number;
  format?: (n: number) => string;
  fallback?: string;
  duration?: number;
  className?: string;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Smooth, cancellable cubic-out numeric transition for live KPIs & horizon switches.
 * Respects `prefers-reduced-motion` and snaps immediately when reduced motion is active.
 */
export function AnimatedNumber({
  value,
  decimals = 0,
  format,
  fallback = "—",
  duration = 320,
  className,
}: AnimatedNumberProps) {
  const [display, setDisplay] = useState<number | null>(
    value !== null && value !== undefined && Number.isFinite(value) ? value : null
  );
  const currentRef = useRef<number | null>(display);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    if (value === null || value === undefined || !Number.isFinite(value)) {
      currentRef.current = null;
      setDisplay(null);
      return;
    }

    const from = currentRef.current;
    if (from === null || from === value || prefersReducedMotion() || duration <= 0) {
      currentRef.current = value;
      setDisplay(value);
      return;
    }

    const start = performance.now();
    const diff = value - from;

    const tick = (now: number) => {
      const elapsed = now - start;
      const t = Math.min(1, elapsed / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const next = from + diff * eased;
      currentRef.current = next;
      setDisplay(next);
      if (t < 1) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        currentRef.current = value;
        setDisplay(value);
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [value, duration]);

  if (display === null) {
    return <span className={className}>{fallback}</span>;
  }

  const formatted = format
    ? format(display)
    : decimals > 0
      ? display.toFixed(decimals)
      : Math.round(display).toLocaleString();

  return <span className={className}>{formatted}</span>;
}

interface AvailabilityMeterProps {
  /** Normalized 0..1 ratio (free lots / total lots). */
  ratio: number | null;
  color: string;
  label?: string;
}

/**
 * GPU-accelerated precision availability bar (`scaleX`) for quick scannability.
 */
export function AvailabilityMeter({ ratio, color, label }: AvailabilityMeterProps) {
  const clamped = ratio === null || !Number.isFinite(ratio) ? 0 : Math.max(0, Math.min(1, ratio));
  return (
    <div
      className="pa-meter-track"
      role={label ? "meter" : undefined}
      aria-label={label}
      aria-valuemin={label ? 0 : undefined}
      aria-valuemax={label ? 100 : undefined}
      aria-valuenow={label ? Math.round(clamped * 100) : undefined}
    >
      <div
        className="pa-meter-fill"
        style={{
          transform: `scaleX(${ratio === null ? 0 : Math.max(0.03, clamped)})`,
          background: color,
        }}
      />
    </div>
  );
}
