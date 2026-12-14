import type { InfiniteBeats } from "./plan.ts";

type Source = { node: AudioBufferSourceNode; when: number; offset: number };

export function playJukebox(
  context: AudioContext,
  buffer: AudioBuffer,
  engine: InfiniteBeats,
  start: number,
  onTime: (position: number, jumped: boolean) => void,
  onEnd: () => void,
) {
  const audioGain = context.createGain();
  audioGain.connect(context.destination);
  const sources: Source[] = [];

  function playQuantum(when: number, offset: number) {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(audioGain);
    source.start(when, offset);
    const previous = sources.at(-1);
    if (previous) {
      previous.node.onended = null;
      previous.node.stop(when);
    }
    source.onended = onEnd;
    sources.push({ node: source, when, offset });
  }

  let beat = engine.beats.findLast((b) => b.start <= start);
  let nextTime = context.currentTime;
  playQuantum(nextTime, start);
  nextTime += (engine.beats[(beat?.which ?? -1) + 1]?.start ?? buffer.duration) - start;

  function schedule() {
    const now = context.currentTime;
    while (nextTime < now + 1.5) {
      const next = engine.getNextBeat(beat);
      if (!next) break;
      if (beat && next.which !== beat.which + 1) playQuantum(nextTime, next.start);
      beat = next;
      nextTime += (engine.beats[next.which + 1]?.start ?? buffer.duration) - next.start;
    }
  }

  function position() {
    const active = sources.findLast((s) => s.when <= context.currentTime);
    return active ? active.offset + (context.currentTime - active.when) : start;
  }

  schedule();
  const timer = setInterval(() => {
    const count = sources.length;
    while (sources[1] && sources[1].when <= context.currentTime) sources.shift();
    schedule();
    onTime(position(), count !== sources.length);
  }, 200);

  return {
    position,
    gain: audioGain.gain,
    stop() {
      clearInterval(timer);
      for (const source of sources) {
        source.node.onended = null;
        source.node.stop();
      }
      audioGain.disconnect();
    },
  };
}
