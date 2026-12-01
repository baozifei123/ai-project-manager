export function BrandLogo({
  className = "h-7 w-7",
}: {
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 512 512"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <linearGradient
          id="pmOrbitBg"
          x1="40"
          y1="24"
          x2="468"
          y2="488"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#172033" />
          <stop offset="55%" stopColor="#0B1120" />
          <stop offset="100%" stopColor="#050811" />
        </linearGradient>
        <radialGradient
          id="pmOrbitGlow"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(348 162) rotate(90) scale(152 152)"
        >
          <stop offset="0%" stopColor="#F59E0B" stopOpacity="0.36" />
          <stop offset="100%" stopColor="#F59E0B" stopOpacity="0" />
        </radialGradient>
        <linearGradient
          id="pmOrbitRing"
          x1="124"
          y1="124"
          x2="388"
          y2="388"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#F8FAFC" />
          <stop offset="65%" stopColor="#94A3B8" />
          <stop offset="100%" stopColor="#475569" />
        </linearGradient>
        <linearGradient
          id="pmOrbitBeacon"
          x1="316"
          y1="126"
          x2="378"
          y2="192"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FEF08A" />
          <stop offset="52%" stopColor="#F59E0B" />
          <stop offset="100%" stopColor="#D97706" />
        </linearGradient>
      </defs>

      <rect x="12" y="12" width="488" height="488" rx="116" fill="url(#pmOrbitBg)" />
      <rect x="12" y="12" width="488" height="488" rx="116" fill="url(#pmOrbitGlow)" />
      <rect
        x="15"
        y="15"
        width="482"
        height="482"
        rx="113"
        stroke="#FFFFFF"
        strokeOpacity="0.14"
        strokeWidth="6"
      />
      <path
        d="M 304 128 A 136 136 0 1 0 384 210"
        stroke="url(#pmOrbitRing)"
        strokeWidth="36"
        strokeLinecap="round"
      />
      <path d="M256 200 L312 256 L256 312 L200 256 Z" fill="#F8FAFC" />
      <circle cx="348" cy="162" r="34" fill="url(#pmOrbitBeacon)" />
    </svg>
  );
}

/** Frameless emblem glyph (no square icon box) for sleek floating dock widgets */
export function BrandGlyph({
  className = "h-5 w-5",
}: {
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M 14.8 4.4 A 8 8 0 1 0 19.6 9.2"
        stroke="#F8FAFC"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path d="M12 8.7 L15.3 12 L12 15.3 L8.7 12 Z" fill="#E2E8F0" />
      <circle cx="17.6" cy="6.4" r="2.1" fill="#F59E0B" />
    </svg>
  );
}
