import { useId } from "react";

const BACK = "M18 12H33A8 8 0 0 1 41 20V27A8 8 0 0 1 33 35H22L13.2 42A2 2 0 0 1 10 40.4V20A8 8 0 0 1 18 12Z";
const FRONT = "M31 24H46A8 8 0 0 1 54 32V52.4A2 2 0 0 1 50.8 54L42 47H31A8 8 0 0 1 23 39V32A8 8 0 0 1 31 24Z";

export function Logo({ size = 32 }: { size?: number }) {
  const clipId = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <defs>
        <clipPath id={clipId}>
          <path d={BACK} />
        </clipPath>
      </defs>
      <rect width="64" height="64" rx="15" fill="#3447C4" />
      <g transform="translate(32 32) scale(1.08) translate(-32 -33.2)">
        <path d={BACK} fill="#FFFFFF" />
        <path d={FRONT} fill="#7F92FF" />
        <path d={FRONT} fill="#1F2C8C" clipPath={`url(#${clipId})`} />
      </g>
    </svg>
  );
}
