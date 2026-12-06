import { InfiniteBeats } from "../../frontend/src/utils/smartRepeat/plan.ts";
import * as preparation from "../../frontend/src/utils/smartRepeat/prepare.ts";
import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import {
  createAudioEngine,
  flacFallback,
  levelingGain,
} from "../../frontend/src/utils/audioEngine.ts";

const emptyRanges = {
  length: 0,
  start: () => 0,
  end: () => 0,
};

class FakeAudio extends EventTarget {
  src = "";
  preload = "";
  currentTime = 0;
  duration = 180;
  paused = true;
  ended = false;
  seeking = false;
  volume = 1;
  muted = false;
  readyState = 0;
  isConnected = true;
  buffered = emptyRanges;
  played = emptyRanges;
  error = null;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  preservesPitch = false;
  playCalls = 0;
  resolvePlay?: () => void;

  remove() {
    this.isConnected = false;
  }
  setAttribute(_name: string, _value: string) {}
  playRejections: (() => void)[] = [];

  load() {
    this.readyState = 0;
    this.paused = true;
    this.ended = false;
  }

  play() {
    this.playCalls += 1;
    this.paused = false;
    return new Promise<void>((resolve, reject) => {
      this.resolvePlay = resolve;
      this.playRejections.push(() => reject(new DOMException("Interrupted", "AbortError")));
    });
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }

  removeAttribute(name: string) {
    if (name === "src") this.src = "";
  }

  start() {
    this.readyState = 4;
    this.dispatchEvent(new Event("canplay"));
    this.dispatchEvent(new Event("playing"));
  }

  finish() {
    this.ended = true;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
    this.dispatchEvent(new Event("ended"));
  }
}

function setup() {
  const nodes: FakeAudio[] = [];
  const engine = createAudioEngine(() => {
    const node = new FakeAudio();
    nodes.push(node);
    return node as unknown as HTMLAudioElement;
  });
  engine.setLeveling(false);
  return { engine, nodes };
}

const flushPromises = () => new Promise<void>((resolve) => setImmediate(resolve));

const state = (engine: ReturnType<typeof createAudioEngine>) => {
  const { isPlaying, isStarting } = engine.getSnapshot();
  if (isPlaying) return "playing";
  return isStarting ? "starting" : "idle";
};

test("the active audio element stays mounted when the next track starts", () => {
  const { engine, nodes } = setup();
  let firstStarted = 0;
  let secondStarted = 0;

  engine.load({
    src: "/api/tracks/first",
    onStart: () => {
      firstStarted += 1;
    },
  });
  const active = nodes[0];
  assert.ok(active);
  active.start();

  engine.load({
    src: "/api/tracks/second",
    onStart: () => {
      secondStarted += 1;
    },
  });
  active.start();

  assert.equal(nodes.length, 1);
  assert.equal(active.src, "/api/tracks/second");
  assert.equal(active.playCalls, 2);
  assert.equal(firstStarted, 1);
  assert.equal(secondStarted, 1);
});

test("visualizer capture reads the current player on demand and tolerates blocked capture", (t) => {
  stubBrowserWindow(t);
  const stream = {} as MediaStream;
  const node = Object.assign(new FakeAudio(), {
    captureStream: vi.fn(() => stream),
    crossOrigin: null as string | null,
  });
  const engine = createAudioEngine(() => node as unknown as HTMLAudioElement);
  engine.setLeveling(false);
  assert.equal(engine.capturePlayback(), null);
  engine.load({ src: "/api/library/stream/1/2" });
  node.start();
  assert.equal(node.crossOrigin, "anonymous");
  assert.equal(node.captureStream.mock.calls.length, 0);
  assert.equal(engine.capturePlayback(), stream);

  node.captureStream.mockImplementation(() => {
    throw new DOMException("Cannot capture", "SecurityError");
  });
  engine.load({ src: "https://example.com/preview", isPreview: true });
  node.start();
  assert.equal(node.crossOrigin, null);
  assert.equal(engine.capturePlayback(), null);
  assert.equal(state(engine), "playing");
  assert.equal(node.playCalls, 2);
});

