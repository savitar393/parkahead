import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  AnimatePresence,
  LayoutGroup,
  animate,
  motion,
  useReducedMotion,
  type HTMLMotionProps,
  type Transition,
} from "framer-motion";

export const SPRING_INDICATOR: Transition = {
  type: "spring",
  stiffness: 460,
  damping: 33,
  mass: 0.78,
};

export const SPRING_HOVER: Transition = {
  type: "spring",
  stiffness: 520,
  damping: 38,
  mass: 0.65,
};

export const SPRING_PANEL: Transition = {
  type: "spring",
  stiffness: 360,
  damping: 32,
  mass: 0.85,
};

export const SPRING_POP: Transition = {
  type: "spring",
  stiffness: 500,
  damping: 28,
  mass: 0.7,
};

export type SlideTone = "lime" | "violet" | "lime-soft" | "violet-soft" | "surface";

interface SlidingGroupCtx {
  activeKey: string | null;
  tone: SlideTone;
  layoutId: string;
  thumbClassName: string;
}

const SlidingGroupContext = createContext<SlidingGroupCtx | null>(null);

interface SlidingSegmentGroupProps {
  activeKey: string | null;
  tone?: SlideTone;
  className?: string;
  thumbClassName?: string;
  role?: string;
  "aria-label"?: string;
  style?: CSSProperties;
  children: ReactNode;
}

/**
 * Framer Motion `LayoutGroup` container providing shared-element `layoutId`
 * spring physics to every `SlidingSegmentButton` inside it.
 */
export function SlidingSegmentGroup({
  activeKey,
  tone = "lime",
  className = "segmented",
  thumbClassName = "",
  role,
  "aria-label": ariaLabel,
  style,
  children,
}: SlidingSegmentGroupProps) {
  const uid = useId();
  const layoutId = `pa-slide-${uid}`;

  return (
    <LayoutGroup id={layoutId}>
      <SlidingGroupContext.Provider value={{ activeKey, tone, layoutId, thumbClassName }}>
        <div
          className={`pa-slide-group ${className}`}
          role={role}
          aria-label={ariaLabel}
          style={style}
        >
          {children}
        </div>
      </SlidingGroupContext.Provider>
    </LayoutGroup>
  );
}

interface SlidingSegmentButtonProps
  extends Omit<HTMLMotionProps<"button">, "children"> {
  slideKey: string;
  toneOverride?: SlideTone;
  children: ReactNode;
}

/**
 * Interactive tab/segment button that renders a Framer Motion `layoutId` spring
 * highlight pill behind its content whenever `slideKey === activeKey`.
 */
export function SlidingSegmentButton({
  slideKey,
  toneOverride,
  className = "",
  children,
  ...rest
}: SlidingSegmentButtonProps) {
  const ctx = useContext(SlidingGroupContext);
  const isActive = ctx !== null && ctx.activeKey === slideKey;
  const resolvedTone = toneOverride ?? ctx?.tone ?? "lime";

  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.97 }}
      transition={SPRING_POP}
      className={`pa-slide-btn ${className}`}
      {...rest}
    >
      {isActive && ctx && (
        <motion.span
          layoutId={ctx.layoutId}
          aria-hidden="true"
          className={`pa-fm-thumb pa-fm-thumb-${resolvedTone} ${ctx.thumbClassName}`}
          transition={SPRING_INDICATOR}
        />
      )}
      <span className="pa-slide-btn-content">{children}</span>
    </motion.button>
  );
}

interface SpringCollapseProps {
  open: boolean;
  children: ReactNode;
  className?: string;
}

/**
 * Smooth height + opacity Framer Motion collapsible drawer/accordion.
 */
export function SpringCollapse({ open, children, className }: SpringCollapseProps) {
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          className={className}
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{
            height: { type: "spring", stiffness: 380, damping: 34, mass: 0.85 },
            opacity: { duration: 0.18 },
          }}
          style={{ overflow: "hidden" }}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

interface AnimatedNumberProps {
  value: number | null | undefined;
  decimals?: number;
  format?: (n: number) => string;
  fallback?: string;
  className?: string;
}

/**
 * Spring-driven numeric rollup powered by Framer Motion's `animate()`.
 * Automatically snaps under `prefers-reduced-motion`.
 */
export function AnimatedNumber({
  value,
  decimals = 0,
  format,
  fallback = "—",
  className,
}: AnimatedNumberProps) {
  const reducedMotion = useReducedMotion();
  const [display, setDisplay] = useState<number | null>(
    value !== null && value !== undefined && Number.isFinite(value) ? value : null
  );
  const currentRef = useRef<number | null>(display);

  useEffect(() => {
    if (value === null || value === undefined || !Number.isFinite(value)) {
      currentRef.current = null;
      setDisplay(null);
      return;
    }

    const from = currentRef.current;
    if (from === null || from === value || reducedMotion) {
      currentRef.current = value;
      setDisplay(value);
      return;
    }

    const controls = animate(from, value, {
      type: "spring",
      stiffness: 240,
      damping: 28,
      mass: 0.7,
      onUpdate: (latest) => {
        currentRef.current = latest;
        setDisplay(latest);
      },
      onComplete: () => {
        currentRef.current = value;
        setDisplay(value);
      },
    });

    return () => {
      controls.stop();
    };
  }, [value, reducedMotion]);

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
 * GPU-composited spring availability bar (`scaleX`) for quick visual scanning.
 */
export function AvailabilityMeter({ ratio, color, label }: AvailabilityMeterProps) {
  const clamped = ratio === null || !Number.isFinite(ratio) ? 0 : Math.max(0, Math.min(1, ratio));
  const targetScale = ratio === null ? 0 : Math.max(0.03, clamped);

  return (
    <div
      className="pa-meter-track"
      role={label ? "meter" : undefined}
      aria-label={label}
      aria-valuemin={label ? 0 : undefined}
      aria-valuemax={label ? 100 : undefined}
      aria-valuenow={label ? Math.round(clamped * 100) : undefined}
    >
      <motion.div
        className="pa-meter-fill"
        initial={false}
        animate={{ scaleX: targetScale, backgroundColor: color }}
        transition={SPRING_PANEL}
      />
    </div>
  );
}
