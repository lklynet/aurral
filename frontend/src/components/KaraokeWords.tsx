import { useEffect, useRef } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
import type { LyricWord } from "../utils/lyricsGroups.ts";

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