test("preloading the next track adds no audio element", () => {
  const { engine, nodes } = setup();

  engine.load({
    src: "/api/tracks/first",
    onEnd: () => {
      engine.load({ src: "/api/tracks/second" });
    },
  });
  const active = nodes[0];
  assert.ok(active);
  active.start();
  engine.preload("/api/tracks/second");

  active.finish();

  assert.equal(nodes.length, 1);
  assert.equal(active.src, "/api/tracks/second");
  assert.equal(active.playCalls, 2);
});

test("preparing the next preview waits for five seconds of listening and follows track changes", () => {
  const { engine, nodes } = setup();
  const prepare = vi.fn();
  engine.load({ src: "/first" });
  const node = nodes[0];
  assert.ok(node);
  const progress = (position: number) => {
    node.currentTime = position;
    node.dispatchEvent(new Event("timeupdate"));
  };
  node.start();
  const skipped = new AbortController();
  engine.afterListening(5, prepare, skipped.signal);
  progress(0);
  progress(4);
  skipped.abort();
  engine.load({ src: "/second" });
  node.start();
  engine.afterListening(5, prepare, new AbortController().signal);
  progress(0);
  progress(2);
  node.dispatchEvent(new Event("seeking"));
  progress(120);
  progress(122);
  engine.pause();
  engine.play();
  node.start();
  assert.equal(prepare.mock.calls.length, 0);
  progress(123);
  progress(125);
  assert.equal(prepare.mock.calls.length, 1);
});

test("the persistent element keeps normal pause, resume, seek, volume, and mute behavior", () => {
  const { engine, nodes } = setup();
  const seenPositions: number[] = [];
  const unsubscribeSeek = engine.subscribeSeek(() => {
    seenPositions.push(engine.getPosition());
  });
  engine.setVolume(0.4);
  engine.setMuted(true);

  engine.load({
    src: "/api/tracks/first",
    autoplay: false,
    duration: 181,
    startAt: 42,
  });
  const active = nodes[0];
  assert.ok(active);
  assert.equal(active.src, "");
  active.duration = NaN;
  active.dispatchEvent(new Event("loadstart"));
  assert.equal(engine.getSnapshot().isLoading, false);
  assert.equal(engine.getSnapshot().duration, 181);
  assert.equal(engine.getPosition(), 42);
  engine.seek(50);
  assert.deepEqual(seenPositions, [50]);
  assert.equal(state(engine), "idle");
  engine.play();
  assert.equal(active.src, "/api/tracks/first");
  active.duration = 180;
  active.readyState = 1;
  active.dispatchEvent(new Event("loadedmetadata"));
  active.dispatchEvent(new Event("canplay"));

  assert.equal(active.currentTime, 50);
  assert.equal(active.volume, 0.4);
  assert.equal(active.muted, true);
  assert.equal(engine.getSnapshot().duration, 180);
  assert.equal(state(engine), "starting");
  active.dispatchEvent(new Event("playing"));
  assert.equal(state(engine), "playing");
  engine.seek(75);
  assert.equal(active.currentTime, 75);
  assert.deepEqual(seenPositions, [50, 75]);
  engine.pause();
  assert.equal(state(engine), "idle");

  active.currentTime = 90;
  active.dispatchEvent(new Event("seeked"));
  assert.deepEqual(seenPositions, [50, 75, 90]);
  unsubscribeSeek();
  engine.seek(100);
  assert.deepEqual(seenPositions, [50, 75, 90]);
});

test("playback state stays truthful through every kind of pause", async () => {
  const { engine, nodes } = setup();
  const seen: string[] = [];
  engine.subscribe(() => {
    if (seen.at(-1) !== state(engine)) seen.push(state(engine));
  });
  let next: string | null = "/api/tracks/second";
  const loadTrack = (src: string) =>
    engine.load({
      src,
      onEnd: () => {
        if (!next) return;
        const upcoming = next;
        next = null;
        loadTrack(upcoming);
      },
    });

  loadTrack("/api/tracks/first");
  const active = nodes[0];
  assert.ok(active);
  active.start();
  seen.length = 0;

  active.finish();
  active.dispatchEvent(new Event("canplay"));
  active.dispatchEvent(new Event("playing"));
  assert.deepEqual(seen, ["starting", "playing"]);

  active.pause();
  assert.equal(state(engine), "idle");
  engine.play();
  assert.equal(state(engine), "starting");
  active.dispatchEvent(new Event("pause"));
  active.playRejections.at(-2)?.();
  await flushPromises();
  assert.equal(state(engine), "starting");
  active.dispatchEvent(new Event("playing"));
  assert.equal(state(engine), "playing");

  active.finish();
  assert.equal(state(engine), "idle");
});

