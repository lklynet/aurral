import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { AlertCircle, Mic } from "./icons";
import StatePanel from "./StatePanel";
import { useAudioQueue, useAudioQueueActions } from "../contexts/audioQueueContext";
import { queryKeys } from "../queryClient";
import { lyricsClient } from "../utils/api/clients/lyrics";
import { groupLyricLines, isDuetLyrics, type LyricWord } from "../utils/lyricsGroups.ts";

const TICK_MS = 100;
const MANUAL_SCROLL_HOLD_MS = 3000;

type PlayerTrack = NonNullable<ReturnType<typeof useAudioQueue>["currentTrack"]>;

function lyricsLookup(track: PlayerTrack) {
  const hasLibraryFile = track.libraryAlbumId != null && track.libraryTrackId != null;
  return {
    artist: track.artist || "",
    title: track.title || "",
    ...(track.album && { album: track.album }),
    ...(track.durationMs && { durationMs: String(track.durationMs) }),
    ...(hasLibraryFile && {
      libraryAlbumId: String(track.libraryAlbumId),
      libraryTrackId: String(track.libraryTrackId),
    }),
  };
}

function useActiveLine(lines: { start?: number }[], synced: boolean) {
  const { getPosition, isPlaying, subscribeSeek } = useAudioQueue();
  const [active, setActive] = useState(-1);
  useEffect(() => {
    if (!synced) return undefined;
    const tick = () => {
      const position = getPosition() * 1000;
      setActive(lines.findLastIndex((line) => (line.start ?? 0) <= position));
    };
    tick();
    const unsubscribeSeek = subscribeSeek(tick);
    if (!isPlaying) return unsubscribeSeek;
    const interval = window.setInterval(tick, TICK_MS);
    return () => {
      unsubscribeSeek();
      window.clearInterval(interval);
    };
  }, [getPosition, isPlaying, lines, subscribeSeek, synced]);
  return [active, setActive] as const;
}

// Fills each word of the sung line as playback reaches it. Painting through refs on every frame
// keeps React out of the loop; with reduced motion a word lights up whole when it starts.
export function KaraokeWords({ words }: { words: readonly LyricWord[] }) {
  const { getPosition, isPlaying, subscribeSeek } = useAudioQueue();
  const wordRefs = useRef<(HTMLSpanElement | null)[]>([]);
  useEffect(() => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const paint = () => {
      const position = getPosition() * 1000;
      words.forEach((word, index) => {
        const end = word.end ?? words[index + 1]?.start ?? word.start + 400;
        const progress = Math.min(
          1,
          Math.max(0, (position - word.start) / Math.max(1, end - word.start)),
        );
        const fill = reduceMotion ? Math.ceil(progress) : progress;
        wordRefs.current[index]?.style.setProperty("--karaoke-fill", `${fill * 100}%`);
      });
    };
    paint();
    const unsubscribeSeek = subscribeSeek(paint);
    if (!isPlaying) return unsubscribeSeek;
    let frame = window.requestAnimationFrame(function loop() {
      paint();
      frame = window.requestAnimationFrame(loop);
    });
    return () => {
      unsubscribeSeek();
      window.cancelAnimationFrame(frame);
    };
  }, [getPosition, isPlaying, subscribeSeek, words]);
  return (
    <>
      {words.map((word, index) => (
        <span
          key={index}
          ref={(element) => {
            wordRefs.current[index] = element;
          }}
          className="player-lyrics__word"
        >
          {word.value}
        </span>
      ))}
    </>
  );
}

export function useTrackLyrics(track: PlayerTrack) {
  const lookup = lyricsLookup(track);
  const lyricsQuery = useQuery({
    queryKey: queryKeys.lyrics(lookup),
    queryFn: ({ signal }) =>
      parseResponse(lyricsClient.$get({ query: lookup }, { init: { signal } })),
    staleTime: Infinity,
  });
  const lyrics = lyricsQuery.data?.lyrics;
  const rawLines = lyrics?.lines;
  const synced = lyrics?.synced === true;
  const lines = useMemo(() => groupLyricLines(rawLines ?? [], synced), [rawLines, synced]);
  const [active, setActive] = useActiveLine(lines, synced);
  return { lookup, lyricsQuery, lines, synced, active, setActive };
}

export default function PlayerLyrics({
  track,
  variant,
}: {
  track: PlayerTrack;
  variant: "panel" | "sheet" | "stage";
}) {
  const { seek } = useAudioQueueActions();
  const { lookup, lyricsQuery, lines, synced, active, setActive } = useTrackLyrics(track);
  const listRef = useRef<HTMLOListElement>(null);
  const manualScrollAt = useRef(0);

  useEffect(() => {
    const list = listRef.current;
    const line = list?.querySelector<HTMLElement>(`[data-line="${active}"]`);
    if (!list || !line || Date.now() - manualScrollAt.current < MANUAL_SCROLL_HOLD_MS) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    list.scrollTo({
      top:
        variant === "sheet"
          ? line.offsetTop - list.clientHeight / 4
          : line.offsetTop - list.clientHeight / 2 + line.offsetHeight / 2,
      behavior: reduceMotion ? "auto" : "smooth",
    });
  }, [active, variant]);

  const className = `player-lyrics player-lyrics--${variant}`;

  if (lyricsQuery.isPending) {
    return (
      <div className={className} aria-busy="true" aria-label="Loading lyrics">
        <div className="player-lyrics__skeleton">
          {[78, 60, 72, 48, 66].map((width) => (
            <span key={width} style={{ width: `${width}%` }} />
          ))}
        </div>
      </div>
    );
  }

  if (lyricsQuery.isError) {
    return (
      <div className={className}>
        <StatePanel
          icon={<AlertCircle />}
          title="Couldn't load lyrics"
          role="alert"
          onRetry={() => lyricsQuery.refetch()}
          retrying={lyricsQuery.isFetching}
        />
      </div>
    );
  }

  if (!lines.length) {
    return (
      <div className={className}>
        <StatePanel
          icon={<Mic />}
          title="No lyrics found"
          message={
            lookup.libraryTrackId ? "Add a .lrc file next to the track to use your own." : null
          }
        />
      </div>
    );
  }

  const holdAutoScroll = () => {
    manualScrollAt.current = Date.now();
  };

  return (
    <ol
      ref={listRef}
      className={`${className}${synced ? " is-synced" : ""}${isDuetLyrics(lines) ? " is-duet" : ""}`}
      aria-label={`Lyrics for ${track.title}`}
      onWheel={holdAutoScroll}
      onTouchMove={holdAutoScroll}
    >
      {lines.map((line, index) => {
        const text = line.value || "♪";
        if (!synced) {
          return (
            <li key={index} className="player-lyrics__line">
              {text}
            </li>
          );
        }
        let state = "";
        if (index === active) state = " is-active";
        else if (index < active) state = " is-past";
        const body = index === active && line.words ? <KaraokeWords words={line.words} /> : text;
        return (
          <li key={index} data-line={index}>
            <button
              type="button"
              className={`player-lyrics__line${state}`}
              data-agent={line.agent}
              aria-current={index === active || undefined}
              onClick={() => {
                manualScrollAt.current = 0;
                seek((line.start ?? 0) / 1000);
                setActive(index);
              }}
            >
              {line.secondary.length > 0 ? (
                <>
                  <span className="player-lyrics__primary">{body}</span>
                  {line.secondary.map((sub, subIndex) => (
                    <span key={subIndex} className="player-lyrics__secondary">
                      {sub}
                    </span>
                  ))}
                </>
              ) : (
                body
              )}
            </button>
          </li>
        );
      })}
    </ol>
  );
}
