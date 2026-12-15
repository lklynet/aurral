import type { InfiniteBeats } from "./plan.ts";

type Source = {
  node: AudioBufferSourceNode;
  when: number;
  offset: number;
  exit?: number;
  count: number;
};

export function playJukebox(
  context: AudioContext,
  buffer: AudioBuffer,
  engine: InfiniteBeats,
  start: number,
  onTime: (position: number, jumped: boolean) => void,
  onEnd: () => void,
  initialCount: number,
) {
  const audioGain = context.createGain();
  audioGain.connect(context.destination);
  const sources: Source[] = [];

  function playQuantum(when: number, offset: number, exit?: number) {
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
    sources.push({
      node: source,
      when,
      offset,
      exit,
      count: previous ? previous.count + 1 : initialCount,
    });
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
      if (beat && next.which !== beat.which + 1) {
        playQuantum(nextTime, next.start, engine.beats[beat.which + 1]?.start);
      }
      beat = next;
      nextTime += (engine.beats[next.which + 1]?.start ?? buffer.duration) - next.start;
    }
  }

  function position() {
    const active = sources.findLast((s) => s.when <= context.currentTime);
    return active ? active.offset + (context.currentTime - active.when) : start;
  }

  function getJumps() {
    const now = context.currentTime;
    const active = sources.findLastIndex((s) => s.when <= now);
    const jump = (source?: Source) =>
      source?.exit === undefined
        ? undefined
        : {
            exit: source.exit,
            enter: source.offset,
            time: source.when - now,
          };
    return {
      count: sources[active]?.count ?? initialCount,
      last: jump(sources[active]),
      next: jump(sources[active + 1]),
    };
  }

  schedule();
  const timer = setInterval(() => {
    const previous = sources[0];
    while (sources[1] && sources[1].when <= context.currentTime) sources.shift();
    schedule();
    onTime(position(), previous !== sources[0]);
  }, 200);

  return {
    position,
    getJumps,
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