function stubBrowserWindow(t: import("vite-plus/test").TestContext) {
  vi.stubGlobal("window", {
    location: { href: "https://aurral.test/", origin: "https://aurral.test" },
  });
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

function stubDeferredLoudness(t: import("vite-plus/test").TestContext) {
  stubBrowserWindow(t);
  const answers: (() => void)[] = [];
  vi.stubGlobal(
    "fetch",
    (_url: string, { signal }: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        answers.push(() =>
          resolve(new Response(null, { headers: { "X-Aurral-Loudness": "-6.0" } })),
        );
      }),
  );
  return { answers, levelled: 0.5 * levelingGain(-6) };
}

test("a queued track is levelled only when its loudness arrives before it plays", async (t) => {
  const { answers, levelled } = stubDeferredLoudness(t);

  for (const [answeredAt, volume] of [
    ["before the track loads", levelled],
    ["while it is starting", levelled],
    ["after it started", 0.5],
  ] as const) {
    answers.length = 0;
    const { engine, nodes } = setup();
    engine.setLeveling(true);
    engine.setVolume(0.5);
    engine.load({ src: "https://aurral.test/api/tracks/first" });
    const active = nodes[0];
    assert.ok(active);
    active.start();
    engine.preload("https://aurral.test/api/tracks/second");
    const answerSecond = answers[1];
    assert.ok(answerSecond);

    if (answeredAt === "before the track loads") answerSecond();
    await flushPromises();
    engine.load({ src: "https://aurral.test/api/tracks/second" });
    if (answeredAt === "while it is starting") answerSecond();
    await flushPromises();
    active.start();
    if (answeredAt === "after it started") answerSecond();
    await flushPromises();

    assert.equal(answers.length, 2, answeredAt);
    assert.equal(active.volume, volume, answeredAt);
  }
});

test("replaying a track applies its cached loudness without another HEAD request", async (t) => {
  const { answers, levelled } = stubDeferredLoudness(t);
  const { engine, nodes } = setup();
  engine.setLeveling(true);
  engine.setVolume(0.5);
  const first = "https://aurral.test/api/tracks/first";

  engine.load({ src: first });
  const active = nodes[0];
  assert.ok(active);
  active.start();
  answers[0]?.();
  await flushPromises();
  assert.equal(active.volume, 0.5);

  engine.load({ src: "https://aurral.test/api/tracks/second" });
  assert.equal(answers.length, 2);
  engine.load({ src: first });
  assert.equal(answers.length, 2);
  assert.equal(active.volume, levelled);
  await flushPromises();

  assert.equal(active.volume, levelled);
});

test("repeat-one keeps loudness when the same src loads again", async (t) => {
  const { answers, levelled } = stubDeferredLoudness(t);
  const src = "https://aurral.test/api/tracks/repeated";

  for (const answeredAt of ["before the replay", "after the replay"] as const) {
    answers.length = 0;
    const { engine, nodes } = setup();
    engine.setLeveling(true);
    engine.setVolume(0.5);
    engine.load({
      src,
      onEnd: () => {
        engine.load({ src });
      },
    });
    const active = nodes[0];
    assert.ok(active);
    active.start();
    if (answeredAt === "before the replay") {
      answers[0]?.();
      await flushPromises();
    }

    active.finish();
    assert.equal(answers.length, 1, answeredAt);
    if (answeredAt === "before the replay") {
      assert.equal(active.volume, levelled, answeredAt);
    } else {
      assert.equal(active.volume, 0.5, answeredAt);
      answers[0]?.();
    }
    await flushPromises();

    assert.equal(active.volume, levelled, answeredAt);
  }
});

