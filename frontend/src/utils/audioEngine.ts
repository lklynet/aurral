import { createSmartRepeat, type SmartRepeatView } from "./smartRepeat/player.ts";
import { createPlayTracker } from "./playTracker.ts";
import { API_BASE_URL } from "./api/core.ts";

type AudioSnapshot = {
  isLoading: boolean;
  isPlaying: boolean;
  isStarting: boolean;
  smartRepeat: SmartRepeatView | null;
  duration: number;
};

export type AudioOutputEngineSnapshot = {
  supportsSinkId: boolean;
  sinkId: string;
  airplayAvailable: boolean;
  airplayWireless: boolean;
};

type OutputCapableAudio = HTMLAudioElement & {
  mozCaptureStream?: () => MediaStream;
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
  fallbackSrc?: string;
  src: string;
  duration: number;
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
  smartRepeat: null,
  duration: 0,
};

const LEVELING_TARGET_LUFS = -14;
const LOUDNESS_HEADER = "X-Aurral-Loudness";
const HAVE_METADATA = 1;
const PREVIEW_START_SECONDS = 5;
const RAMP_VOL_DEFAULT_DURATION_MS = 750;
const RAMP_VOL_INTERVAL_MS = 10;

export function levelingGain(lufs: number) {
  return Math.min(1, 10 ** ((LEVELING_TARGET_LUFS - lufs) / 20));
}

