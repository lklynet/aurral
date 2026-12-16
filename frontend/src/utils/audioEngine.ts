import { createSmartRepeat, type SmartRepeatView } from "./smartRepeat/player.ts";
import { createPlayTracker } from "./playTracker.ts";
import { API_BASE_URL } from "./api/core.ts";
import type { GaplessRun, RunTrack, StreamPlan } from "./gaplessStream.ts";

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
  gapless: boolean;
  isPreview: boolean;
  canTranscode: boolean;
  probing: boolean;
  segment: RunTrack | null;
};

type GaplessOptions = {
  gapless?: boolean;
  duration?: number;
  canTranscode?: boolean;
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
const PLAN_CACHE_SIZE = 200;
const PLAN_TTL_MS = 10 * 60_000;
const TRACK_STREAM = /\/(?:library\/(?:file-)?stream|playlists\/stream)\//;

let gaplessModule: Promise<typeof import("./gaplessStream.ts")> | null = null;
const loadGapless = () => {
  gaplessModule ??= import("./gaplessStream.ts").catch((error: unknown) => {
    gaplessModule = null;
    throw error;
  });
  return gaplessModule;
};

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

function isPlayerStream(src: string) {
  if (!isOwnStream(src)) return false;
  const url = new URL(src, window.location.href);
  return TRACK_STREAM.test(url.pathname) && !url.searchParams.has("format");
}

function hasMediaSource() {
  return ["MediaSource", "ManagedMediaSource"].some(
    (name) => typeof Reflect.get(window, name) === "function",
  );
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
  let run: GaplessRun | null = null;
  let queued: AudioEntry | null = null;
  let adoptable: AudioEntry | null = null;
  let gaplessApi: Awaited<ReturnType<typeof loadGapless>> | null = null;
  const plans = new Map<string, { at: number; plan: Promise<StreamPlan | null> }>();
  const failedGapless = new Set<string>();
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

  const entryDuration = (entry: AudioEntry) => {
    if (entry.segment) return entry.segment.plan.length;
    return Number.isFinite(node.duration) ? node.duration : entry.duration;
  };

  const entryPosition = () =>
    current?.segment && run ? run.position() : (smart.position ?? (node.currentTime || 0));

  const readSnapshot = (): AudioSnapshot => {
    if (!current) return IDLE_SNAPSHOT;
    return {
      isLoading: current.loading,
      isPlaying: current.playing,
      isStarting: current.wantsPlay && !current.playing,
      smartRepeat: smart.view,
      duration: entryDuration(current),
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
    if (entry.segment || entry.startAt <= 0 || node.readyState < HAVE_METADATA) return;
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
    if (jumped) {
      entry.tracker.seeking();
      emitSeek();
    }
    if (entry.tracker.update(position, entryDuration(entry))) entry.handlers?.onPlayed?.();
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
        if (outputSnapshot.airplayWireless) leaveRun();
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
      if (!current || current.probing || node.ended || !node.paused || smart.active) return;
      current.playing = false;
      current.wantsPlay = false;
      emit();
    });
    listen("ended", () => {
      if (!run) ended();
    });
    listen("error", () => {
      const entry = current;
      if (!entry) return;
      if (entry.fallbackSrc && !entry.started) {
        entry.src = entry.fallbackSrc;
        entry.fallbackSrc = undefined;
        entry.startAt = 0;
        if (entry.handlers) entry.handlers.onPlayed = undefined;
        loadFile(entry);
        return;
      }
      if (entry.segment) {
        // The bad data may be the queued track's, already appended to the same buffer.
        if (queued?.segment) failedGapless.add(queued.src);
        failedGapless.add(entry.src);
        leaveRun();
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
      trackTime(entryPosition(), false);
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

  const discardLoudness = () => {
    if (!preloaded) return;
    preloaded.loudness?.controller.abort();
    preloaded = null;
  };

  const dropQueued = () => {
    const entry = queued;
    if (!entry) return;
    queued = null;
    if (entry.segment) run?.dequeue();
  };

  const discardPreload = () => {
    discardLoudness();
    dropQueued();
  };

  const takeLoudnessFor = (src: string) => {
    const upcoming = preloaded?.src === src ? preloaded : null;
    const loudness = upcoming?.loudness ?? (current?.src === src ? current.loudness : null);
    if (upcoming) upcoming.loudness = null;
    discardLoudness();
    if (current?.loudness !== loudness) current?.loudness?.controller.abort();
    return loudness;
  };

  const createEntry = (
    src: string,
    options: GaplessOptions & {
      autoplay?: boolean;
      startAt?: number;
      isPreview?: boolean;
      fallbackSrc?: string;
    },
  ): AudioEntry => {
    const cachedLufs = loudnessCache.get(src);
    const autoplay = options.autoplay ?? true;
    return {
      fallbackSrc: options.fallbackSrc,
      src,
      duration: options.duration ?? 0,
      wantsPlay: autoplay,
      startAt: options.startAt ?? 0,
      loaded: false,
      loading: autoplay,
      playing: false,
      started: false,
      handlers: null,
      gain: cachedLufs === undefined ? null : levelingGain(cachedLufs),
      loudness: null,
      tracker: createPlayTracker(),
      gapless: options.gapless ?? false,
      isPreview: options.isPreview ?? false,
      canTranscode: options.canTranscode ?? false,
      probing: false,
      segment: null,
    };
  };

  function loadFile(entry: AudioEntry) {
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

  const gaplessCandidate = (entry: AudioEntry) =>
    entry.gapless &&
    !entry.isPreview &&
    !smartRepeat &&
    !outputSnapshot.airplayWireless &&
    !failedGapless.has(entry.src) &&
    hasMediaSource() &&
    isPlayerStream(entry.src);

  function planFor(src: string) {
    const cached = plans.get(src);
    if (cached && Date.now() - cached.at < PLAN_TTL_MS) return cached.plan;
    const entry = {
      at: Date.now(),
      plan: loadGapless()
        .then((api) => {
          gaplessApi = api;
          return api.resolvePlan(src, node);
        })
        .catch(() => {
          if (plans.get(src) === entry) plans.delete(src);
          return null;
        }),
    };
    plans.delete(src);
    plans.set(src, entry);
    const oldest = plans.keys().next().value;
    if (plans.size > PLAN_CACHE_SIZE && oldest !== undefined) plans.delete(oldest);
    return entry.plan;
  }

  function destroyRun() {
    if (!run) return;
    const ending = run;
    run = null;
    ending.destroy();
    if (queued) {
      queued.segment = null;
      queued = null;
    }
    adoptable = null;
  }

  function leaveRun(position = entryPosition()) {
    const entry = current;
    if (!entry?.segment) return;
    destroyRun();
    entry.segment = null;
    entry.startAt = position;
    entry.loaded = false;
    loadFile(entry);
  }

  function runFailed(owner: GaplessRun, track: RunTrack) {
    if (run !== owner) return;
    if (queued?.segment === track) {
      failedGapless.add(queued.src);
      dropQueued();
      return;
    }
    if (current?.segment !== track) return;
    failedGapless.add(current.src);
    leaveRun();
  }

  function crossBoundary(track: RunTrack) {
    const finished = current;
    const entry = queued;
    if (!finished?.segment || entry?.segment !== track) return;
    queued = null;
    const length = finished.segment.plan.length;
    if (finished.tracker.update(length, length)) finished.handlers?.onPlayed?.();
    finished.playing = false;
    finished.wantsPlay = false;
    Object.assign(entry, {
      wantsPlay: true,
      playing: !node.paused,
      loaded: true,
      loading: false,
      started: true,
      // One leveling gain for the whole run, like album leveling. Switching it here
      // would land late and step the volume mid-transition.
      gain: finished.gain,
    });
    current = entry;
    adoptable = entry;
    smart.setTrack(entry.src, entry.canTranscode);
    finished.handlers?.onEnd?.();
    if (adoptable === entry) {
      // The queue moved on without this track, so end the run as a plain track would.
      adoptable = null;
      destroyRun();
      current = finished;
      finished.segment = null;
      finished.loaded = false;
      node.removeAttribute("src");
      node.load();
    }
    emit();
  }

  function openRun(entry: AudioEntry, plan: StreamPlan) {
    const api = gaplessApi;
    if (!api) return loadFile(entry);
    destroyRun();
    if (!node.isConnected) document.body.append(node);
    node.muted = muted;
    node.crossOrigin = null;
    let created: GaplessRun;
    try {
      created = api.createGaplessRun(node, plan, entry.startAt, {
        onBoundary: crossBoundary,
        onEnd: () => {
          if (run === created) ended();
        },
        onError: (track) => runFailed(created, track),
      });
    } catch {
      return loadFile(entry);
    }
    run = created;
    entry.segment = created.current;
    applyVolume();
    lastPlayPromise = attemptPlay(entry);
    emit();
  }

  function startStream(entry: AudioEntry) {
    if (!entry.wantsPlay || !gaplessCandidate(entry)) return loadFile(entry);
    entry.probing = true;
    entry.loading = true;
    node.removeAttribute("src");
    node.load();
    emit();
    lastPlayPromise = planFor(entry.src).then((plan) => {
      if (current !== entry) return "failed";
      entry.probing = false;
      if (!plan || (entry.startAt > 0 && !plan.fragmented)) loadFile(entry);
      else if (entry.wantsPlay) openRun(entry, plan);
      else {
        entry.loading = false;
        emit();
        return "paused";
      }
      return lastPlayPromise;
    });
  }

  function enqueue(src: string, options: GaplessOptions) {
    if (queued?.src === src) return;
    dropQueued();
    const owner = run;
    if (!owner || !current?.segment || current.src === src) return;
    const entry = createEntry(src, options);
    if (!gaplessCandidate(entry)) return;
    queued = entry;
    void planFor(src).then((plan) => {
      if (queued !== entry || run !== owner) return;
      entry.segment = plan && owner.canJoin(plan) ? owner.enqueue(plan) : null;
      if (!entry.segment) queued = null;
    });
  }

  function adopt(
    entry: AudioEntry,
    options: AudioHandlers & { autoplay?: boolean; startAt?: number; duration?: number },
  ) {
    adoptable = null;
    const { onEnd, onStart, onPlayed, onLoadError, onPlayBlocked } = options;
    entry.handlers = { onEnd, onStart, onPlayed, onLoadError, onPlayBlocked };
    entry.duration = options.duration ?? entry.duration;
    entry.loudness = takeLoudnessFor(entry.src);
    if (options.autoplay === false) {
      entry.wantsPlay = false;
      entry.playing = false;
      node.pause();
    }
    if ((options.startAt ?? 0) > 0) run?.seek(options.startAt ?? 0);
    entry.handlers.onStart?.();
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
      // AirPlay can't play a MediaSource, so the current track goes back to its file first.
      leaveRun();
      outputNode.webkitShowPlaybackTargetPicker();
      return true;
    },
    load(
      options: AudioHandlers &
        GaplessOptions & {
          src: string;
          isPreview?: boolean;
          fullPreviewSrc?: string;
          autoplay?: boolean;
          startAt?: number;
        },
    ) {
      const { onEnd, onStart, onLoadError, onPlayBlocked } = options;
      const src = options.fullPreviewSrc ?? options.src;
      const onPlayed = options.isPreview && !options.fullPreviewSrc ? undefined : options.onPlayed;
      if (adoptable && adoptable === current && adoptable.src === src) {
        adopt(adoptable, options);
        return;
      }
      destroyRun();
      const loudness = takeLoudnessFor(src);
      const entry = createEntry(src, {
        ...options,
        fallbackSrc: options.fullPreviewSrc ? options.src : undefined,
      });
      entry.handlers = { onEnd, onStart, onPlayed, onLoadError, onPlayBlocked };
      entry.loudness = loudness;
      smart.setTrack(!entry.isPreview && isOwnStream(src) ? src : null, entry.canTranscode);
      current = entry;
      requestLoudness(entry);
      levelWhenKnown(entry);
      startStream(entry);
    },
    setSmartRepeat(enabled: boolean) {
      smartRepeat = enabled;
      // Smart repeat works on the file's own timeline, so it can't run inside a gapless run.
      if (enabled) leaveRun();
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
    preload(src: string, options: GaplessOptions = {}) {
      if (!src) return;
      if (current?.src !== src && preloaded?.src !== src) {
        discardLoudness();
        preloaded = { src, loudness: null };
        requestLoudness(preloaded);
      }
      enqueue(src, options);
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
      if (current.probing) return emit();
      if (!node.src) return startStream(current);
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
      if (current.probing) {
        current.startAt = target;
        emitSeek();
        return;
      }
      if (current.segment && run) {
        current.tracker.seeking();
        if (!run.seek(target)) leaveRun(target);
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
      return entryPosition();
    },
    getBufferedEnd() {
      if (!current) return 0;
      if (current.segment && run) return run.bufferedEnd();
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
      destroyRun();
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