test("repeat-one retries loudness after a failed HEAD request", async (t) => {
  stubBrowserWindow(t);
  let calls = 0;
  vi.stubGlobal("fetch", () => {
    calls += 1;
    if (calls === 1) return Promise.reject(new Error("offline"));
    return Promise.resolve(new Response(null, { headers: { "X-Aurral-Loudness": "-6.0" } }));
  });
  const levelled = 0.5 * levelingGain(-6);
  const src = "https://aurral.test/api/tracks/retry";
  const { engine, nodes } = setup();
  engine.setLeveling(true);
  engine.setVolume(0.5);
  engine.load({
    src,
    onEnd: () => {
      engine.load({ src });
    },
  });
  const active = nodes[0];
  assert.ok(active);
  active.start();
  await flushPromises();
  assert.equal(calls, 1);
  assert.equal(active.volume, 0.5);

  active.finish();
  await flushPromises();
  assert.equal(calls, 2);
  assert.equal(active.volume, levelled);
});

test("the player shows the playable clip length when WebKit reports the full song duration", () => {
  const { engine, nodes } = setup();
  engine.load({ src: "/catalog/preview?artist=Radiohead&track=Airbag", isPreview: true });
  const active = nodes[0];
  assert.ok(active);
  active.duration = 201;
  active.start();
  assert.equal(engine.getSnapshot().duration, 30);
  active.duration = 18;
  active.dispatchEvent(new Event("durationchange"));
  assert.equal(engine.getSnapshot().duration, 18);

  engine.load({ src: "/api/library/stream/1/2" });
  active.duration = 201;
  active.start();
  assert.equal(engine.getSnapshot().duration, 201);
});

test("preview URLs skip loudness HEAD checks and loudness fetches do not follow redirects", async (t) => {
  stubBrowserWindow(t);
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(null));
  });

  const { engine } = setup();
  engine.setLeveling(true);
  engine.load({
    src: "https://aurral.test/api/deezer/preview?artist=Illiterates&track=Chip+Away",
  });
  engine.preload("https://aurral.test/api/deezer/preview/12345");
  engine.load({ src: "/catalog/preview?artist=Radiohead&track=Airbag", isPreview: true });
  engine.preload("/catalog/preview?artist=Radiohead&track=Let+Down");
  assert.equal(calls.length, 0);

  engine.load({ src: "https://aurral.test/api/library/stream/1/2" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.init?.redirect, "manual");
});

test("only Aurral streams fall back to FLAC, and only once", (t) => {
  stubBrowserWindow(t);

  assert.equal(
    flacFallback("https://aurral.test/api/library/stream/1/2?token=abc"),
    "https://aurral.test/api/library/stream/1/2?token=abc&format=flac",
  );
  assert.equal(flacFallback("https://aurral.test/api/library/stream/1/2?format=flac"), null);
  assert.equal(flacFallback("https://aurral.test/api/deezer/preview/12345"), null);
  assert.equal(flacFallback("/catalog/preview?artist=Radiohead&track=Airbag"), null);
  assert.equal(flacFallback("https://cdn.example/preview.mp3"), null);
});

test("audio engine switches output sinks and reports failure without corrupting state", async () => {
  const { engine: unsupported } = setup();
  assert.equal(unsupported.getOutputSnapshot().supportsSinkId, false);
  assert.equal(await unsupported.setSinkId("dac-1"), false);

  class SinkAudio extends FakeAudio {
    sinkId = "";
    sinkCalls: string[] = [];
    failNext = false;

    async setSinkId(id: string) {
      this.sinkCalls.push(id);
      if (this.failNext) {
        this.failNext = false;
        throw new DOMException("Device not found", "NotFoundError");
      }
      this.sinkId = id;
    }
  }

  const node = new SinkAudio();
  const engine = createAudioEngine(() => node as unknown as HTMLAudioElement);
  let notifications = 0;
  const unsubscribe = engine.subscribeOutput(() => {
    notifications += 1;
  });

  assert.equal(engine.getOutputSnapshot().supportsSinkId, true);
  assert.equal(engine.getOutputSnapshot().sinkId, "");

  assert.equal(await engine.setSinkId("dac-1"), true);
  assert.equal(engine.getOutputSnapshot().sinkId, "dac-1");
  assert.equal(notifications, 1);

  node.failNext = true;
  await assert.rejects(() => engine.setSinkId("gone-device"), /Device not found/);
  assert.equal(engine.getOutputSnapshot().sinkId, "dac-1");
  assert.equal(notifications, 1);

  assert.equal(await engine.setSinkId(""), true);
  assert.equal(engine.getOutputSnapshot().sinkId, "");
  assert.deepEqual(node.sinkCalls, ["dac-1", "gone-device", ""]);
  unsubscribe();
});

