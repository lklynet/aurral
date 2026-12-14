import { useId } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import type { RepeatMode } from "../utils/audioQueue.ts";
import { Repeat, Repeat1 } from "./icons.tsx";

export const repeatLabels = {
  off: "Enable repeat",
  all: "Repeat all tracks",
  one: "Repeat one track",
  smart: "Smart repeat",
} satisfies Record<RepeatMode, string>;

const icons = { off: Repeat, all: Repeat, one: Repeat1 };
const loop =
  "M12 12C10.1 9.25 8.65 7 6.1 7 3.4 7 1.8 9.3 1.8 12s1.6 5 4.3 5c2.55 0 4-2.25 5.9-5s3.35-5 5.9-5c2.7 0 4.3 2.3 4.3 5s-1.6 5-4.3 5c-2.55 0-4-2.25-5.9-5Z";
const star =
  "M0 -1C.17 -.24 .24 -.17 1 0C.24 .17 .17 .24 0 1C-.17 .24 -.24 .17 -1 0C-.24 -.17 -.17 -.24 0 -1Z";

function SmartRepeatIcon({ className }: { className?: string }) {
  const id = useId();
  const { smartRepeatReady } = useAudioQueue();
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      overflow="visible"
      aria-hidden="true"
      fill="none"
    >
      <defs>
        <linearGradient id={`${id}-opal`}>
          <stop stopColor="#50f2ff" />
          <stop offset=".27" stopColor="#5db3ff" />
          <stop offset=".5" stopColor="#a68dff" />
          <stop offset=".74" stopColor="#fc9bf3" />
          <stop offset="1" stopColor="#ffeaaa" />
        </linearGradient>
        <filter id={`${id}-glow`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.1" />
        </filter>
        <linearGradient id={`${id}-shine`} gradientTransform="rotate(14 .5 .5)">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset=".5" stopColor="white" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
        <mask id={`${id}-mask`} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <path d={loop} stroke="white" strokeWidth="2.5" fill="none" />
        </mask>
      </defs>
      <g transform="rotate(-9 12 12)">
        <path d={loop} stroke={`url(#${id}-opal)`} strokeWidth="2.5" fill="none" />
        <g mask={`url(#${id}-mask)`}>
          <rect
            className={smartRepeatReady ? "repeat-shine is-ready" : "repeat-shine"}
            width="12"
            height="24"
            fill={`url(#${id}-shine)`}
          />
        </g>
      </g>
      <g filter={`url(#${id}-glow)`} opacity=".8">
        <circle cx="21.4" cy="5" r="3" fill="#ffc65a" />
        <circle cx="3" cy="18" r="2" fill="#58fff9" />
      </g>
      <path d={star} transform="translate(21.4 5) scale(4.6 5.29)" fill="#fff2ab" />
      <path d={star} transform="translate(15.6 1.7) scale(2.1 2.415)" fill="#ffa1eb" />
      <path d={star} transform="translate(3 18) scale(3.4 3.91)" fill="#adffff" />
      <circle cx="24.6" cy="11.6" r="1.05" fill="#ffc177" />
    </svg>
  );
}

export function RepeatIcon({ mode, className }: { mode: RepeatMode; className?: string }) {
  if (mode === "smart") return <SmartRepeatIcon className={className} />;
  const Icon = icons[mode];
  return <Icon className={className} aria-hidden="true" />;
}
