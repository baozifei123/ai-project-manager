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
          id="pmLogoBg"
          x1="48"
          y1="32"
          x2="464"
          y2="480"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#0EA5E9" />
          <stop offset="48%" stopColor="#2563EB" />
          <stop offset="100%" stopColor="#1E1B4B" />
        </linearGradient>
        <radialGradient
          id="pmLogoGlow"
          cx="0"
          cy="0"
          r="1"
          gradientUnits="userSpaceOnUse"
          gradientTransform="translate(150 100) rotate(42) scale(320 260)"
        >
          <stop offset="0%" stopColor="#7DD3FC" stopOpacity="0.45" />
          <stop offset="100%" stopColor="#38BDF8" stopOpacity="0" />
        </radialGradient>
        <linearGradient
          id="pmLogoFront"
          x1="150"
          y1="184"
          x2="378"
          y2="384"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#E0F2FE" />
        </linearGradient>
        <linearGradient
          id="pmLogoBack"
          x1="106"
          y1="120"
          x2="326"
          y2="288"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#BAE6FD" stopOpacity="0.16" />
        </linearGradient>
        <linearGradient
          id="pmLogoBar1"
          x1="228"
          y1="248"
          x2="346"
          y2="248"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#0284C7" />
          <stop offset="100%" stopColor="#2563EB" />
        </linearGradient>
        <linearGradient
          id="pmLogoBar2"
          x1="228"
          y1="316"
          x2="312"
          y2="316"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#6366F1" />
          <stop offset="100%" stopColor="#818CF8" />
        </linearGradient>
      </defs>

      <rect x="12" y="12" width="488" height="488" rx="116" fill="url(#pmLogoBg)" />
      <rect x="12" y="12" width="488" height="488" rx="116" fill="url(#pmLogoGlow)" />
      <rect
        x="15"
        y="15"
        width="482"
        height="482"
        rx="113"
        stroke="#FFFFFF"
        strokeOpacity="0.22"
        strokeWidth="6"
      />

      <rect
        x="100"
        y="120"
        width="232"
        height="168"
        rx="32"
        fill="url(#pmLogoBack)"
        stroke="#FFFFFF"
        strokeOpacity="0.34"
        strokeWidth="4"
      />
      <rect
        x="134"
        y="154"
        width="96"
        height="20"
        rx="10"
        fill="#FFFFFF"
        fillOpacity="0.58"
      />

      <rect x="146" y="184" width="238" height="202" rx="36" fill="url(#pmLogoFront)" />
      <circle cx="196" cy="248" r="18" fill="#10B981" />
      <rect x="230" y="232" width="118" height="32" rx="16" fill="url(#pmLogoBar1)" />
      <circle cx="196" cy="318" r="18" fill="#38BDF8" />
      <rect x="230" y="302" width="84" height="32" rx="16" fill="url(#pmLogoBar2)" />

      <path
        d="M368 78 C371 114 381 124 418 128 C381 132 371 142 368 178 C365 142 355 132 318 128 C355 124 365 114 368 78 Z"
        fill="#FFFFFF"
      />
    </svg>
  );
}