test("audio engine tracks Safari AirPlay availability and wireless target state", () => {
  class AirPlayAudio extends FakeAudio {
    pickerCalls = 0;
    webkitCurrentPlaybackTargetIsWireless = false;
    attributes = new Map<string, string>();

    setAttribute(name: string, value: string) {
      this.attributes.set(name, value);
    }

    webkitShowPlaybackTargetPicker() {
      this.pickerCalls += 1;
    }
  }

  const node = new AirPlayAudio();
  const engine = createAudioEngine(() => node as unknown as HTMLAudioElement);
  let notifications = 0;
  const unsubscribe = engine.subscribeOutput(() => {
    notifications += 1;
  });

  assert.equal(node.attributes.get("x-webkit-airplay"), "allow");
  assert.equal(engine.getOutputSnapshot().airplayAvailable, false);
  assert.equal(engine.getOutputSnapshot().airplayWireless, false);

  const availableEvent = Object.assign(new Event("webkitplaybacktargetavailabilitychanged"), {
    availability: "available",
  });
  node.dispatchEvent(availableEvent);
  assert.equal(engine.getOutputSnapshot().airplayAvailable, true);
  assert.equal(notifications, 1);

  assert.equal(engine.showAirPlayPicker(), true);
  assert.equal(node.pickerCalls, 1);

  node.webkitCurrentPlaybackTargetIsWireless = true;
  node.dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged"));
  assert.equal(engine.getOutputSnapshot().airplayWireless, true);
  assert.equal(notifications, 2);

  unsubscribe();
});

test("audio engine surfaces NotAllowedError as blocked on load and play", async () => {
  class AutoplayBlockedAudio extends FakeAudio {
    override play() {
      this.playCalls += 1;
      return Promise.reject(new DOMException("Autoplay blocked", "NotAllowedError"));
    }
  }

  const node = new AutoplayBlockedAudio();
  const engine = createAudioEngine(() => node as unknown as HTMLAudioElement);
  let blockedCallbacks = 0;

  engine.load({
    src: "/api/tracks/first",
    autoplay: true,
    onPlayBlocked: () => {
      blockedCallbacks += 1;
    },
  });
  assert.equal(await engine.waitForPlayResult(), "blocked");
  assert.equal(blockedCallbacks, 1);

  engine.play();
  assert.equal(await engine.waitForPlayResult(), "blocked");
  assert.equal(blockedCallbacks, 2);
});

function repeatFixture() {
  const clock = { currentTime: 0 };
  const starts = vi.fn();
  const stops = vi.fn();
  const gain = { value: 1 };
  const connectSource = vi.fn();
  vi.stubGlobal(
    "AudioContext",
    class {
      get currentTime() {
        return clock.currentTime;
      }
      createGain() {
        return { context: this, gain, connect() {}, disconnect() {} };
      }
      createBufferSource() {
        return { start: starts, stop: stops, connect: connectSource };
      }
    },
  );
  vi.stubGlobal(
    "AudioBuffer",
    class {
      duration = 790;
    },
  );
  const graph = new InfiniteBeats({
    overlap: 2,
    beats: [0, 30, 60, 61, 62],
    lastBranch: 61,
    jumps: [{ exit: 61, enter: 30, score: 1 }],
  });
  const track = {
    context: new globalThis.AudioContext(),
    buffer: new globalThis.AudioBuffer({ length: 1, sampleRate: 44100 }),
    graph,
  };
  return { track, clock, starts, stops, gain, connectSource };
}

