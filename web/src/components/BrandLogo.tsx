interface Props {
  size?: number;
  className?: string;
}

/**
 * Custom geometric ParkAhead emblem:
 * Combines a crisp architectural parking lane/pin 'P' (electric lime)
 * with a forward-looking forecast arc & chevron (violet/sky) on midnight navy.
 */
export function BrandLogo({ size = 36, className = "" }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="pa-bg" x1="2" y1="2" x2="38" y2="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#162238" />
          <stop offset="100%" stopColor="#090F1D" />
        </linearGradient>
        <linearGradient id="pa-ring" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#BEF264" stopOpacity="0.85" />
          <stop offset="55%" stopColor="#38BDF8" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#A78BFA" stopOpacity="0.85" />
        </linearGradient>
        <linearGradient id="pa-arc" x1="18" y1="28" x2="34" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38BDF8" />
          <stop offset="100%" stopColor="#A78BFA" />
        </linearGradient>
      </defs>
      {/* Squircle emblem frame */}
      <rect x="1" y="1" width="38" height="38" rx="11" fill="url(#pa-bg)" stroke="url(#pa-ring)" strokeWidth="1.5" />
      {/* Subtle forecast radar arc sweeping forward */}
      <path
        d="M21 30C27.5 29 31.8 24.3 32.5 17.5"
        stroke="url(#pa-arc)"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeDasharray="2 3.2"
      />
      {/* Forward trajectory chevron ("Ahead") */}
      <path
        d="M28.4 13.6L33.2 13.2L32.8 18"
        stroke="#A78BFA"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Crisp geometric 'P' parking monogram */}
      <path
        d="M11.5 29.5V11.5H19.4C23.1 11.5 25.5 13.7 25.5 17.1C25.5 20.5 23.1 22.7 19.4 22.7H15.5V29.5H11.5ZM15.5 19.1H19.0C20.5 19.1 21.5 18.3 21.5 17.1C21.5 15.9 20.5 15.1 19.0 15.1H15.5V19.1Z"
        fill="#BEF264"
      />
      {/* Live availability indicator dot */}
      <circle cx="29.5" cy="28.5" r="2.3" fill="#4ADE80" />
    </svg>
  );
}
