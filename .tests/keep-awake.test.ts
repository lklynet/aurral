import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import { keepAwake, keepAwakeDuringPlayback } from "../backend/services/keepAwake.ts";
import { playbackActivity, trackAudioTransfer } from "../backend/services/playbackActivity.ts";

const MINUTE = 60_000;
const send = process.send;
let sent: unknown[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  sent = [];
  process.send = (message: unknown) => {
    sent.push(message);
    return true;
  };
  playbackActivity.removeAllListeners("change");
  keepAwakeDuringPlayback();
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  process.send = send;
});

const asked = (on: boolean) => ({ type: "aurral:keep-awake", on });

test("stays awake between songs, and may sleep once nobody listens", () => {
  const play = () => {
    const source = new PassThrough();
    const response = new PassThrough();
    trackAudioTransfer(response);
    source.pipe(response);
    source.end("a whole song");
  };
  play();
  vi.advanceTimersByTime(10 * MINUTE);
  play();
  vi.advanceTimersByTime(10 * MINUTE);
  assert.deepEqual(sent, [asked(true)]);
  vi.advanceTimersByTime(6 * MINUTE);
  assert.deepEqual(sent, [asked(true), asked(false)]);
});

test("stays awake during a stream that lasts longer than the wait", () => {
  const source = new PassThrough();
  const response = new PassThrough();
  trackAudioTransfer(response);
  source.pipe(response);
  for (let seconds = 0; seconds < 40 * 60; seconds += 10) {
    source.write("audio");
    vi.advanceTimersByTime(10_000);
  }
  assert.deepEqual(sent, [asked(true)]);
});

test("stays awake while downloads keep starting", () => {
  for (let minutes = 0; minutes < 60; minutes += 10) {
    keepAwake();
    vi.advanceTimersByTime(10 * MINUTE);
  }
  assert.deepEqual(sent, [asked(true)]);
  vi.advanceTimersByTime(5 * MINUTE);
  assert.deepEqual(sent, [asked(true), asked(false)]);
});