test("smart repeat keeps the playing entry while preparing and hands off without another play event", async (t) => {
  stubBrowserWindow(t);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof preparation.prepareRepeat>>>();
  const analyze = vi.spyOn(preparation, "prepareRepeat").mockReturnValue(pending.promise);
  const { engine, nodes } = setup();
  vi.stubGlobal("document", { body: { append: () => {} } });
  let starts = 0;
  let ends = 0;
  engine.load({ src: "/api/tracks/one", onStart: () => starts++, onEnd: () => ends++ });
  const original = nodes[0];
  assert.ok(original);
  original.start();
  original.duration = 790;
  original.currentTime = 60;
  engine.setSmartRepeat(true);
  assert.equal(analyze.mock.calls.length, 1);
  assert.equal(engine.getPosition(), 60);
  assert.equal(engine.getSnapshot().smartRepeat, null);
  assert.equal(original.playCalls, 1);
  assert.equal(original.paused, false);
  const fixture = repeatFixture();
  pending.resolve(fixture.track);
  await flushPromises();
  const repeat = engine.getSnapshot().smartRepeat;
  assert.ok(repeat);
  assert.equal(repeat.beats, fixture.track.graph.beats);
  assert.equal(repeat.output.context, fixture.track.context);
  assert.deepEqual(fixture.connectSource.mock.calls, [[repeat.output], [repeat.output]]);
  assert.deepEqual(repeat.getJumps(), {
    count: 0,
    next: { exit: 61, enter: 30, time: 1 },
    last: undefined,
  });
  assert.equal(nodes.length, 1);
  assert.ok(original.paused);
  assert.deepEqual(fixture.starts.mock.calls, [
    [0, 60],
    [1, 30],
  ]);
  assert.deepEqual(fixture.stops.mock.calls, [[1]]);
  fixture.clock.currentTime = 0.9;
  assert.equal(engine.getPosition(), 60.9);
  fixture.clock.currentTime = 1;
  assert.deepEqual(repeat.getJumps(), {
    count: 1,
    last: { exit: 61, enter: 30, time: 0 },
    next: undefined,
  });
  fixture.clock.currentTime = 1.1;
  vi.advanceTimersByTime(200);
  assert.equal(engine.getPosition(), 30.1);
  assert.equal(repeat.getJumps().count, 1);
  engine.setMuted(true);
  assert.equal(fixture.gain.value, 0);
  engine.setVolume(0.6);
  engine.setMuted(false);
  assert.equal(fixture.gain.value, 0.6);
  engine.seek(50);
  assert.equal(fixture.connectSource.mock.lastCall?.[0], repeat.output);
  assert.equal(engine.getPosition(), 50);
  assert.equal(repeat.getJumps().count, 1);
  assert.equal(repeat.getJumps().last, undefined);
  fixture.clock.currentTime = 2.1;
  assert.equal(starts, 1);
  assert.equal(ends, 0);
  assert.equal(state(engine), "playing");
  assert.equal(engine.getSnapshot().smartRepeat, repeat);
  const jumped = vi.fn();
  engine.subscribeSeek(jumped);
  fixture.clock.currentTime = 11;
  vi.advanceTimersByTime(200);
  assert.ok(repeat.getJumps().next);
  assert.equal(jumped.mock.calls.length, 0);
  fixture.clock.currentTime = 12.2;
  vi.advanceTimersByTime(200);
  assert.equal(jumped.mock.calls.length, 1);
  assert.equal(repeat.getJumps().count, 2);
  engine.setSmartRepeat(false);
  assert.equal(engine.getSnapshot().smartRepeat, null);
  assert.equal(original.currentTime, 30.1);
  assert.equal(original.paused, false);
  engine.unload();
});

test("a late analysis cannot take over another track or an interrupted repeat", async (t) => {
  stubBrowserWindow(t);
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof preparation.prepareRepeat>>>();
  const analyze = vi.spyOn(preparation, "prepareRepeat").mockReturnValue(pending.promise);
  const { engine, nodes } = setup();
  engine.load({ src: "/api/tracks/first" });
  const active = nodes[0];
  assert.ok(active);
  active.start();
  engine.setSmartRepeat(true);
  const first = analyze.mock.calls[0];
  assert.ok(first);
  engine.load({ src: "/api/tracks/preview", isPreview: true });
  assert.ok(first[1].aborted);
  active.start();
  pending.resolve(repeatFixture().track);
  await flushPromises();
  assert.equal(engine.getSnapshot().smartRepeat, null);
  active.dispatchEvent(new Event("timeupdate"));
  active.currentTime = 87;
  active.dispatchEvent(new Event("timeupdate"));
  assert.equal(analyze.mock.calls.length, 1);
  assert.equal(nodes.length, 1);
  assert.equal(active.paused, false);
  engine.unload();
});

