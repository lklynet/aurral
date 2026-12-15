import { playJukebox } from "./playback.ts";
import { prepareRepeat } from "./prepare.ts";

type Prepared = NonNullable<Awaited<ReturnType<typeof prepareRepeat>>>;

export function createSmartRepeat(
  node: HTMLAudioElement,
  onReady: () => void,
  onTime: (position: number, jumped: boolean) => void,
  onEnd: () => void,
  resumeStream: () => void,
) {
  let enabled = false;
  let source: { src: string; canTranscode: boolean } | null = null;
  let controller: AbortController | undefined;
  let prepared: Prepared | null | undefined;
  let playback: ReturnType<typeof playJukebox> | undefined;
  let volume = 1;

  function setVolume(level: number) {
    volume = level;
    node.volume = level;
    if (playback) playback.gain.value = node.muted ? 0 : level;
  }

  function stop() {
    playback?.stop();
    playback = undefined;
  }

  function release() {
    stop();
    controller?.abort();
    controller = undefined;
    prepared = undefined;
  }

  function restore(resume: boolean) {
    if (!playback) return;
    const position = playback.position();
    stop();
    node.currentTime = position;
    if (resume) resumeStream();
  }

  function start(track: Prepared, position: number) {
    stop();
    playback = playJukebox(track.context, track.buffer, track.graph, position, onTime, () => {
      stop();
      onEnd();
    });
    setVolume(volume);
    node.pause();
  }

  async function prepare(src: string, canTranscode: boolean) {
    const task = new AbortController();
    controller = task;
    const result = await prepareRepeat(src, task.signal, canTranscode);
    if (task.signal.aborted) return;
    prepared = result;
    if (!result) {
      task.abort();
      return;
    }
    result.context.onstatechange = () => {
      if (task.signal.aborted || result.context.state === "running") return;
      restore(true);
      release();
      onReady();
    };
    update();
    onReady();
  }

  function update() {
    if (!enabled || !source || playback || node.paused || node.seeking) return;
    if (prepared === undefined && !controller) void prepare(source.src, source.canTranscode);
    if (prepared && node.currentTime < prepared.buffer.duration) start(prepared, node.currentTime);
  }

  return {
    get ready() {
      return Boolean(prepared);
    },
    get active() {
      return Boolean(playback);
    },
    get position() {
      return playback?.position();
    },
    setTrack(src: string | null, canTranscode = false) {
      release();
      source = src ? { src, canTranscode } : null;
    },
    setVolume,
    restore,
    update,
    seek(position: number) {
      if (!playback || !prepared) return false;
      start(prepared, Math.min(position, prepared.buffer.duration));
      return true;
    },
    setEnabled(value: boolean) {
      enabled = value;
      if (!enabled) {
        restore(true);
        release();
      }
    },
  };
}
