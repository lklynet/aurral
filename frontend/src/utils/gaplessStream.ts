import { isRecord } from "../../../lib/isRecord.ts";

type GaplessInfo = {
  codec: string;
  sampleRate: number;
  delay: number;
  samples: number;
};

export type StreamPlan = {
  url: string;
  mime: string;
  rate: number;
  delay: number;
  length: number;
  fragmented: boolean;
};

type MediaSourceSupport = {
  isTypeSupported: (mime: string) => boolean;
  managed: boolean;
  webkit: boolean;
  create: () => MediaSource;
};

export type RunTrack = {
  readonly plan: StreamPlan;
  readonly start: number;
  readonly end: number;
};

type GaplessRunHandlers = {
  onBoundary: (track: RunTrack) => void;
  onEnd: () => void;
  onError: (track: RunTrack, error: unknown) => void;
};

export type GaplessRun = ReturnType<typeof createGaplessRun>;

type MediaSourceConstructor = {
  new (): MediaSource;
  isTypeSupported: (mime: string) => boolean;
};

type WebKitMedia = HTMLMediaElement & {
  webkitShowPlaybackTargetPicker?: () => void;
  disableRemotePlayback: boolean;
};

type SeekIndex = {
  init: ArrayBuffer;
  size: number;
  timescale: number;
  fragments: { time: number; offset: number }[];
};

type Track = RunTrack & {
  offset: number;
  size: number;
  done: boolean;
  opened: boolean;
  init: ArrayBuffer | null;
  pending: ArrayBuffer | null;
  index: Promise<SeekIndex> | null;
};

const MP3_DECODER_DELAY = 529;
const AAC_FRAME = 1024;
const CODECS = new Set(["fLaC", "alac", "mp4a.40.2"]);
const AHEAD_SECONDS = 30;
const BEHIND_SECONDS = 10;
const CHUNK_BYTES = 512 * 1024;
const HOLE_SECONDS = 0.1;
const END_WAIT_MS = 500;
const STALL_WAIT_MS = 2000;

function withParam(src: string, name: string, value: string) {
  const url = new URL(src, window.location.href);
  url.searchParams.set(name, value);
  return url.href;
}

const isSourceConstructor = (value: unknown): value is MediaSourceConstructor =>
  typeof value === "function" && typeof Reflect.get(value, "isTypeSupported") === "function";

function mediaSourceSupport(node: HTMLMediaElement): MediaSourceSupport | null {
  const standard: unknown = Reflect.get(window, "MediaSource");
  const managed = !isSourceConstructor(standard);
  const Source: unknown = managed ? Reflect.get(window, "ManagedMediaSource") : standard;
  if (!isSourceConstructor(Source)) return null;
  return {
    isTypeSupported: (mime) => Source.isTypeSupported(mime),
    managed,
    webkit: typeof (node as WebKitMedia).webkitShowPlaybackTargetPicker === "function",
    create: () => new Source(),
  };
}

type Planner = (url: string, mime: string, delay: number, fragmented: boolean) => StreamPlan;

function planMp3(src: string, info: GaplessInfo, support: MediaSourceSupport, plan: Planner) {
  // Chromium's MP3 parser drops the 529-sample decoder delay itself. WebKit's accepts
  // audio/mpeg but discards every frame placed before zero, so MP3 stays off MSE there.
  if (support.webkit) return null;
  if (info.delay >= MP3_DECODER_DELAY && support.isTypeSupported("audio/mpeg")) {
    return plan(src, "audio/mpeg", info.delay - MP3_DECODER_DELAY, false);
  }
  const mime = 'audio/mp4; codecs="mp3"';
  return support.isTypeSupported(mime)
    ? plan(withParam(src, "format", "fmp4"), mime, info.delay, true)
    : null;
}

function planStream(src: string, info: GaplessInfo | null, support: MediaSourceSupport) {
  if (!info || info.sampleRate <= 0 || info.samples <= 0 || info.delay < 0) return null;
  const rate = info.sampleRate;
  const plan: Planner = (url, mime, delay, fragmented) => ({
    url,
    mime,
    rate,
    delay: delay / rate,
    length: info.samples / rate,
    fragmented,
  });
  if (info.codec === "mp3") return planMp3(src, info, support, plan);
  if (!CODECS.has(info.codec)) return null;
  const mime = `audio/mp4; codecs="${info.codec}"`;
  return support.isTypeSupported(mime)
    ? plan(withParam(src, "format", "fmp4"), mime, info.delay, true)
    : null;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value);

