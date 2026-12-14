import { createSmartRepeat } from "./smartRepeat/player.ts";
import { createPlayTracker } from "./playTracker.ts";
import { API_BASE_URL } from "./api/core.ts";

type AudioSnapshot = {
  isLoading: boolean;
  isPlaying: boolean;
  isStarting: boolean;
  smartRepeatReady: boolean;
  duration: number;
};

export type AudioOutputEngineSnapshot = {
  supportsSinkId: boolean;
  sinkId: string;
  airplayAvailable: boolean;
  airplayWireless: boolean;
};

type OutputCapableAudio = HTMLAudioElement & {
  sinkId?: string;
  setSinkId?: (sinkId: string) => Promise<void>;
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

type PlaybackTargetAvailabilityEvent = Event & {
  availability?: string;
};

type AudioHandlers = {
  onEnd?: () => void;
  onStart?: () => void;
  onPlayed?: () => void;
  onLoadError?: (error: MediaError | null) => void;
  onPlayBlocked?: () => void;
};

export type AudioPlayAttemptResult = "playing" | "blocked" | "failed" | "paused";

type AudioEntry = {
  src: string;
  wantsPlay: boolean;
  startAt: number;
  loaded: boolean;
  loading: boolean;
  playing: boolean;
  started: boolean;
  handlers: AudioHandlers | null;
  gain: number | null;
  loudness: Loudness | null;
  tracker: ReturnType<typeof createPlayTracker>;
};

type PreloadEntry = {
  src: string;
  loudness: Loudness | null;
};

type Loudness = {
  controller: AbortController;
  lufs: Promise<number | null>;
};

const IDLE_SNAPSHOT: AudioSnapshot = {
  isLoading: false,
  isPlaying: false,
  isStarting: false,
  smartRepeatReady: false,
  duration: 0,
};

const LEVELING_TARGET_LUFS = -14;
const LOUDNESS_HEADER = "X-Aurral-Loudness";
const HAVE_METADATA = 1;

export function levelingGain(lufs: number) {
  return Math.min(1, 10 ** ((LEVELING_TARGET_LUFS - lufs) / 20));
}

function isOwnStream(src: string) {
  try {
    const url = new URL(src, window.location.href);
    return (
      url.origin === new URL(API_BASE_URL, window.location.href).origin &&
      !/\/deezer\/preview(?:\/|$)/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function flacFallback(src: string) {
  if (!isOwnStream(src)) return null;
  const url = new URL(src, window.location.href);
  if (url.searchParams.has("format")) return null;
  url.searchParams.set("format", "flac");
  return url.href;
}

function sameSnapshot<T extends Record<string, unknown>>(a: T, b: T) {
  return Object.entries(a).every(([key, value]) => Object.is(value, Reflect.get(b, key)));
}

function fetchLoudness(src: string): Loudness {
  const controller = new AbortController();
  const lufs = fetch(src, {
    method: "HEAD",
    credentials: "same-origin",
    redirect: "manual",
    signal: controller.signal,
  })
    .then((response) => {
      const value = Number.parseFloat(response.headers.get(LOUDNESS_HEADER) ?? "");
      return Number.isFinite(value) ? value : null;
    })
    .catch(() => null);
  return { controller, lufs };
}

export function createAudioEngine(createNode: () => HTMLAudioElement = () => new Audio()) {
  let node = createNode();
  let outputNode: OutputCapableAudio = node;
  node.preload = "auto";
  if (typeof node.setAttribute === "function") {
    node.setAttribute("x-webkit-airplay", "allow");
  }
  let current: AudioEntry | null = null;
  let preloaded: PreloadEntry | null = null;
  let volume = 1;
  let muted = false;
  let leveling = true;
  let snapshot: AudioSnapshot = IDLE_SNAPSHOT;
  let outputSnapshot: AudioOutputEngineSnapshot = {
    supportsSinkId: typeof outputNode.setSinkId === "function",
    sinkId: typeof outputNode.sinkId === "string" ? outputNode.sinkId : "",
    airplayAvailable: false,
    airplayWireless: Boolean(outputNode.webkitCurrentPlaybackTargetIsWireless),
  };
  let playAttempt = 0;
  let lastPlayPromise: Promise<AudioPlayAttemptResult> = Promise.resolve("paused");
  const listeners = new Set<() => void>();
  const seekListeners = new Set<() => void>();
  const outputListeners = new Set<() => void>();
  const loudnessCache = new Map<string, number>();

  const emitSeek = () => {
    for (const listener of seekListeners) listener();
  };

  const updateOutputSnapshot = (patch: Partial<AudioOutputEngineSnapshot>) => {
    const next = { ...outputSnapshot, ...patch };
    if (sameSnapshot(next, outputSnapshot)) return;
    outputSnapshot = next;
    for (const listener of outputListeners) listener();
  };

  const readSnapshot = (): AudioSnapshot => {
    if (!current) return IDLE_SNAPSHOT;
    const duration = node.duration;
    return {
      isLoading: current.loading,
      isPlaying: current.playing,
      isStarting: current.wantsPlay && !current.playing,
      smartRepeatReady: smart.ready,
      duration: Number.isFinite(duration) ? duration : 0,
    };
  };

  const emit = () => {
    const next = readSnapshot();
    if (sameSnapshot(next, snapshot)) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };

  const volumeFor = (entry: AudioEntry) => volume * (leveling ? (entry.gain ?? 1) : 1);

  const applyVolume = () => {
    smart.setVolume(node, current ? volumeFor(current) : volume);
  };

  const rememberLoudness = (src: string, loudness: Loudness) => {
    void loudness.lufs.then((lufs) => {
      if (lufs !== null) loudnessCache.set(src, lufs);
      if (current?.loudness === loudness) current.loudness = null;
      if (preloaded?.loudness === loudness) preloaded.loudness = null;
    });
  };

  const requestLoudness = (entry: { src: string; loudness: Loudness | null }) => {
    if (!leveling || entry.loudness || !isOwnStream(entry.src)) return;
    if (loudnessCache.has(entry.src)) return;
    entry.loudness = fetchLoudness(entry.src);
    rememberLoudness(entry.src, entry.loudness);
  };

  const levelWhenKnown = (entry: AudioEntry) => {
    void entry.loudness?.lufs.then((lufs) => {
      if (lufs === null || current !== entry || entry.started) return;
      entry.gain = levelingGain(lufs);
      applyVolume();
    });
  };

  const attemptPlay = (entry: AudioEntry): Promise<AudioPlayAttemptResult> => {
    const attempt = ++playAttempt;
    let request: Promise<void>;
    try {
      request = node.play();
    } catch (error) {
      entry.wantsPlay = false;
      entry.loading = false;
      emit();
      const blocked = error instanceof Error && error.name === "NotAllowedError";
      if (blocked) entry.handlers?.onPlayBlocked?.();
      return Promise.resolve(blocked ? "blocked" : "failed");
    }
    return request.then(
      () => "playing" as const,
      (error: unknown) => {
        if (current !== entry || attempt !== playAttempt) return "failed" as const;
        entry.wantsPlay = false;
        entry.loading = false;
        entry.playing = false;
        emit();
        const blocked = error instanceof Error && error.name === "NotAllowedError";
        if (blocked) entry.handlers?.onPlayBlocked?.();
        return blocked ? ("blocked" as const) : ("failed" as const);
      },
    );
  };

  const seekToStart = (entry: AudioEntry) => {
    if (entry.startAt <= 0 || node.readyState < HAVE_METADATA) return;
    try {
      node.currentTime = entry.startAt;
      entry.startAt = 0;
    } catch {}
  };

  function updateRepeat() {
    if (!outputSnapshot.airplayWireless) smart.update(node);
  }

  let binding = new AbortController();
  function bindAudio() {
    function listen(event: string, handler: (event: Event) => void) {
      node.addEventListener(event, handler, { signal: binding.signal });
    }
    if (typeof outputNode.webkitShowPlaybackTargetPicker === "function") {
      listen("webkitplaybacktargetavailabilitychanged", (event) => {
        const availability = (event as PlaybackTargetAvailabilityEvent).availability;
        updateOutputSnapshot({ airplayAvailable: availability === "available" });
      });
      listen("webkitcurrentplaybacktargetiswirelesschanged", () => {
        smart.cancel(node);
        updateOutputSnapshot({
          airplayWireless: Boolean(outputNode.webkitCurrentPlaybackTargetIsWireless),
        });
      });
    }

    listen("loadstart", () => {
      if (!current) return;
      current.loading = true;
      emit();
    });
    listen("loadedmetadata", () => {
      if (!current) return;
      current.loaded = true;
      seekToStart(current);
      emit();
    });
    listen("canplay", () => {
      if (!current) return;
      current.loaded = true;
      current.loading = false;
      emit();
    });
    listen("playing", () => {
      const entry = current;
      if (!entry) return;
      entry.loaded = true;
      entry.loading = false;
      entry.playing = true;
      updateRepeat();
      if (!entry.started) {
        entry.started = true;
        entry.handlers?.onStart?.();
      }
      emit();
    });
    listen("pause", () => {
      if (!current || node.ended || !node.paused) return;
      smart.cancel(node);
      current.playing = false;
      current.wantsPlay = false;
      emit();
    });
    listen("ended", () => {
      const entry = current;
      if (!entry) return;
      smart.cancel(node);
      entry.playing = false;
      entry.wantsPlay = false;
      entry.handlers?.onEnd?.();
      if (current === entry) emit();
    });
    listen("error", () => {
      const entry = current;
      if (!entry) return;
      entry.loading = false;
      smart.cancel(node);
      entry.playing = false;
      entry.wantsPlay = false;
      emit();
      entry.handlers?.onLoadError?.(node.error);
    });
    listen("timeupdate", () => {
      const entry = current;
      if (!entry) return;
      updateRepeat();
      if (node.seeking) entry.tracker.seeking();
      else if (entry.tracker.update(node.currentTime, node.duration)) entry.handlers?.onPlayed?.();
    });
    listen("seeking", () => {
      smart.cancel(node);
      current?.tracker.seeking();
    });
    for (const event of ["waiting", "seeked", "durationchange"]) {
      listen(event, emit);
    }
    listen("seeked", emitSeek);
  }

  const smart = createSmartRepeat(
    createNode,
    (incoming) => {
      binding.abort();
      binding = new AbortController();
      node = incoming;
      outputNode = incoming;
      node.setAttribute("x-webkit-airplay", "allow");
      document.body.append(node);
      bindAudio();
      current?.tracker.seeking();
      emitSeek();
      emit();
    },
    emit,
  );
  bindAudio();

  const discardPreload = () => {
    if (!preloaded) return;
    preloaded.loudness?.controller.abort();
    preloaded = null;
  };

  const takeLoudnessFor = (src: string) => {
    const upcoming = preloaded?.src === src ? preloaded : null;
    const loudness = upcoming?.loudness ?? (current?.src === src ? current.loudness : null);
    if (upcoming) upcoming.loudness = null;
    discardPreload();
    if (current?.loudness !== loudness) current?.loudness?.controller.abort();
    return loudness;
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeSeek(listener: () => void) {
      seekListeners.add(listener);
      return () => {
        seekListeners.delete(listener);
      };
    },
    subscribeOutput(listener: () => void) {
      outputListeners.add(listener);
      return () => {
        outputListeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    getOutputSnapshot() {
      return outputSnapshot;
    },
    async setSinkId(nextSinkId: string) {
      if (typeof outputNode.setSinkId !== "function") return false;
      smart.cancel(node);
      await outputNode.setSinkId(nextSinkId);
      updateOutputSnapshot({ sinkId: nextSinkId });
      return true;
    },
    showAirPlayPicker() {
      if (typeof outputNode.webkitShowPlaybackTargetPicker !== "function") return false;
      outputNode.webkitShowPlaybackTargetPicker();
      return true;
    },
    load(
      options: AudioHandlers & {
        src: string;
        isPreview?: boolean;
        autoplay?: boolean;
        startAt?: number;
      },
    ) {
      const { src, onEnd, onStart, onPlayed, onLoadError, onPlayBlocked } = options;
      const autoplay = options.autoplay ?? true;
      const startAt = options.startAt ?? 0;
      const loudness = takeLoudnessFor(src);
      const cachedLufs = loudnessCache.get(src);
      const entry: AudioEntry = {
        src,
        wantsPlay: autoplay,
        startAt,
        loaded: false,
        loading: true,
        playing: false,
        started: false,
        handlers: { onEnd, onStart, onPlayed, onLoadError, onPlayBlocked },
        gain: cachedLufs === undefined ? null : levelingGain(cachedLufs),
        loudness,
        tracker: createPlayTracker(),
      };
      smart.setTrack(node, !options.isPreview && isOwnStream(src) ? src : null);
      current = entry;
      requestLoudness(entry);
      levelWhenKnown(entry);
      if (!node.isConnected) document.body.append(node);
      node.muted = muted;
      node.src = src;
      node.load();
      applyVolume();
      lastPlayPromise = autoplay
        ? attemptPlay(entry)
        : Promise.resolve<AudioPlayAttemptResult>("paused");
      emit();
    },
    setSmartRepeat(enabled: boolean) {
      smart.setEnabled(node, enabled);
      if (enabled) updateRepeat();
      else emit();
    },
    preload(src: string) {
      if (!src || current?.src === src || preloaded?.src === src) return;
      discardPreload();
      preloaded = { src, loudness: null };
      requestLoudness(preloaded);
    },
    discardPreload,
    play() {
      if (!current) {
        lastPlayPromise = Promise.resolve<AudioPlayAttemptResult>("failed");
        return;
      }
      if (current.playing) {
        lastPlayPromise = Promise.resolve<AudioPlayAttemptResult>("playing");
        return;
      }
      current.wantsPlay = true;
      current.loading = !current.loaded;
      lastPlayPromise = attemptPlay(current);
      emit();
    },
    waitForPlayResult() {
      return lastPlayPromise;
    },
    pause() {
      if (!current) return;
      current.wantsPlay = false;
      current.playing = false;
      smart.cancel(node);
      node.pause();
      emit();
    },
    seek(position: number) {
      if (!current || !Number.isFinite(position)) return;
      smart.cancel(node);
      const target = Math.max(0, position);
      if (!current.loaded || node.readyState < HAVE_METADATA) {
        current.startAt = target;
        emitSeek();
        return;
      }
      try {
        node.currentTime = target;
      } catch {}
      emitSeek();
    },
    getPosition() {
      if (!current) return 0;
      if (!current.loaded) return current.startAt;
      return node.currentTime || 0;
    },
    getBufferedEnd() {
      if (!current) return 0;
      const { buffered } = node;
      const position = node.currentTime || 0;
      for (let index = 0; index < buffered.length; index += 1) {
        if (buffered.start(index) <= position + 0.5 && buffered.end(index) >= position) {
          return buffered.end(index);
        }
      }
      return 0;
    },
    setVolume(nextVolume: number) {
      volume = nextVolume;
      applyVolume();
    },
    setLeveling(enabled: boolean) {
      leveling = enabled;
      if (current) {
        requestLoudness(current);
        levelWhenKnown(current);
      }
      if (preloaded) requestLoudness(preloaded);
      applyVolume();
    },
    setMuted(nextMuted: boolean) {
      muted = nextMuted;
      node.muted = nextMuted;
      applyVolume();
    },
    setPlaybackRate(rate: number) {
      if (!Number.isFinite(rate)) return;
      const clamped = Math.max(0.5, Math.min(2, rate));
      if (node.playbackRate !== clamped) {
        smart.cancel(node);
        node.playbackRate = clamped;
      }
    },
    unload() {
      smart.setTrack(node, null);
      discardPreload();
      current?.loudness?.controller.abort();
      current = null;
      node.playbackRate = 1;
      node.pause();
      node.removeAttribute("src");
      node.load();
      emit();
    },
  };
}