function isOwnStream(src: string) {
  try {
    const url = new URL(src, window.location.href);
    return (
      url.origin === new URL(API_BASE_URL, window.location.href).origin &&
      !/\/(?:deezer\/preview|previews)(?:\/|$)/i.test(url.pathname)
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
  const node = createNode();
  const outputNode: OutputCapableAudio = node;
  node.preload = "auto";
  if (typeof node.setAttribute === "function") {
    node.setAttribute("x-webkit-airplay", "allow");
  }
  let current: AudioEntry | null = null;
  let preloaded: PreloadEntry | null = null;
  let volume = 1;
  let muted = false;
  let smartRepeat = false;
  let leveling = true;
  let snapshot: AudioSnapshot = IDLE_SNAPSHOT;
  let rampTimer: ReturnType<typeof setInterval> | null = null;
  let rampId = 0;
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
      smartRepeat: smart.view,
      duration: Number.isFinite(duration) ? duration : current.duration,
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
    cancelRamp(); // invalidate any existing volume ramp
    smart.setVolume(current ? volumeFor(current) : volume);
  };

  const cancelRamp = () => {
    rampId++;
    if (rampTimer !== null) {
      clearInterval(rampTimer);
      rampTimer = null;
    }
  };

  const rampVolume = (target: number, durationMs = RAMP_VOL_DEFAULT_DURATION_MS) => {
    cancelRamp(); // two volume ramps shouldn't run concurrently

    // every ramp has a unique ID tracked in the AudioEngine state;
    // if this ID changes, the current volume ramp halts
    const currRampId = rampId;
    const startVolume = volume;
    const startTime = performance.now();

    const timer = setInterval(() => {
      if (currRampId !== rampId) {
        clearInterval(timer);
        return;
      }

      // interpolate volume linearly over the duration of the ramp
      const elapsed = performance.now() - startTime;
      const progress = Math.min(elapsed / durationMs, 1);
      const newVolume = startVolume + (target - startVolume) * progress;

      smart.setVolume(newVolume);

      if (progress >= 1) {
        clearInterval(timer);
        rampTimer = null;
        rampId++; // ramp is complete, invalidate
      }
    }, RAMP_VOL_INTERVAL_MS);

    rampTimer = timer; // store setInterval reference for cancelRamp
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
      if (lufs === null || current !== entry) return;
      entry.gain = levelingGain(lufs);
      rampVolume(volumeFor(entry));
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
    if (current?.playing) smart.update();
  }

  function syncRepeat() {
    smart.setEnabled(
      smartRepeat &&
        !outputSnapshot.airplayWireless &&
        !outputSnapshot.sinkId &&
        node.playbackRate === 1,
    );
    updateRepeat();
    emit();
  }

  function ended() {
    const entry = current;
    if (!entry) return;
    entry.playing = false;
    entry.wantsPlay = false;
    entry.handlers?.onEnd?.();
    if (current === entry) emit();
  }

  function trackTime(position: number, jumped: boolean) {
    const entry = current;
    if (!entry) return;
    if (entry.fallbackSrc && position >= PREVIEW_START_SECONDS) entry.fallbackSrc = undefined;
    if (jumped) {
      entry.tracker.seeking();
      emitSeek();
    }
    if (entry.tracker.update(position, node.duration)) entry.handlers?.onPlayed?.();
  }

  function bindAudio() {
    function listen(event: string, handler: (event: Event) => void) {
      node.addEventListener(event, handler);
    }
    if (typeof outputNode.webkitShowPlaybackTargetPicker === "function") {
      listen("webkitplaybacktargetavailabilitychanged", (event) => {
        const availability = (event as PlaybackTargetAvailabilityEvent).availability;
        updateOutputSnapshot({ airplayAvailable: availability === "available" });
      });
      listen("webkitcurrentplaybacktargetiswirelesschanged", () => {
        updateOutputSnapshot({
          airplayWireless: Boolean(outputNode.webkitCurrentPlaybackTargetIsWireless),
        });
        syncRepeat();
      });
    }

    listen("loadstart", () => {
      if (!current) return;
      current.loading = current.wantsPlay;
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
      if (!current || node.ended || !node.paused || smart.active) return;
      current.playing = false;
      current.wantsPlay = false;
      emit();
    });
    listen("ended", ended);
    listen("error", () => {
      const entry = current;
      if (!entry) return;
      if (entry.fallbackSrc) {
        entry.src = entry.fallbackSrc;
        entry.fallbackSrc = undefined;
        entry.startAt = 0;
        entry.loaded = false;
        entry.playing = false;
        entry.loading = entry.wantsPlay;
        if (entry.handlers) entry.handlers.onPlayed = undefined;
        loadStream(entry);
        return;
      }
      entry.loading = false;
      smart.restore(false);
      entry.playing = false;
      entry.wantsPlay = false;
      emit();
      entry.handlers?.onLoadError?.(node.error);
    });
    listen("timeupdate", () => {
      if (smart.active || node.seeking) return;
      trackTime(node.currentTime, false);
      updateRepeat();
    });
    listen("seeking", () => current?.tracker.seeking());
    for (const event of ["waiting", "seeked", "durationchange"]) {
      listen(event, emit);
    }
    listen("seeked", emitSeek);
  }

  const smart = createSmartRepeat(node, emit, trackTime, ended, () => {
    if (current?.wantsPlay) lastPlayPromise = attemptPlay(current);
  });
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

  function loadStream(entry: AudioEntry) {
    if (!node.isConnected) document.body.append(node);
    node.muted = muted;
    node.crossOrigin = isOwnStream(entry.src) ? "anonymous" : null;
    if (entry.wantsPlay) node.src = entry.src;
    else node.removeAttribute("src");
    node.load();
    applyVolume();
    lastPlayPromise = entry.wantsPlay
      ? attemptPlay(entry)
      : Promise.resolve<AudioPlayAttemptResult>("paused");
    emit();
  }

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
      await outputNode.setSinkId(nextSinkId);
      updateOutputSnapshot({ sinkId: nextSinkId });
      syncRepeat();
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
        fullPreviewSrc?: string;
        autoplay?: boolean;
        duration?: number;
        startAt?: number;
        canTranscode?: boolean;
      },
    ) {
      const { onEnd, onStart, onLoadError, onPlayBlocked } = options;
      const src = options.fullPreviewSrc ?? options.src;
      const onPlayed = options.isPreview && !options.fullPreviewSrc ? undefined : options.onPlayed;
      const autoplay = options.autoplay ?? true;
      const startAt = options.startAt ?? 0;
      const loudness = takeLoudnessFor(src);
      const cachedLufs = loudnessCache.get(src);
      const entry: AudioEntry = {
        fallbackSrc: options.fullPreviewSrc ? options.src : undefined,
        src,
        duration: options.duration ?? 0,
        wantsPlay: autoplay,
        startAt,
        loaded: false,
        loading: autoplay,
        playing: false,
        started: false,
        handlers: { onEnd, onStart, onPlayed, onLoadError, onPlayBlocked },
        gain: cachedLufs === undefined ? null : levelingGain(cachedLufs),
        loudness,
        tracker: createPlayTracker(),
      };
      const canTranscode = options.canTranscode ?? false;
      smart.setTrack(!options.isPreview && isOwnStream(src) ? src : null, canTranscode);
      current = entry;
      requestLoudness(entry);
      levelWhenKnown(entry);
      loadStream(entry);
    },
    setSmartRepeat(enabled: boolean) {
      smartRepeat = enabled;
      syncRepeat();
    },
    afterListening(seconds: number, callback: () => void, signal: AbortSignal) {
      const entry = current;
      if (!entry || signal.aborted) return;
      const check = () => {
        if (current !== entry || !entry.playing || entry.tracker.listened < seconds) return;
        node.removeEventListener("timeupdate", check);
        callback();
      };
      node.addEventListener("timeupdate", check, { signal });
      check();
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
      if (!node.src) return loadStream(current);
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
      smart.restore(false);
      node.pause();
      emit();
    },
    seek(position: number) {
      if (!current || !Number.isFinite(position)) return;
      const target = Math.max(0, position);
      if (smart.seek(target)) {
        current.tracker.seeking();
        emitSeek();
        return;
      }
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
    capturePlayback() {
      if (!current || smart.active || outputSnapshot.airplayWireless) return null;
      const capture =
        typeof node.captureStream === "function" ? node.captureStream : outputNode.mozCaptureStream;
      try {
        return capture?.call(node) ?? null;
      } catch {
        return null;
      }
    },
    getPosition() {
      if (!current) return 0;
      if (!current.loaded) return current.startAt;
      return smart.position ?? (node.currentTime || 0);
    },
    getBufferedEnd() {
      if (!current) return 0;
      if (smart.active) return node.duration;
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
        node.playbackRate = clamped;
        syncRepeat();
      }
    },
    unload() {
      smart.setTrack(null);
      discardPreload();
      current?.loudness?.controller.abort();
      current = null;
      node.playbackRate = 1;
      syncRepeat();
      node.pause();
      node.removeAttribute("src");
      node.load();
      emit();
    },
  };
}
