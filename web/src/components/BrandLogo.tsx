interface Props {
  size?: number;
  className?: string;
}

/**
 * Clean flat geometric ParkAhead monogram ("P" + forward arrow "→") with zero effects.
 */
export function BrandLogo({ size = 34, className = "" }: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <rect x="1" y="1" width="34" height="34" rx="9" fill="#111C31" stroke="#2D3E59" strokeWidth="1.5" />
      <path
        d="M10.5 26.8V10.2H17.6C20.5 10.2 22.5 12.1 22.5 14.7C22.5 17.3 20.5 19.2 17.6 19.2H10.5"
        stroke="#BEF264"
        strokeWidth="3.1"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M16.5 24.4H26.4M23.2 21.2L26.6 24.4L23.2 27.6"
        stroke="#A78BFA"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