test("switching to AirPlay during analysis keeps playback on the selected output", async (t) => {
  stubBrowserWindow(t);
  const node = Object.assign(new FakeAudio(), {
    webkitShowPlaybackTargetPicker() {},
    webkitCurrentPlaybackTargetIsWireless: false,
  });
  const engine = createAudioEngine(() => node as unknown as HTMLAudioElement);
  engine.setLeveling(false);
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof preparation.prepareRepeat>>>();
  vi.spyOn(preparation, "prepareRepeat").mockReturnValue(pending.promise);
  engine.load({ src: "/api/tracks/one" });
  node.start();
  engine.setSmartRepeat(true);
  node.webkitCurrentPlaybackTargetIsWireless = true;
  node.dispatchEvent(new Event("webkitcurrentplaybacktargetiswirelesschanged"));
  const fixture = repeatFixture();
  pending.resolve(fixture.track);
  await flushPromises();
  assert.equal(node.paused, false);
  assert.equal(engine.getSnapshot().smartRepeat, null);
  assert.equal(fixture.starts.mock.calls.length, 0);
  engine.unload();
});

test("full previews count at the listening threshold and clip fallback never counts", () => {
  for (const mode of ["full", "song", "fallback", "interrupted", "clip"]) {
    const { engine, nodes } = setup();
    const played = vi.fn();
    const started = vi.fn();
    const error = vi.fn();
    engine.load({
      src: "/clip",
      isPreview: true,
      fullPreviewSrc: mode === "clip" || mode === "song" ? undefined : "/full",
      fullSong: mode === "song",
      onStart: started,
      onPlayed: played,
      onLoadError: error,
    });
    const node = nodes[0];
    assert.ok(node);
    if (mode === "interrupted") {
      node.start();
      node.currentTime = 2;
      node.dispatchEvent(new Event("timeupdate"));
    }
    if (mode === "fallback" || mode === "interrupted") {
      assert.equal(node.src, "/full");
      node.dispatchEvent(new Event("error"));
      assert.equal(node.playCalls, 2);
      assert.equal(state(engine), "starting");
      assert.equal(error.mock.calls.length, 0);
    }
    assert.equal(node.src, mode === "full" ? "/full" : "/clip");
    node.start();
    assert.equal(started.mock.calls.length, 1);
    for (const position of [0, 89, 91, 100]) {
      node.currentTime = position;
      node.dispatchEvent(new Event("timeupdate"));
      assert.equal(
        played.mock.calls.length,
        (mode === "full" || mode === "song") && position >= 90 ? 1 : 0,
      );
    }
    node.dispatchEvent(new Event("error"));
    assert.equal(error.mock.calls.length, 1);
  }
});

test("a song that fails says whether the listener wanted it to play", () => {
  for (const wanted of [true, false]) {
    const { engine, nodes } = setup();
    const failed = vi.fn();
    engine.load({ src: "/restored", autoplay: false, onLoadError: failed });
    if (wanted) engine.play();
    nodes[0]!.dispatchEvent(new Event("error"));
    assert.deepEqual(failed.mock.calls, [[null, wanted]]);
  }
});

test("a failed clip falls through to the second provider once before reporting a missing track", () => {
  for (const fullPreviewSrc of [undefined, "/full"]) {
    const { engine, nodes } = setup();
    const failed = vi.fn();
    const played = vi.fn();
    engine.load({
      src: "/itunes",
      fullPreviewSrc,
      fallbackClipSrc: "/deezer",
      isPreview: true,
      onLoadError: failed,
      onPlayed: played,
    });
    const node = nodes[0]!;
    if (fullPreviewSrc) {
      assert.equal(node.src, fullPreviewSrc);
      node.dispatchEvent(new Event("error"));
    }
    assert.equal(node.src, "/itunes");
    node.dispatchEvent(new Event("error"));
    assert.equal(node.src, "/deezer");
    assert.equal(failed.mock.calls.length, 0);
    node.start();
    for (const position of [0, 89, 91]) {
      node.currentTime = position;
      node.dispatchEvent(new Event("timeupdate"));
    }
    assert.equal(played.mock.calls.length, 0);
    node.dispatchEvent(new Event("error"));
    assert.equal(failed.mock.calls.length, 1);
    assert.equal(node.playCalls, fullPreviewSrc ? 3 : 2);
  }
});

