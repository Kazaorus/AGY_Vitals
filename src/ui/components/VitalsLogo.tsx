export interface VitalsLogoProps {
  size?: number;
  className?: string;
}

/**
 * Inline optical double-ring + 4-point ECG pulse logo bound to host theme CSS variables.
 * Shares exact viewBox="0 0 128 128" geometry with plugin/assets/logo.svg.
 */
export function VitalsLogo({ size = 24, className }: VitalsLogoProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 128 128"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <circle
        cx="64"
        cy="64"
        r="46"
        stroke="var(--color-accent)"
        strokeOpacity="0.32"
        strokeWidth="6"
      />
      <path
        d="M64 18 A46 46 0 0 1 110 64"
        stroke="var(--color-accent)"
        strokeWidth="6"
        strokeLinecap="round"
      />
      <path
        d="M26 64 L44 64 L54 36 L68 92 L80 54 L88 64 L102 64"
        stroke="var(--color-status-ok)"
        strokeWidth="8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
