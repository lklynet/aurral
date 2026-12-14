import TooltipButton from "../../components/TooltipButton.tsx";
import { useEffect, useId, useRef, useState } from "react";
import { parseResponse } from "hono/client";
import {
  useAudioQueue,
  useAudioConnect,
  useAudioOutput,
} from "../../contexts/audioQueueContext.ts";
import { useToast } from "../../contexts/ToastContext.tsx";
import { libraryRadioClient } from "../../utils/api/clients/libraryRadio.ts";
import { createShuffleSession } from "../../utils/smartShuffle.ts";

export function SmartShuffleButton({ disabled }: { disabled: boolean }) {
  const id = useId();
  const { playQueue, currentTrack } = useAudioQueue();
  const { isControllingRemote } = useAudioConnect();
  const { airplayWireless, selectedSinkId } = useAudioOutput();
  const { showInfo, showError } = useToast();
  const [waiting, setWaiting] = useState(false);
  const request = useRef<AbortController | null>(null);
  const unavailable = disabled || isControllingRemote || airplayWireless || Boolean(selectedSinkId);

  useEffect(
    () => () => {
      request.current?.abort();
    },
    [unavailable, currentTrack?.entryId],
  );

  async function start() {
    if (request.current) {
      request.current.abort();
      return;
    }
    const task = new AbortController();
    const { signal } = task;
    request.current = task;
    setWaiting(true);
    const api = libraryRadioClient["smart-shuffle"];
    try {
      const station = await parseResponse(api.$post(undefined, { init: { signal } }));
      if (signal.aborted) return;
      if (!station.links.length) {
        showInfo(
          station.remaining
            ? "Aurral is still finding tracks that mix well. Try again later."
            : "Couldn't find enough matching tracks for Smart Shuffle yet.",
        );
        return;
      }
      const session = createShuffleSession(station);
      playQueue(session.take(4), { source: session.source, session });
    } catch {
      if (!signal.aborted) showError("Couldn't start Smart Shuffle.");
    } finally {
      request.current = null;
      setWaiting(false);
    }
  }

  let title = waiting ? "Cancel Smart Shuffle" : "Play an endless beat-matched mix";
  if (unavailable && !disabled) title = "Switch to local playback to use Smart Shuffle";
  return (
    <TooltipButton
      className="native-library-page-play smart-shuffle"
      onClick={start}
      disabled={unavailable}
      title={title}
      aria-label={waiting ? "Cancel Smart Shuffle" : "Smart Shuffle"}
    >
      <svg viewBox="0 0 28 28" aria-hidden="true">
        <defs>
          <linearGradient id={id} x1="0%" y1="90%" x2="100%" y2="15%">
            <stop stopColor="#50f2ff" />
            <stop offset=".27" stopColor="#5db3ff" />
            <stop offset=".6" stopColor="#a68dff" />
            <stop offset=".84" stopColor="#fc9bf3" />
            <stop offset="1" stopColor="#ffeaaa" />
          </linearGradient>
        </defs>
        <path
          d="M3 8h2.6q2.3 0 3.6 2l.6.9 M3 21h2.6q2.3 0 3.6-2l6-9q1.3-2 3.6-2H24m-3.5-3.5L24 8l-3.5 3.5M14.5 18l.7 1q1.3 2 3.6 2H24m-3.5-3.5L24 21l-3.5 3.5"
          stroke={`url(#${id})`}
          strokeWidth="2.35"
          fill="none"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M12.1 0Q12.7 4 16.2 4.2Q12.8 4.6 12.1 8.5Q11.5 4.6 8 4.2Q11.5 3.8 12.1 0"
          fill="#ffd3f4"
        />
        <path
          d="M3.9 12Q4.4 14.6 7 15Q4.4 15.4 3.9 18Q3.4 15.4 .8 15Q3.4 14.6 3.9 12"
          fill="#8aeaff"
        />
      </svg>
      {waiting ? "Finding mixes…" : "Smart Shuffle"}
    </TooltipButton>
  );
}
