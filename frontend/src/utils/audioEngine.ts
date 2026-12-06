import { CATALOG_PREVIEW_PREFIX } from "../../../lib/deezerPreview.ts";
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

type AudioOutputEngineSnapshot = {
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
  onLoadError?: (error: MediaError | null, askedToPlay: boolean) => void;
  onPlayBlocked?: () => void;
};

export type AudioPlayAttemptResult = "playing" | "blocked" | "failed" | "paused";

type AudioSources = {
  src: string;
  isPreview?: boolean;
  fullPreviewSrc?: string;
  fallbackClipSrc?: string;
  findClip?: () => Promise<string | null>;
};

function playbackSources(options: AudioSources) {
  const { src, isPreview, fullPreviewSrc, fallbackClipSrc, findClip } = options;
  const fallbackSources: string[] = [];
  if (fullPreviewSrc) fallbackSources.push(src);
  if (fallbackClipSrc) fallbackSources.push(fallbackClipSrc);
  return {
    src: fullPreviewSrc ?? src,
    fallbackSources,
    findClip,
    catalogClip: src.startsWith(CATALOG_PREVIEW_PREFIX),
    clip: Boolean(isPreview && !fullPreviewSrc && (fallbackClipSrc || findClip)),
  };
}

type AudioEntry = {
  fallbackSources: string[];
  findClip?: () => Promise<string | null>;
  finding?: boolean;
  catalogClip: boolean;
  clip: boolean;
  src: string;
  duration: number;
  wantsPlay: boolean;
  /** Browsers can clear `wantsPlay` by refusing to play just before they report the error. */
  askedToPlay: boolean;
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
const CATALOG_CLIP_SECONDS = 30;
const CLIP_START_TIMEOUT_MS = 8000;

export function levelingGain(lufs: number) {
  return Math.min(1, 10 ** ((LEVELING_TARGET_LUFS - lufs) / 20));
}

function isOwnStream(src: string) {
  try {
    const url = new URL(src, window.location.href);
    return (
      url.origin === new URL(API_BASE_URL, window.location.href).origin &&
      !/\/(?:(?:deezer|catalog)\/preview|previews)(?:\/|$)/i.test(url.pathname)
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
  if (src.startsWith("blob:") || src.startsWith("data:")) {
    return { controller, lufs: Promise.resolve(null) };
  }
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
  let outputSnapshot: AudioOutputEngineSnapshot = {
    supportsSinkId: typeof outputNode.setSinkId === "function",
    sinkId: typeof outputNode.sinkId === "string" ? outputNode.sinkId : "",
    airplayAvailable: false,
    airplayWireless: Boolean(outputNode.webkitCurrentPlaybackTargetIsWireless),
  };
  let playAttempt = 0;
  let clipTimeout: ReturnType<typeof setTimeout> | undefined;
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
    const duration = Number.isFinite(node.duration) ? node.duration : current.duration;
    return {
      isLoading: current.loading,
      isPlaying: current.playing,
      isStarting: current.wantsPlay && !current.playing,
      smartRepeat: smart.view,
      // WebKit can report the full song length for an iTunes preview.
      duration: current.catalogClip ? Math.min(duration, CATALOG_CLIP_SECONDS) : duration,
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
    smart.setVolume(current ? volumeFor(current) : volume);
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
    clearTimeout(clipTimeout);
    if (entry.clip && !entry.playing) {
      clipTimeout = setTimeout(() => {
        if (current === entry && attempt === playAttempt && entry.wantsPlay && !entry.playing) {
          streamFailed(null);
        }
      }, CLIP_START_TIMEOUT_MS);
    }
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
    if (position >= PREVIEW_START_SECONDS) entry.fallbackSources.length = 0;
    if (jumped) {
      entry.tracker.seeking();
      emitSeek();
    }
    if (entry.tracker.update(position, node.duration)) entry.handlers?.onPlayed?.();
  }

  function streamFailed(error: MediaError | null) {
    clearTimeout(clipTimeout);
    const entry = current;
    if (!entry) return;
    const next = entry.fallbackSources.shift();
    if (next) {
      entry.src = next;
      entry.clip = true;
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
    if (entry.clip) node.pause();
    emit();
    entry.handlers?.onLoadError?.(error, entry.askedToPlay);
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
      clearTimeout(clipTimeout);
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
      if (!current || current.finding || node.ended || !node.paused || smart.active) return;
      current.playing = false;
      current.wantsPlay = false;
      emit();
    });
    listen("ended", ended);
    listen("error", () => streamFailed(node.error));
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

  async function findStream(entry: AudioEntry, findClip: () => Promise<string | null>) {
    const clip = await findClip();
    if (current !== entry) return "failed";
    entry.finding = false;
    if (clip) {
      entry.fallbackSources.unshift(entry.src);
      entry.src = clip;
    }
    loadStream(entry);
    return lastPlayPromise;
  }

  function loadStream(entry: AudioEntry) {
    if (!node.isConnected) document.body.append(node);
    const { findClip } = entry;
    if (findClip && entry.wantsPlay) {
      entry.findClip = undefined;
      entry.finding = true;
      node.removeAttribute("src");
      // Safari only lets audio start after the search if this tap already loaded the element.
      node.load();
      lastPlayPromise = findStream(entry, findClip);
      emit();
      return;
    }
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
      options: AudioHandlers &
        AudioSources & {
          autoplay?: boolean;
          duration?: number;
          startAt?: number;
          canTranscode?: boolean;
          fullSong?: boolean;
        },
    ) {
      const { onEnd, onStart, onLoadError, onPlayBlocked } = options;
      const sources = playbackSources(options);
      const { src } = sources;
      const wholeSong = !options.isPreview || options.fullSong || options.fullPreviewSrc;
      const onPlayed = wholeSong ? options.onPlayed : undefined;
      const autoplay = options.autoplay ?? true;
      const startAt = options.startAt ?? 0;
      const loudness = takeLoudnessFor(src);
      const cachedLufs = loudnessCache.get(src);
      const entry: AudioEntry = {
        ...sources,
        duration: options.duration ?? 0,
        wantsPlay: autoplay,
        askedToPlay: autoplay,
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
      current.askedToPlay = true;
      current.loading = !current.loaded;
      if (current.finding) return emit();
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
      current.askedToPlay = false;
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
    // Slower or faster playback with the pitch kept. The default rate carries it over a new src.
    setPlaybackRate(rate: number) {
      const next = Number.isFinite(rate) && rate > 0 ? rate : 1;
      node.preservesPitch = true;
      node.defaultPlaybackRate = next;
      node.playbackRate = next;
    },
    unload() {
      clearTimeout(clipTimeout);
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
