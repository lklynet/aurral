import { createPlaybackContext, decodeTrack } from "./smartRepeat/prepare.ts";
import type { Transition } from "./smartShuffle.ts";

function blend(
  context: AudioContext,
  a: AudioBuffer,
  b: AudioBuffer,
  cue: Transition["cues"][number],
  gainA: number,
  gainB: number,
) {
  const rate = context.sampleRate;
  const frames = Math.round(cue.overlap * rate);
  const left = Math.round(cue.exit * rate),
    right = Math.round(cue.enter * rate);
  if (left < 0 || right < 0 || left + frames > a.length || right + frames > b.length) return null;
  const mix = context.createBuffer(2, frames, rate);
  const alpha = 1 - Math.exp((-2 * Math.PI * 145) / rate);
  for (let channel = 0; channel < 2; channel++) {
    const x = a.getChannelData(channel % a.numberOfChannels);
    const y = b.getChannelData(channel % b.numberOfChannels);
    const out = mix.getChannelData(channel);
    let lowX = 0,
      lowY = 0;
    for (let i = 0; i < frames; i++) {
      const t = (2 * i) / frames - 1;
      const phase = (Math.PI / 4) * (1 + t);
      const bass = (Math.PI / 4) * (1 + Math.max(-1, Math.min(1, t * 4)));
      const first = (x[left + i] ?? 0) * gainA,
        second = (y[right + i] ?? 0) * gainB;
      lowX += alpha * (first - lowX);
      lowY += alpha * (second - lowY);
      out[i] =
        (first - lowX) * Math.cos(phase) +
        (second - lowY) * Math.sin(phase) +
        lowX * Math.cos(bass) +
        lowY * Math.sin(bass);
    }
  }
  return mix;
}

type Deck = {
  buffer: AudioBuffer;
  gain: number;
  src: string;
  origin: number;
  source: AudioBufferSourceNode;
};

export function createShufflePlayback(
  onTime: (time: number) => void,
  onEnd: () => void,
  canTranscode = false,
) {
  const context = createPlaybackContext();
  const master = context.createGain();
  master.connect(context.destination);
  const sources = new Set<AudioBufferSourceNode>();
  let current: Deck | undefined;
  let incoming: Deck | undefined;
  let midpoint = Infinity;
  let task = new AbortController();
  let planned: Transition | undefined;
  let following: Pick<Deck, "buffer" | "gain" | "src"> | undefined;
  let paused = false;
  const position = () => (current ? Math.max(0, context.currentTime - current.origin) : 0);

  function schedule(buffer: AudioBuffer, at: number, offset: number, level: number) {
    const source = context.createBufferSource();
    const gain = context.createGain();
    gain.gain.value = level;
    source.buffer = buffer;
    source.connect(gain).connect(master);
    sources.add(source);
    source.onended = () => {
      sources.delete(source);
      if (current?.source === source && !incoming && !task.signal.aborted) onEnd();
    };
    source.start(at, offset);
    return source;
  }

  function stop() {
    for (const source of sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    sources.clear();
    incoming = undefined;
    midpoint = Infinity;
  }

  function prepareOverlap() {
    if (!current || !planned || !following) return;
    for (const cue of planned.cues) {
      if (position() >= cue.exit - 0.1) continue;
      const mix = blend(
        context,
        current.buffer,
        following.buffer,
        cue,
        current.gain,
        following.gain,
      );
      if (!mix || position() >= cue.exit) continue;
      const at = current.origin + cue.exit;
      current.source.stop(at);
      schedule(mix, at, 0, 1);
      incoming = {
        ...following,
        origin: at - cue.enter,
        source: schedule(
          following.buffer,
          at + mix.duration,
          cue.enter + mix.duration,
          following.gain,
        ),
      };
      midpoint = at + mix.duration / 2;
      return;
    }
  }

  const timer = window.setInterval(() => {
    if (!current || paused) return;
    if (incoming && context.currentTime >= midpoint) {
      current = incoming;
      incoming = undefined;
      midpoint = Infinity;
      onEnd();
    } else onTime(position());
  }, 100);

  async function decode(
    src: string,
    signal: AbortSignal,
    level: Promise<number>,
    budgetSeconds?: number,
  ) {
    const [buffer, gain] = await Promise.all([
      decodeTrack(context, src, signal, canTranscode, budgetSeconds),
      level,
    ]);
    signal.throwIfAborted();
    if (!buffer) throw new Error("Could not decode track");
    return { src, gain, buffer };
  }

  return {
    position,
    get duration() {
      return current?.buffer.duration ?? 0;
    },
    get next() {
      return planned?.src;
    },
    setVolume(level: number) {
      master.gain.value = level;
    },
    async load(
      src: string,
      offset: number,
      cue: Transition,
      level: Promise<number>,
      nextLevel: Promise<number>,
      handoff: boolean,
    ) {
      task.abort();
      task = new AbortController();
      const { signal } = task;
      planned = cue;
      following = undefined;
      paused = false;
      if (!handoff || current?.src !== src) {
        stop();
        current = undefined;
        const [track] = await Promise.all([decode(src, signal, level), context.resume()]);
        signal.throwIfAborted();
        const at = context.currentTime;
        current = {
          ...track,
          origin: at - offset,
          source: schedule(track.buffer, at, offset, track.gain),
        };
      }
      const first = cue.cues[0];
      const budget = first ? first.exit - position() - 1 : undefined;
      void decode(cue.src, signal, nextLevel, budget)
        .then((track) => {
          if (signal.aborted) return;
          following = track;
          prepareOverlap();
        })
        .catch(() => {});
    },
    pause() {
      paused = true;
      void context.suspend();
    },
    async play() {
      paused = false;
      await context.resume();
    },
    seek(offset: number) {
      if (!current) return;
      stop();
      const at = context.currentTime;
      current.origin = at - offset;
      current.source = schedule(current.buffer, at, offset, current.gain);
      prepareOverlap();
    },
    close() {
      task.abort();
      stop();
      window.clearInterval(timer);
      void context.close().catch(() => {});
    },
  };
}
