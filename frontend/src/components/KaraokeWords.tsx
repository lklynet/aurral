import { useCallback, useEffect, useMemo, useRef } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { followFills, followWords, lineFill, wordFill } from "../utils/karaokeFill.ts";
import type { LyricWord } from "../utils/lyricsGroups.ts";

// Repaints through refs on every frame while playing, and on seeks, keeping React out of the loop.
// With reduced motion a word lights up whole once it starts.
function useKaraokePaint(fills: (positionMs: number) => number[]) {
  const { getPosition, isPlaying, subscribeSeek } = useAudioQueue();
  const refs = useRef<(HTMLSpanElement | null)[]>([]);
  useEffect(() => {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const paint = () => {
      fills(getPosition() * 1000).forEach((fill, index) => {
        const value = reduceMotion ? Math.ceil(fill) : fill;
        refs.current[index]?.style.setProperty("--karaoke-fill", `${value * 100}%`);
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
  }, [fills, getPosition, isPlaying, subscribeSeek]);
  return refs;
}

function Words({
  parts,
  refs,
}: {
  parts: readonly string[];
  refs: { current: (HTMLSpanElement | null)[] };
}) {
  return (
    <>
      {parts.map((part, index) => (
        <span
          key={index}
          ref={(element) => {
            refs.current[index] = element;
          }}
          className="player-lyrics__word"
        >
          {part}
        </span>
      ))}
    </>
  );
}

// Fills each word of the sung line as playback reaches it.
export function KaraokeWords({ words }: { words: readonly LyricWord[] }) {
  const parts = useMemo(() => words.map((word) => word.value), [words]);
  const fills = useCallback(
    (position: number) => words.map((_, index) => wordFill(words, index, position)),
    [words],
  );
  const refs = useKaraokePaint(fills);
  return <Words parts={parts} refs={refs} />;
}

// A line with no timings of its own (romaji, a translation) under a word-timed line: it fills at
// the pace of that line, by the share of its characters already sung.
export function KaraokeFollow({ words, text }: { words: readonly LyricWord[]; text: string }) {
  const parts = useMemo(() => followWords(text), [text]);
  const fills = useCallback(
    (position: number) => followFills(parts, lineFill(words, position)),
    [words, parts],
  );
  const refs = useKaraokePaint(fills);
  return <Words parts={parts} refs={refs} />;
}
