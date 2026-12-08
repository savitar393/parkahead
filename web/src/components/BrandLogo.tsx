interface Props {
  size?: number;
  className?: string;
}

/**
 * Official ParkAhead geometric emblem:
 * Dark navy squircle with electric-lime border & bold 'P', deck bars, and violet '>>' ahead chevrons.
 */
export function BrandLogo({ size = 34, className = "" }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 112 112"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect x="0" y="0" width="112" height="112" rx="26" fill="#0B1120" />
      <rect className="pa-logo-frame" x="5" y="5" width="102" height="102" rx="22" fill="none" stroke="#BEF264" strokeWidth="4" />
      <rect className="pa-logo-bar-1" x="20" y="76" width="26" height="6" rx="3" fill="#38BDF8" />
      <rect className="pa-logo-bar-2" x="20" y="86" width="42" height="6" rx="3" fill="#BEF264" />
      <path
        d="M30 24 H63 C77 24 86 33 86 46 C86 59 77 68 63 68 H44 V72 H30 V24 Z M44 37 V55 H61 C67 55 71 51.5 71 46 C71 40.5 67 37 61 37 H44 Z"
        fill="#BEF264"
        fillRule="evenodd"
      />
      <path
        className="pa-logo-chevron-1"
        d="M68 78 L80 86 L68 94"
        fill="none"
        stroke="#A78BFA"
        strokeWidth="5.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        className="pa-logo-chevron-2"
        d="M81 78 L93 86 L81 94"
        fill="none"
        stroke="#A78BFA"
        strokeWidth="5.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.7"
      />
    </svg>
  );
}