function readInfo(body: unknown): GaplessInfo | null {
  const info = isRecord(body) ? body.gapless : null;
  if (!isRecord(info)) return null;
  const { codec, sampleRate, delay, samples } = info;
  if (typeof codec !== "string" || !isCount(sampleRate)) return null;
  if (!isCount(delay) || !isCount(samples)) return null;
  return { codec, sampleRate, delay, samples };
}

export async function resolvePlan(src: string, node: HTMLMediaElement) {
  const support = mediaSourceSupport(node);
  if (!support) return null;
  const response = await fetch(withParam(src, "gapless", "1"), {
    credentials: "same-origin",
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Gapless lookup failed with ${response.status}`);
  return planStream(src, readInfo(await response.json()), support);
}

function* boxes(view: DataView, start: number, end: number) {
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    let header = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return;
    const type = String.fromCharCode(
      view.getUint8(at + 4),
      view.getUint8(at + 5),
      view.getUint8(at + 6),
      view.getUint8(at + 7),
    );
    yield { type, body: at + header, end: at + size };
    at += size;
  }
}

function findBox(view: DataView, start: number, end: number, path: string[]) {
  let scope = { body: start, end };
  for (const type of path) {
    const found = [...boxes(view, scope.body, scope.end)].find((box) => box.type === type);
    if (!found) return null;
    scope = found;
  }
  return scope;
}

function readTimescale(init: ArrayBuffer) {
  const view = new DataView(init);
  const mdhd = findBox(view, 0, view.byteLength, ["moov", "trak", "mdia", "mdhd"]);
  if (!mdhd) return null;
  const version = view.getUint8(mdhd.body);
  const timescale = view.getUint32(mdhd.body + (version === 1 ? 20 : 12));
  return timescale > 0 ? timescale : null;
}

function readFragments(mfra: ArrayBuffer) {
  const view = new DataView(mfra);
  const tfra = findBox(view, 0, view.byteLength, ["mfra", "tfra"]);
  if (!tfra) return [];
  const wide = view.getUint8(tfra.body) === 1;
  const sizes = view.getUint32(tfra.body + 8);
  const skip = ((sizes >> 4) & 3) + ((sizes >> 2) & 3) + (sizes & 3) + 3;
  const count = view.getUint32(tfra.body + 12);
  const read = (at: number) => (wide ? Number(view.getBigUint64(at)) : view.getUint32(at));
  const step = wide ? 8 : 4;
  const fragments: { time: number; offset: number }[] = [];
  let at = tfra.body + 16;
  for (let index = 0; index < count && at + 2 * step + skip <= tfra.end; index += 1) {
    fragments.push({ time: read(at), offset: read(at + step) });
    at += 2 * step + skip;
  }
  return fragments;
}

async function fetchBytes(url: string, range: string, signal?: AbortSignal) {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { Range: range },
    signal,
  });
  const whole = response.status === 200 && range.startsWith("bytes=0-");
  if (response.status !== 206 && !whole) {
    await response.body?.cancel();
    throw new Error(`Audio request failed with ${response.status}`);
  }
  const total = Number(/\/(\d+)$/.exec(response.headers.get("Content-Range") ?? "")?.[1]);
  const data = await response.arrayBuffer();
  return { data, size: whole || !(total > 0) ? data.byteLength : total };
}

async function loadSeekIndex(url: string): Promise<SeekIndex> {
  const tail = await fetchBytes(url, "bytes=-16");
  const view = new DataView(tail.data);
  if (view.byteLength < 16 || view.getUint32(4) !== 0x6d66726f) throw new Error("No mfra");
  const mfra = await fetchBytes(url, `bytes=-${view.getUint32(12)}`);
  const fragments = readFragments(mfra.data);
  const first = fragments[0];
  if (!first) throw new Error("No fragments");
  const init = await fetchBytes(url, `bytes=0-${first.offset - 1}`);
  const timescale = readTimescale(init.data);
  if (!timescale) throw new Error("No timescale");
  return { init: init.data, size: tail.size, timescale, fragments };
}

function isQuota(error: unknown) {
  return error instanceof Error && error.name === "QuotaExceededError";
}

export function createGaplessRun(
  node: HTMLMediaElement,
  first: StreamPlan,
  startAt: number,
  handlers: GaplessRunHandlers,
) {
  const support = mediaSourceSupport(node);
  if (!support) throw new Error("MediaSource is unavailable");
  const { webkit } = support;
  const source = support.create();
  const url = URL.createObjectURL(source);
  // Place every track half a sample late, so engines that keep times in whole
  // microseconds (Firefox) don't drop the first sample of each track.
  const half = 0.5 / first.rate;
  const track = (plan: StreamPlan, start: number): Track => ({
    plan,
    start,
    end: start + plan.length,
    offset: 0,
    size: Number.POSITIVE_INFINITY,
    done: false,
    opened: false,
    init: null,
    pending: null,
    index: null,
  });
  let current = track(first, half);
  let next: Track | null = null;
  let buffer: SourceBuffer | null = null;
  let controller = new AbortController();
  let chain: Promise<unknown> = Promise.resolve();
  let generation = 0;
  let busy = false;
  let destroyed = false;
  let streaming = !support.managed;
  let endCalled = false;
  let finished = false;
  let endSince = 0;
  let stallSince = 0;
  let boundaryTimer: ReturnType<typeof setTimeout> | undefined;

  if (support.managed) (node as WebKitMedia).disableRemotePlayback = true;
  node.src = url;

  const updateEnd = () =>
    new Promise<void>((resolve) => {
      if (!buffer?.updating) return resolve();
      buffer.addEventListener("updateend", () => resolve(), { once: true });
    });

  const exclusive = <T>(operation: () => Promise<T> | T) => {
    const result = chain.then(async () => {
      await updateEnd();
      return operation();
    });
    chain = result.catch(() => {});
    return result;
  };

  const fail = (failed: RunTrack, error: unknown) => {
    if (!destroyed) handlers.onError(failed, error);
  };

  function ranges() {
    const list: [number, number][] = [];
    const buffered = buffer?.buffered;
    if (!buffered) return list;
    for (let index = 0; index < buffered.length; index += 1) {
      const start = buffered.start(index);
      const end = buffered.end(index);
      const last = list.at(-1);
      // WebKit trims lossy audio by whole frames, leaving tiny holes between tracks.
      if (last && start - last[1] < HOLE_SECONDS) last[1] = Math.max(last[1], end);
      else list.push([start, end]);
    }
    return list;
  }

  const rangeAt = (time: number) =>
    ranges().find(([start, end]) => start - HOLE_SECONDS <= time && end > time);

  function bufferedAhead() {
    const time = node.currentTime;
    const range = rangeAt(time);
    return range ? range[1] - time : 0;
  }

  function reopen() {
    if (!buffer || source.readyState !== "ended") return;
    // Setting timestampOffset reopens an ended MediaSource; abort() alone throws.
    const offset = buffer.timestampOffset;
    buffer.timestampOffset = offset;
  }

  function raiseDuration(end: number) {
    if (!buffer || buffer.updating || source.readyState !== "open") return;
    if (!(source.duration >= end)) {
      try {
        source.duration = end;
      } catch {}
    }
  }

  // WebKit drops every frame that starts before the append window instead of trimming it,
  // which loses most of the frame holding a track's first sample. Moving the track by the
  // priming's remainder starts that frame on the window: a few priming samples play
  // instead of the song's first 20 ms going missing.
  const webkitShift = (plan: StreamPlan) =>
    webkit ? (Math.round(plan.delay * plan.rate) % AAC_FRAME) / plan.rate : 0;

  const offsetOf = (target: Track) => target.start - target.plan.delay + webkitShift(target.plan);

  function open(target: Track) {
    if (!buffer) return;
    reopen();
    buffer.abort();
    if (target.plan.delay > 0) {
      buffer.appendWindowEnd = Number.POSITIVE_INFINITY;
      // WebKit also drops a frame starting exactly on the window when rounding puts it
      // a hair before.
      buffer.appendWindowStart = target.start - (webkit ? half : 0);
      buffer.appendWindowEnd = target.end;
    }
    // Lossless tracks have no padding to trim. WebKit drops whole frames at the window
    // edges, so they skip the window and rely on the offset alone.
    buffer.timestampOffset = offsetOf(target);
    target.opened = true;
  }

  async function evict(keep: number) {
    const range = ranges()[0];
    const to = node.currentTime - keep;
    if (!buffer || !range || to - range[0] < 5) return;
    await exclusive(async () => {
      buffer?.remove(0, to);
      await updateEnd();
    });
  }

  async function append(data: ArrayBuffer) {
    await exclusive(async () => {
      reopen();
      buffer?.appendBuffer(data);
      await updateEnd();
    });
  }

  async function fetchChunk(target: Track) {
    const last = Math.min(target.size, target.offset + CHUNK_BYTES) - 1;
    const range = `bytes=${target.offset}-${last}`;
    const { data, size } = await fetchBytes(target.plan.url, range, controller.signal);
    target.size = size;
    return data;
  }

  const stale = (ticket: number) => ticket !== generation || destroyed;

  function unfinished() {
    if (!current.done) return current;
    return next && !next.done ? next : null;
  }

  async function appendNext(target: Track, ticket: number) {
    if (!target.opened) await exclusive(() => open(target));
    if (target.init) {
      await append(target.init);
      target.init = null;
      return;
    }
    const data = target.pending ?? (await fetchChunk(target));
    if (stale(ticket)) return;
    // Kept until appended, so a full buffer retries the same bytes instead of skipping them.
    target.pending = data;
    await append(data);
    target.pending = null;
    target.offset += data.byteLength;
    target.done = target.offset >= target.size;
  }

  async function pump() {
    if (busy || destroyed || !buffer || !streaming) return;
    busy = true;
    const ticket = generation;
    const wanted = () => (stale(ticket) || !streaming ? null : unfinished());
    let target = wanted();
    try {
      while (target && bufferedAhead() < AHEAD_SECONDS) {
        await evict(BEHIND_SECONDS);
        await appendNext(target, ticket);
        target = wanted();
      }
    } catch (error) {
      if (isQuota(error)) await evict(2).catch(() => {});
      else if (target && !stale(ticket)) fail(target, error);
    } finally {
      busy = false;
      if (ticket !== generation) void pump();
    }
  }

  function restart() {
    generation += 1;
    controller.abort();
    controller = new AbortController();
    endCalled = false;
    finished = false;
    endSince = 0;
  }

  const indexFor = (target: Track) => {
    target.index ??= loadSeekIndex(target.plan.url).catch((error: unknown) => {
      target.index = null;
      throw error;
    });
    return target.index;
  };

  async function seekTo(time: number) {
    restart();
    const ticket = generation;
    node.currentTime = time;
    try {
      const index = await indexFor(current);
      if (stale(ticket)) return;
      await exclusive(async () => {
        if (!buffer) return;
        reopen();
        buffer.abort();
        if (buffer.buffered.length) {
          const end = Number.isFinite(source.duration) ? source.duration : Infinity;
          buffer.remove(0, end);
          await updateEnd();
        }
      });
      if (stale(ticket)) return;
      const mediaTime = (time - offsetOf(current)) * index.timescale;
      const fragment =
        index.fragments.findLast((entry) => entry.time <= mediaTime) ?? index.fragments[0];
      Object.assign(current, {
        offset: fragment?.offset ?? 0,
        size: index.size,
        done: false,
        opened: false,
        init: index.init,
        pending: null,
      });
      if (next)
        Object.assign(next, { offset: 0, done: false, opened: false, init: null, pending: null });
      void pump();
    } catch (error) {
      if (!stale(ticket)) fail(current, error);
    }
  }

  function finish() {
    if (finished || destroyed) return;
    finished = true;
    handlers.onEnd();
  }

  function watchEnd(time: number) {
    if (!current.done) return;
    if (!endCalled && current.end - time < 2 && buffer && !buffer.updating) {
      endCalled = true;
      void exclusive(() => {
        if (source.readyState === "open" && !next) source.endOfStream();
      });
    }
    // Chrome can hold `ended` long after the last sample has played.
    if (endCalled && !node.paused && time >= current.end - 0.05) {
      endSince ||= performance.now();
      if (performance.now() - endSince > END_WAIT_MS) finish();
    } else {
      endSince = 0;
    }
  }

  function watchStall(time: number) {
    const stalled =
      !node.paused && !busy && node.readyState < 3 && !rangeAt(time) && time < current.end - 0.1;
    if (!stalled || (!current.offset && !current.done)) {
      stallSince = 0;
      return;
    }
    stallSince ||= performance.now();
    if (performance.now() - stallSince < STALL_WAIT_MS) return;
    stallSince = 0;
    // The browser dropped data we had appended (ManagedMediaSource does under memory pressure).
    if (current.plan.fragmented) void seekTo(time);
    else fail(current, new Error("Buffered audio was evicted"));
  }

  function enter(entered: Track) {
    current = entered;
    next = null;
    handlers.onBoundary(entered);
  }

  function tick() {
    if (destroyed) return;
    const time = node.currentTime;
    const ticket = generation;
    if (next && time >= next.start - 0.002) enter(next);
    if (stale(ticket)) return;
    if (!next) watchEnd(time);
    watchStall(time);
    clearTimeout(boundaryTimer);
    const wait = next ? (next.start - time) / (node.playbackRate || 1) : Infinity;
    if (wait < 1.5) boundaryTimer = setTimeout(tick, Math.max(0, wait * 1000) + 1);
    void pump();
  }

  const onEnded = () => {
    if (!next) finish();
  };
  const onStartStreaming = () => {
    streaming = true;
    void pump();
  };
  const onEndStreaming = () => {
    streaming = false;
  };
  node.addEventListener("timeupdate", tick);
  node.addEventListener("ended", onEnded);
  source.addEventListener("startstreaming", onStartStreaming);
  source.addEventListener("endstreaming", onEndStreaming);
  const interval = setInterval(tick, 250);

  source.addEventListener(
    "sourceopen",
    () => {
      if (destroyed) return;
      try {
        buffer = source.addSourceBuffer(first.mime);
      } catch (error) {
        fail(current, error);
        return;
      }
      if (support.managed) {
        streaming = Boolean((source as MediaSource & { streaming?: boolean }).streaming ?? true);
      }
      raiseDuration(current.end);
      if (startAt > 0) void seekTo(current.start + Math.min(startAt, current.plan.length - 0.01));
      else void pump();
    },
    { once: true },
  );

  function dequeue() {
    const dropped = next;
    if (!dropped) return;
    next = null;
    restart();
    void exclusive(async () => {
      if (!buffer || !dropped.opened) return;
      reopen();
      buffer.abort();
      buffer.remove(dropped.start, Infinity);
      await updateEnd();
    })
      .catch((error: unknown) => fail(current, error))
      .finally(() => void pump());
  }

  function enqueue(plan: StreamPlan): RunTrack | null {
    // Once the stream is ended, the browser may already have stopped at its end, and
    // appending more won't start it again. That track then follows as a plain next track.
    if (endCalled) return null;
    dequeue();
    const queued = track(plan, current.end);
    next = queued;
    void exclusive(() => raiseDuration(queued.end));
    void pump();
    return queued;
  }

  return {
    get current(): RunTrack {
      return current;
    },
    get next(): RunTrack | null {
      return next;
    },
    canJoin(plan: StreamPlan) {
      return plan.mime === first.mime;
    },
    enqueue,
    dequeue,
    position() {
      return Math.min(current.plan.length, Math.max(0, node.currentTime - current.start));
    },
    bufferedEnd() {
      const range = rangeAt(node.currentTime);
      if (!range) return 0;
      return Math.min(current.plan.length, Math.max(0, range[1] - current.start));
    },
    seek(position: number) {
      const offset = Math.min(Math.max(0, position), Math.max(0, current.plan.length - 0.01));
      const time = current.start + offset;
      if (rangeAt(time)) {
        node.currentTime = time;
        return true;
      }
      if (!current.plan.fragmented) return false;
      void seekTo(time);
      return true;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      generation += 1;
      controller.abort();
      clearInterval(interval);
      clearTimeout(boundaryTimer);
      node.removeEventListener("timeupdate", tick);
      node.removeEventListener("ended", onEnded);
      source.removeEventListener("startstreaming", onStartStreaming);
      source.removeEventListener("endstreaming", onEndStreaming);
      if (support.managed) (node as WebKitMedia).disableRemotePlayback = false;
      URL.revokeObjectURL(url);
    },
  };
}
