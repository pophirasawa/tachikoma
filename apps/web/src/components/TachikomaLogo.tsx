export function TachikomaLogo({
  size = 32,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-label="Tachikoma Emblem"
    >
      <defs>
        <linearGradient id="tachi-body" x1="12" y1="8" x2="54" y2="52" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3B82F6" />
          <stop offset="1" stopColor="#1D4ED8" />
        </linearGradient>
        <linearGradient id="tachi-pod" x1="20" y1="6" x2="44" y2="30" gradientUnits="userSpaceOnUse">
          <stop stopColor="#60A5FA" />
          <stop offset="1" stopColor="#2563EB" />
        </linearGradient>
      </defs>
      {/* Articulated spider legs */}
      <path
        d="M17 34 L7 40 L5 52 M47 34 L57 40 L59 52 M22 40 L14 49 L14 58 M42 40 L50 49 L50 58"
        stroke="#60A5FA"
        strokeWidth="3.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Rear think-tank pod */}
      <ellipse cx="32" cy="18" rx="14" ry="11" fill="url(#tachi-pod)" stroke="#93C5FD" strokeWidth="1.5" />
      {/* Front chassis */}
      <rect x="14" y="24" width="36" height="19" rx="9.5" fill="url(#tachi-body)" stroke="#93C5FD" strokeWidth="1.5" />
      {/* Tachikoma triple optical sensors */}
      <circle cx="23" cy="33.5" r="3.4" fill="#0B1220" stroke="#67E8F9" strokeWidth="1.6" />
      <circle cx="32" cy="31" r="4" fill="#0B1220" stroke="#22D3EE" strokeWidth="1.8" />
      <circle cx="41" cy="33.5" r="3.4" fill="#0B1220" stroke="#67E8F9" strokeWidth="1.6" />
      {/* Glowing optical cores */}
      <circle cx="23" cy="33.5" r="1.3" fill="#67E8F9" />
      <circle cx="32" cy="31" r="1.6" fill="#22D3EE" />
      <circle cx="41" cy="33.5" r="1.3" fill="#67E8F9" />
      {/* Foot joints */}
      <circle cx="5" cy="52" r="2.2" fill="#22D3EE" />
      <circle cx="59" cy="52" r="2.2" fill="#22D3EE" />
      <circle cx="14" cy="58" r="2.2" fill="#3B82F6" />
      <circle cx="50" cy="58" r="2.2" fill="#3B82F6" />
    </svg>
  );
}
