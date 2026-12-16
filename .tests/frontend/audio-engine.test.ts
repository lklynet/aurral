import { InfiniteBeats } from "../../frontend/src/utils/smartRepeat/plan.ts";
import * as preparation from "../../frontend/src/utils/smartRepeat/prepare.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  playCalls = 0;
  playbackRate = 1;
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

test("Deezer preview URLs skip loudness HEAD checks and loudness fetches do not follow redirects", async (t) => {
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
  for (const mode of ["full", "fallback", "clip"]) {
    const { engine, nodes } = setup();
    const played = vi.fn();
    const error = vi.fn();
    engine.load({
      src: "/clip",
      isPreview: true,
      fullPreviewSrc: mode === "clip" ? undefined : "/full",
      onPlayed: played,
      onLoadError: error,
    });
    const node = nodes[0];
    assert.ok(node);
    if (mode === "fallback") {
      assert.equal(node.src, "/full");
      node.dispatchEvent(new Event("error"));
      assert.equal(node.playCalls, 2);
    }
    assert.equal(node.src, mode === "full" ? "/full" : "/clip");
    node.start();
    for (const position of [0, 89, 91, 100]) {
      node.currentTime = position;
      node.dispatchEvent(new Event("timeupdate"));
      assert.equal(played.mock.calls.length, mode === "full" && position >= 90 ? 1 : 0);
    }
    node.dispatchEvent(new Event("error"));
    assert.equal(error.mock.calls.length, 1);
  }
});

const RATE = 44100;
const HALF_SAMPLE = 0.5 / RATE;
const FIRST = "/api/library/stream/1/1";
const SECOND = "/api/library/stream/1/2";
const THIRD = "/api/library/stream/1/3";
const FIRST_SAMPLES = 132337;
const SECOND_SAMPLES = 132263;
const FIRST_END = HALF_SAMPLE + FIRST_SAMPLES / RATE;

type Served = {
  info?: { codec: string; sampleRate: number; delay: number; samples: number } | null;
  bytes?: Uint8Array;
  fragmented?: Uint8Array;
  fragmentedStatus?: number;
  infoStatus?: number;
  lufs?: number;
};

class FakeSourceBuffer extends EventTarget {
  updating = false;
  timestampOffset = 0;
  appendWindowStart = 0;
  appendWindowEnd = Number.POSITIVE_INFINITY;
  appends: { bytes: Uint8Array; timestampOffset: number; window: [number, number] }[] = [];
  readonly mime: string;
  private readonly source: FakeMediaSource;

  constructor(mime: string, source: FakeMediaSource) {
    super();
    this.mime = mime;
    this.source = source;
  }

  get buffered() {
    return emptyRanges;
  }

  private settle() {
    this.updating = true;
    setTimeout(() => {
      this.updating = false;
      this.dispatchEvent(new Event("updateend"));
    });
  }

  appendBuffer(data: ArrayBuffer) {
    if (this.source.readyState === "ended") this.source.readyState = "open";
    this.appends.push({
      bytes: new Uint8Array(data),
      timestampOffset: this.timestampOffset,
      window: [this.appendWindowStart, this.appendWindowEnd],
    });
    this.settle();
  }

  remove() {
    this.settle();
  }

  abort() {
    this.appendWindowStart = 0;
    this.appendWindowEnd = Number.POSITIVE_INFINITY;
  }
}

class FakeMediaSource extends EventTarget {
  static supported = new Set<string>();
  static created: FakeMediaSource[] = [];
  static isTypeSupported(mime: string) {
    return FakeMediaSource.supported.has(mime);
  }

  readyState: "closed" | "open" | "ended" = "closed";
  duration = Number.NaN;
  buffers: FakeSourceBuffer[] = [];

  constructor() {
    super();
    FakeMediaSource.created.push(this);
  }

  addSourceBuffer(mime: string) {
    const buffer = new FakeSourceBuffer(mime, this);
    this.buffers.push(buffer);
    return buffer;
  }

  endOfStream() {
    this.readyState = "ended";
  }
}

