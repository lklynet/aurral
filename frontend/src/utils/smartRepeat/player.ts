import type { Jump } from "../../../../lib/smartRepeat.ts";
import { createJumpSelector } from "./plan.ts";
import { prepareRepeat } from "./prepare.ts";

type Transition = {
  incoming: HTMLAudioElement;
  jump: Jump;
  progress: number;
  timer?: ReturnType<typeof setInterval>;
};

function release(node: HTMLAudioElement) {
  node.pause();
  node.removeAttribute("src");
  node.load();
  node.remove();
}

export function createSmartRepeat(
  createNode: () => HTMLAudioElement,
  promote: (next: HTMLAudioElement) => void,
  onReady: () => void,
) {
  let enabled = false;
  let source: string | null = null;
  let controller: AbortController | undefined;
  let prepared:
    | { nextJump: ReturnType<typeof createJumpSelector>; overlap: number }
    | null
    | undefined;
  let target: Jump | undefined;
  let previous: Jump | undefined;
  let transition: Transition | undefined;
  let volume = 1;

  function setVolume(node: HTMLAudioElement, level: number) {
    volume = level;
    const angle = ((transition?.progress ?? 0) * Math.PI) / 2;
    node.volume = level * Math.cos(angle);
    if (transition) {
      transition.incoming.muted = node.muted;
      // At zero Chromium switches to a silent clock and loses sync when the fade starts.
      transition.incoming.volume = level * Math.max(0.000001, Math.sin(angle));
    }
  }

  function cancel(node: HTMLAudioElement) {
    if (transition) {
      clearInterval(transition.timer);
      release(transition.incoming);
      transition = undefined;
      node.volume = volume;
    }
    target = undefined;
    previous = undefined;
  }

  function stop(node: HTMLAudioElement) {
    cancel(node);
    controller?.abort();
    controller = undefined;
  }

  function setTrack(node: HTMLAudioElement, src: string | null) {
    if (src === source) return cancel(node);
    stop(node);
    prepared = undefined;
    source = src;
  }

  function prepare(src: string) {
    const task = new AbortController();
    controller = task;
    void prepareRepeat(src, task.signal)
      .then((result) => {
        if (task.signal.aborted) return;
        prepared = result?.jumps.length
          ? { nextJump: createJumpSelector(result), overlap: result.overlap }
          : null;
        if (prepared) onReady();
      })
      .catch(() => {
        if (!task.signal.aborted) prepared = null;
      })
      .finally(() => {
        if (controller === task) controller = undefined;
      });
  }

  function blocked(node: HTMLAudioElement) {
    return node.paused || node.seeking || node.playbackRate !== 1;
  }

  function align(incoming: HTMLAudioElement, drift: number, lead: number) {
    if (incoming.seeking) return;
    const rate = lead > 0.2 ? 1 - Math.max(-0.08, Math.min(0.08, drift * 2.5)) : 1;
    if (Math.abs(incoming.playbackRate - rate) > 0.008 || rate === 1) incoming.playbackRate = rate;
  }

  function advance(node: HTMLAudioElement, active: Transition, overlap: number) {
    if (transition !== active) return;
    const { incoming, jump } = active;
    const offset = node.currentTime - jump.exit;
    const drift = incoming.currentTime - jump.enter - offset;
    if (blocked(node) || incoming.paused || incoming.error) {
      cancel(node);
      return;
    }
    if (offset < -overlap / 2) {
      align(incoming, drift, -overlap / 2 - offset);
      return;
    }
    if (incoming.seeking || Math.abs(drift) > 0.06 || incoming.readyState < 3) {
      cancel(node);
      return;
    }
    if (incoming.playbackRate !== 1) incoming.playbackRate = 1;
    active.progress = Math.min(1, offset / overlap + 0.5);
    setVolume(node, volume);
    if (active.progress < 1) return;
    clearInterval(active.timer);
    transition = undefined;
    target = undefined;
    previous = jump;
    promote(incoming);
    release(node);
  }

  async function start(node: HTMLAudioElement, jump: Jump, overlap: number) {
    const incoming = createNode();
    const active: Transition = { incoming, jump, progress: 0 };
    transition = active;
    try {
      setVolume(node, volume);
      if (incoming.volume > 0.00001) throw new Error("Volume control unavailable");
      if (node.sinkId) await incoming.setSinkId(node.sinkId);
      if (transition !== active) return;
      incoming.src = node.src;
      incoming.currentTime = jump.enter + node.currentTime - jump.exit;
      await incoming.play();
      if (transition !== active) return;
      if (node.currentTime >= jump.exit - overlap / 2) return cancel(node);
      const expected = jump.enter + node.currentTime - jump.exit;
      if (Math.abs(incoming.currentTime - expected) > 0.12) incoming.currentTime = expected;
      active.timer = setInterval(() => advance(node, active, overlap), 20);
    } catch {
      if (transition === active) cancel(node);
    }
  }

  function update(node: HTMLAudioElement) {
    if (!enabled || !source || blocked(node) || transition) return;
    if (!Number.isFinite(node.duration) || node.duration < 48) return;
    if (prepared === undefined && !controller) prepare(source);
    if (!prepared) return;
    schedule(node, prepared);
  }

  function schedule(node: HTMLAudioElement, plan: NonNullable<typeof prepared>) {
    const position = node.currentTime;
    target ??= plan.nextJump(position, previous);
    if (!target || target.exit - position > 4) return;
    const overlap = target.overlap ?? plan.overlap;
    if (target.exit - position < overlap / 2 + 0.25) {
      target = undefined;
      return;
    }
    void start(node, target, overlap);
  }

  return {
    get ready() {
      return Boolean(prepared);
    },
    setTrack,
    setVolume,
    cancel,
    update,
    setEnabled(node: HTMLAudioElement, value: boolean) {
      enabled = value;
      if (!enabled) {
        stop(node);
        prepared = undefined;
      }
    },
  };
}