test("a stalled clip times out, but paused and playing previews never switch providers", () => {
  vi.useFakeTimers();
  try {
    const { engine, nodes } = setup();
    const failed = vi.fn();
    const options = {
      src: "/itunes",
      fallbackClipSrc: "/deezer",
      isPreview: true,
      onLoadError: failed,
    };
    engine.load(options);
    const node = nodes[0]!;
    vi.advanceTimersByTime(8000);
    assert.equal(node.src, "/deezer");
    node.start();
    vi.advanceTimersByTime(20000);
    assert.equal(failed.mock.calls.length, 0);
    engine.load(options);
    engine.pause();
    vi.advanceTimersByTime(20000);
    assert.equal(node.src, "/itunes");
    engine.play();
    vi.advanceTimersByTime(16000);
    assert.equal(failed.mock.calls.length, 1);
    assert.equal(node.paused, true);
  } finally {
    vi.useRealTimers();
  }
});

test("the clip startup timeout leaves direct manual previews alone", () => {
  vi.useFakeTimers();
  try {
    const { engine, nodes } = setup();
    const failed = vi.fn();
    engine.load({
      src: "/api/playlists/jobs/job-1/manual-search/preview?sessionId=s1&resultId=r1",
      isPreview: true,
      onLoadError: failed,
    });
    vi.advanceTimersByTime(10000);
    assert.equal(failed.mock.calls.length, 0);
    nodes[0]!.start();
    assert.equal(state(engine), "playing");
  } finally {
    vi.useRealTimers();
  }
});

test("a guest clip is found first, then falls back to the catalog address", async () => {
  for (const found of ["https://audio-ssl.itunes.apple.com/airbag.m4a", null]) {
    const { engine, nodes } = setup();
    const failed = vi.fn();
    const src = "/catalog/preview?artist=Radiohead&track=Airbag";
    engine.load({ src, isPreview: true, findClip: async () => found, onLoadError: failed });
    const node = nodes[0]!;
    assert.equal(node.src, "");
    assert.equal(state(engine), "starting");
    node.dispatchEvent(new Event("pause"));
    await vi.waitFor(() => assert.equal(node.src, found ?? src));
    assert.equal(node.playCalls, 1);
    if (found) {
      node.duration = 282;
      node.start();
      assert.equal(engine.getSnapshot().duration, 30);
      node.dispatchEvent(new Event("error"));
      assert.equal(node.src, src);
    }
    assert.equal(failed.mock.calls.length, 0);
    node.dispatchEvent(new Event("error"));
    assert.equal(failed.mock.calls.length, 1);
  }
});

test("pausing, resuming or skipping during a clip search keeps the latest choice", async () => {
  const src = "/catalog/preview?artist=Radiohead&track=Airbag";
  const { engine, nodes } = setup();
  let finish = (_clip: string) => {};
  const findClip = vi.fn(() => new Promise<string | null>((resolve) => (finish = resolve)));
  engine.load({ src, isPreview: true, autoplay: false, findClip });
  assert.equal(findClip.mock.calls.length, 0);
  const node = nodes[0]!;
  engine.play();
  engine.pause();
  finish("/itunes");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(node.playCalls, 0);
  engine.play();
  assert.equal(node.src, "/itunes");
  assert.equal(node.playCalls, 1);

  engine.load({ src, isPreview: true, findClip });
  engine.pause();
  engine.play();
  assert.equal(findClip.mock.calls.length, 2);
  engine.load({ src: "/next" });
  finish("/late");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(node.src, "/next");
});

test("a slower playback rate keeps the pitch and carries over to the next track", () => {
  const { engine, nodes } = setup();
  engine.load({ src: "/one", autoplay: false });
  engine.setPlaybackRate(0.5);
  const node = nodes[0]!;
  assert.equal(node.playbackRate, 0.5);
  assert.equal(node.defaultPlaybackRate, 0.5);
  assert.equal(node.preservesPitch, true);
  engine.setPlaybackRate(Number.NaN);
  assert.equal(node.playbackRate, 1);
});
