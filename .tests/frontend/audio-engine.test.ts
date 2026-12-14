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
    startAt: 42,
  });
  const active = nodes[0];
  assert.ok(active);
  engine.seek(50);
  assert.deepEqual(seenPositions, [50]);
  active.readyState = 1;
  active.dispatchEvent(new Event("loadedmetadata"));
  active.dispatchEvent(new Event("canplay"));

  assert.equal(active.currentTime, 50);
  assert.equal(active.volume, 0.4);
  assert.equal(active.muted, true);
  assert.equal(state(engine), "idle");

  engine.play();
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
  assert.equal(engine.getSnapshot().smartRepeatReady, false);
  assert.equal(original.playCalls, 1);
  assert.equal(original.paused, false);
  pending.resolve({ overlap: 2, jumps: [{ exit: 90, enter: 30, score: 1 }] });
  await flushPromises();
  assert.equal(engine.getSnapshot().smartRepeatReady, true);
  original.dispatchEvent(new Event("timeupdate"));
  original.currentTime = 87;
  original.dispatchEvent(new Event("timeupdate"));
  const incoming = nodes[1];
  assert.ok(incoming);
  assert.equal(incoming.src, original.src);
  assert.equal(incoming.currentTime, 27);
  original.currentTime = 87.6;
  incoming.start();
  incoming.resolvePlay?.();
  await flushPromises();
  assert.ok(Math.abs(incoming.currentTime - 27.6) < 0.001);
  original.currentTime = 90;
  incoming.currentTime = 30;
  vi.advanceTimersByTime(20);
  assert.ok(Math.abs(original.volume - Math.SQRT1_2) < 0.001);
  assert.ok(Math.abs(incoming.volume - Math.SQRT1_2) < 0.001);
  engine.setMuted(true);
  assert.ok(incoming.muted);
  engine.setVolume(0.6);
  original.currentTime = 91.1;
  incoming.currentTime = 31.1;
  vi.advanceTimersByTime(20);
  assert.equal(engine.getPosition(), 31.1);
  assert.equal(incoming.volume, 0.6);
  assert.ok(original.paused);
  assert.equal(starts, 1);
  assert.equal(ends, 0);
  assert.equal(state(engine), "playing");
  assert.equal(engine.getSnapshot().smartRepeatReady, true);
  engine.setSmartRepeat(false);
  assert.equal(engine.getSnapshot().smartRepeatReady, false);
  assert.equal(incoming.paused, false);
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
  pending.resolve({ overlap: 2, jumps: [{ exit: 90, enter: 30, score: 1 }] });
  await flushPromises();
  assert.equal(engine.getSnapshot().smartRepeatReady, false);
  active.dispatchEvent(new Event("timeupdate"));
  active.currentTime = 87;
  active.dispatchEvent(new Event("timeupdate"));
  assert.equal(analyze.mock.calls.length, 1);
  assert.equal(nodes.length, 1);
  assert.equal(active.paused, false);
  engine.unload();
});