function serveTracks(t: import("vite-plus/test").TestContext, files: Record<string, Served>) {
  const requests: { path: string; format: string | null; range: string | null }[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const url = new URL(input, "https://aurral.test/");
    const file = files[url.pathname];
    if (!file) return new Response(null, { status: 404 });
    if (init.method === "HEAD") {
      const headers = file.lufs === undefined ? undefined : { "X-Aurral-Loudness": `${file.lufs}` };
      return new Response(null, { headers });
    }
    if (url.searchParams.get("gapless") === "1") {
      if (file.infoStatus) return new Response(null, { status: file.infoStatus });
      return Response.json({ gapless: file.info });
    }
    const format = url.searchParams.get("format");
    const range = new Headers(init.headers).get("Range");
    requests.push({ path: url.pathname, format, range });
    if (format === "fmp4" && file.fragmentedStatus) {
      return new Response(null, { status: file.fragmentedStatus });
    }
    const bytes = new Uint8Array((format === "fmp4" ? file.fragmented : file.bytes) ?? []);
    const match = /^bytes=(\d*)-(\d*)$/.exec(range ?? "");
    if (!match) return new Response(bytes);
    const start = match[1] ? Number(match[1]) : bytes.length - Number(match[2]);
    const end =
      match[1] && match[2] ? Math.min(bytes.length - 1, Number(match[2])) : bytes.length - 1;
    return new Response(bytes.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${end}/${bytes.length}` },
    });
  });
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return requests;
}

function setupGapless(
  t: import("vite-plus/test").TestContext,
  options: { supported: string[]; webkit?: boolean },
) {
  FakeMediaSource.supported = new Set(options.supported);
  FakeMediaSource.created = [];
  vi.stubGlobal("window", {
    location: { href: "https://aurral.test/", origin: "https://aurral.test" },
    MediaSource: FakeMediaSource,
  });
  let runs = 0;
  const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:run-${++runs}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const node = new FakeAudio();
  if (options.webkit) Object.assign(node, { webkitShowPlaybackTargetPicker: () => {} });
  const engine = createAudioEngine(() => node as unknown as HTMLAudioElement);
  engine.setLeveling(false);
  t.onTestFinished(() => {
    engine.unload();
    create.mockRestore();
    revoke.mockRestore();
    vi.unstubAllGlobals();
  });
  return { engine, node };
}

async function openedSource(index = 0) {
  const source = await vi.waitFor(() => {
    const created = FakeMediaSource.created[index];
    assert.ok(created);
    return created;
  });
  source.readyState = "open";
  source.dispatchEvent(new Event("sourceopen"));
  const buffer = source.buffers[0];
  assert.ok(buffer);
  return { source, buffer };
}

const near = (actual: number | undefined, expected: number) =>
  assert.ok(Math.abs((actual ?? Number.NaN) - expected) < 1e-9, `${actual} != ${expected}`);

const twoTracks = (codec: string, delay: number): Record<string, Served> => ({
  [FIRST]: {
    info: { codec, sampleRate: RATE, delay, samples: FIRST_SAMPLES },
    bytes: new Uint8Array(100).fill(1),
    fragmented: new Uint8Array(120).fill(1),
  },
  [SECOND]: {
    info: { codec, sampleRate: RATE, delay, samples: SECOND_SAMPLES },
    bytes: new Uint8Array(100).fill(2),
    fragmented: new Uint8Array(120).fill(2),
  },
});

const placements = [
  {
    name: "AAC tracks are trimmed to their priming and joined end to end",
    codec: "mp4a.40.2",
    delay: 2112,
    mime: 'audio/mp4; codecs="mp4a.40.2"',
    format: "fmp4",
    trim: 2112,
    windowed: true,
  },
  {
    name: "AAC in Safari keeps the frame that holds each track's first sample",
    codec: "mp4a.40.2",
    delay: 2112,
    mime: 'audio/mp4; codecs="mp4a.40.2"',
    format: "fmp4",
    // WebKit drops whole frames outside the window, so the track moves 64 samples
    // (2112 mod 1024) later and its first real frame starts on the window.
    trim: 2112 - 64,
    windowed: true,
    webkit: true,
  },
  {
    name: "FLAC tracks are joined by offset alone, with no append window to drop frames",
    codec: "fLaC",
    delay: 0,
    mime: 'audio/mp4; codecs="fLaC"',
    format: "fmp4",
    trim: 0,
    windowed: false,
  },
  {
    name: "MP3 in Chromium plays as is and trims only the encoder delay",
    codec: "mp3",
    delay: 576 + 529,
    mime: "audio/mpeg",
    format: null,
    trim: 576,
    windowed: true,
  },
];

for (const placement of placements) {
  test(placement.name, async (t) => {
    const requests = serveTracks(t, twoTracks(placement.codec, placement.delay));
    const { engine } = setupGapless(t, {
      supported: [placement.mime],
      webkit: placement.webkit ?? false,
    });
    engine.load({ src: FIRST, gapless: true });
    const { buffer } = await openedSource();
    engine.preload(SECOND, { gapless: true });
    await vi.waitFor(() => assert.equal(buffer.appends.length, 2));

    assert.equal(buffer.mime, placement.mime);
    assert.deepEqual(
      requests.map(({ path, format }) => [path, format]),
      [
        [FIRST, placement.format],
        [SECOND, placement.format],
      ],
    );
    const [first, second] = buffer.appends;
    const trim = placement.trim / RATE;
    near(first?.timestampOffset, HALF_SAMPLE - trim);
    near(second?.timestampOffset, FIRST_END - trim);
    if (placement.windowed) {
      const early = placement.webkit ? HALF_SAMPLE : 0;
      near(first?.window[0], HALF_SAMPLE - early);
      near(first?.window[1], FIRST_END);
      near(second?.window[0], FIRST_END - early);
      near(second?.window[1], FIRST_END + SECOND_SAMPLES / RATE);
    } else {
      assert.deepEqual(second?.window, [0, Number.POSITIVE_INFINITY]);
    }
  });
}

test("Safari plays MP3 from its file, since its MSE drops frames placed before zero", async (t) => {
  serveTracks(t, twoTracks("mp3", 1105));
  const { engine, node } = setupGapless(t, { supported: ["audio/mpeg"], webkit: true });
  engine.load({ src: FIRST, gapless: true });
  await vi.waitFor(() => assert.equal(node.src, FIRST));
  assert.equal(FakeMediaSource.created.length, 0);
});

test("crossing into the queued track keeps the source, hands over and holds the leveling", async (t) => {
  const files = twoTracks("fLaC", 0);
  Object.assign(files[FIRST] ?? {}, { lufs: -6 });
  Object.assign(files[SECOND] ?? {}, { lufs: -2 });
  serveTracks(t, files);
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  engine.setLeveling(true);
  const events: string[] = [];
  const play = (src: string, label: string, next?: () => void) =>
    engine.load({
      src,
      gapless: true,
      onStart: () => events.push(`start ${label}`),
      onEnd: () => {
        events.push(`end ${label}`);
        next?.();
      },
    });
  play(FIRST, "first", () => play(SECOND, "second"));
  const { buffer } = await openedSource();
  await vi.waitFor(() => assert.equal(node.volume, levelingGain(-6)));
  node.start();
  engine.preload(SECOND, { gapless: true });
  await vi.waitFor(() => assert.equal(buffer.appends.length, 2));
  const source = node.src;

  node.currentTime = FIRST_END + 0.25;
  node.dispatchEvent(new Event("timeupdate"));

  assert.deepEqual(events, ["start first", "end first", "start second"]);
  assert.equal(node.src, source);
  assert.equal(node.playCalls, 1);
  near(engine.getPosition(), 0.25);
  near(engine.getSnapshot().duration, SECOND_SAMPLES / RATE);
  engine.setVolume(0.5);
  assert.equal(node.volume, 0.5 * levelingGain(-6));
});

test("a track played from its file after a skip isn't ended by the old run", async (t) => {
  const files = twoTracks("fLaC", 0);
  serveTracks(t, { ...files, [THIRD]: { info: null, bytes: new Uint8Array(100) } });
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  const ended: string[] = [];
  engine.load({ src: FIRST, gapless: true, onEnd: () => ended.push("first") });
  const { source, buffer } = await openedSource();
  node.start();
  await vi.waitFor(() => assert.equal(buffer.appends.length, 1));
  node.currentTime = FIRST_END - 1;
  node.dispatchEvent(new Event("timeupdate"));
  await vi.waitFor(() => assert.equal(source.readyState, "ended"));

  engine.load({ src: THIRD, gapless: true, onEnd: () => ended.push("third") });
  await vi.waitFor(() => assert.equal(node.src, THIRD));
  node.start();
  node.currentTime = FIRST_END;
  await new Promise((resolve) => setTimeout(resolve, 900));

  assert.deepEqual(ended, []);
});

test("a track whose stream fails keeps playing from its file", async (t) => {
  const files = twoTracks("mp4a.40.2", 2112);
  Object.assign(files[FIRST] ?? {}, { fragmentedStatus: 500 });
  serveTracks(t, files);
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="mp4a.40.2"'] });
  engine.load({ src: FIRST, gapless: true });
  await openedSource();
  await vi.waitFor(() => assert.equal(node.src, FIRST));

  engine.load({ src: FIRST, gapless: true });
  await vi.waitFor(() => assert.equal(node.playCalls, 3));
  assert.equal(FakeMediaSource.created.length, 1);
  assert.equal(node.src, FIRST);
});

test("a track queued after the run ended its stream plays next instead of joining", async (t) => {
  serveTracks(t, twoTracks("fLaC", 0));
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  let ends = 0;
  engine.load({ src: FIRST, gapless: true, onEnd: () => (ends += 1) });
  const { source, buffer } = await openedSource();
  node.start();
  await vi.waitFor(() => assert.equal(buffer.appends.length, 1));
  node.currentTime = FIRST_END - 1;
  node.dispatchEvent(new Event("timeupdate"));
  await vi.waitFor(() => assert.equal(source.readyState, "ended"));

  engine.preload(SECOND, { gapless: true });
  await new Promise((resolve) => setTimeout(resolve, 50));
  node.currentTime = FIRST_END;
  node.finish();

  assert.equal(ends, 1);
  assert.equal(buffer.appends.length, 1);
});

test("a decode error with the next track appended keeps both tracks off gapless", async (t) => {
  serveTracks(t, twoTracks("fLaC", 0));
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  engine.load({ src: FIRST, gapless: true });
  const { buffer } = await openedSource();
  node.start();
  engine.preload(SECOND, { gapless: true });
  await vi.waitFor(() => assert.equal(buffer.appends.length, 2));

  node.dispatchEvent(new Event("error"));
  assert.equal(node.src, FIRST);
  engine.load({ src: SECOND, gapless: true });
  await vi.waitFor(() => assert.equal(node.src, SECOND));

  assert.equal(FakeMediaSource.created.length, 1);
});

test("a failed gapless lookup is asked again the next time the track plays", async (t) => {
  const files = twoTracks("fLaC", 0);
  Object.assign(files[FIRST] ?? {}, { infoStatus: 503 });
  serveTracks(t, files);
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  engine.load({ src: FIRST, gapless: true });
  await vi.waitFor(() => assert.equal(node.src, FIRST));
  assert.equal(FakeMediaSource.created.length, 0);

  Object.assign(files[FIRST] ?? {}, { infoStatus: undefined });
  engine.load({ src: FIRST, gapless: true });

  await openedSource();
});

test("the run ends a track when the browser never fires ended", async (t) => {
  serveTracks(t, twoTracks("fLaC", 0));
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  let ends = 0;
  engine.load({ src: FIRST, gapless: true, onEnd: () => (ends += 1) });
  const { source, buffer } = await openedSource();
  node.start();
  await vi.waitFor(() => assert.equal(buffer.appends.length, 1));

  node.currentTime = FIRST_END - 1;
  node.dispatchEvent(new Event("timeupdate"));
  await vi.waitFor(() => assert.equal(source.readyState, "ended"));
  node.currentTime = FIRST_END;
  await vi.waitFor(() => assert.equal(ends, 1), { timeout: 2000 });

  node.dispatchEvent(new Event("ended"));
  assert.equal(ends, 1);
});

function fragmentedFlac(seconds: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aurral-gapless-"));
  const file = path.join(dir, "track.mp4");
  const result = spawnSync("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error", "-f", "lavfi"],
    ...["-i", `sine=frequency=440:sample_rate=${RATE}:duration=${seconds}`],
    ...["-c:a", "flac", "-strict", "experimental", "-f", "mp4"],
    ...["-movflags", "frag_keyframe+empty_moov+default_base_moof", "-frag_duration", "2000000"],
    file,
  ]);
  assert.equal(result.status, 0, String(result.stderr));
  const bytes = new Uint8Array(fs.readFileSync(file));
  fs.rmSync(dir, { recursive: true, force: true });
  return bytes;
}

// Walks the file's top-level boxes and reads each fragment's start time from its own
// tfdt, independently of the mfra index the player uses.
function fragmentStarts(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (at: number) => String.fromCharCode(...bytes.subarray(at + 4, at + 8));
  const starts: { offset: number; time: number }[] = [];
  for (let at = 0; at + 8 <= bytes.length; at += view.getUint32(at)) {
    if (type(at) !== "moof") continue;
    for (let inner = at + 8; inner < at + view.getUint32(at); inner += 1) {
      if (type(inner) !== "tfdt") continue;
      const wide = bytes[inner + 8] === 1;
      const time = wide ? Number(view.getBigUint64(inner + 12)) : view.getUint32(inner + 12);
      starts.push({ offset: at, time });
      break;
    }
  }
  return starts;
}

test("seeking past what's buffered appends the fragment that holds the target", async (t) => {
  const fragmented = fragmentedFlac(10);
  serveTracks(t, {
    [FIRST]: {
      info: { codec: "fLaC", sampleRate: RATE, delay: 0, samples: 10 * RATE },
      fragmented,
    },
  });
  const { engine, node } = setupGapless(t, { supported: ['audio/mp4; codecs="fLaC"'] });
  engine.load({ src: FIRST, gapless: true });
  const { buffer } = await openedSource();
  node.start();
  await vi.waitFor(() => assert.ok(buffer.appends.length > 0));
  const before = buffer.appends.length;

  engine.seek(7);
  await vi.waitFor(() => assert.ok(buffer.appends.length >= before + 2));

  const starts = fragmentStarts(fragmented);
  const holder = starts.findLast(({ time }) => time <= 7 * RATE);
  assert.ok(holder && holder.offset > 0);
  const [init, media] = buffer.appends.slice(before);
  assert.deepEqual(init?.bytes, fragmented.subarray(0, starts[0]?.offset));
  assert.deepEqual(
    media?.bytes.subarray(0, 64),
    fragmented.subarray(holder.offset, holder.offset + 64),
  );
  near(node.currentTime, HALF_SAMPLE + 7);
});
