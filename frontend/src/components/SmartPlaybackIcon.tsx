import { useId } from "react";

export const smartPlaybackColors = [
  [0, "#45f4c3"],
  [0.27, "#47d2ff"],
  [0.5, "#9782ff"],
  [0.74, "#ff7fd2"],
  [1, "#ffc267"],
] as const;

const paths = {
  shuffle:
    "M3 6h2.4q2.2 0 3.6 2.1l.4.6M3 18h2.4q2.2 0 3.6-2.1l5-7.8Q15.4 6 17.6 6H21m-3-3 3 3-3 3m-4.4 6.3.4.6q1.4 2.1 3.6 2.1H21m-3-3 3 3-3 3",
  repeat:
    "M12 12C10.1 9.25 8.65 7 6.1 7 3.4 7 1.8 9.3 1.8 12s1.6 5 4.3 5c2.55 0 4-2.25 5.9-5s3.35-5 5.9-5c2.7 0 4.3 2.3 4.3 5s-1.6 5-4.3 5c-2.55 0-4-2.25-5.9-5Z",
};

export function SmartPlaybackIcon({
  mode,
  ready = false,
  className,
}: {
  mode: keyof typeof paths;
  ready?: boolean;
  className?: string;
}) {
  const id = useId();
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="none">
      <defs>
        <linearGradient id={`${id}-color`}>
          {smartPlaybackColors.map(([offset, color]) => (
            <stop key={offset} offset={offset} stopColor={color} />
          ))}
        </linearGradient>
        <path
          id={`${id}-path`}
          d={paths[mode]}
          strokeWidth="2.85"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </defs>
      <use href={`#${id}-path`} stroke={`url(#${id}-color)`} />
      {ready && (
        <>
          <defs>
            <linearGradient id={`${id}-shine`} gradientTransform="rotate(14 .5 .5)">
              <stop stopColor="white" stopOpacity="0" />
              <stop offset=".5" stopColor="white" />
              <stop offset="1" stopColor="white" stopOpacity="0" />
            </linearGradient>
            <mask id={`${id}-mask`} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
              <use href={`#${id}-path`} stroke="white" />
            </mask>
          </defs>
          <g mask={`url(#${id}-mask)`}>
            <rect
              className="smart-playback-shine"
              width="12"
              height="24"
              fill={`url(#${id}-shine)`}
            />
          </g>
        </>
      )}
    </svg>
  );
}
