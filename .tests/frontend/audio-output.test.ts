import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import {
  AUDIO_OUTPUT_STORAGE_KEY,
  classifyOutputDevice,
  normalizeAudioOutputs,
  readSavedAudioOutput,
  resolveSelectedOutputLabel,
  writeSavedAudioOutput,
} from "../../frontend/src/utils/audioOutput.ts";

test("normalizeAudioOutputs detects unlabeled audio outputs as needing permission", () => {
  assert.deepEqual(normalizeAudioOutputs([]), {
    devices: [],
    defaultLabel: null,
    needsPermission: false,
  });

  assert.deepEqual(normalizeAudioOutputs([{ kind: "audioinput", deviceId: "", label: "" }]), {
    devices: [],
    defaultLabel: null,
    needsPermission: false,
  });

  assert.deepEqual(normalizeAudioOutputs([{ kind: "audiooutput", deviceId: "", label: "" }]), {
    devices: [],
    defaultLabel: null,
    needsPermission: true,
  });
});

test("normalizeAudioOutputs extracts default label, filters virtual aliases, and classifies headphones", () => {
  const result = normalizeAudioOutputs([
    { kind: "audioinput", deviceId: "mic-1", label: "Built-in Microphone" },
    { kind: "audiooutput", deviceId: "default", label: "Default - MacBook Pro Speakers" },
    { kind: "audiooutput", deviceId: "communications", label: "Communications - Headset" },
    { kind: "audiooutput", deviceId: "spkr-1", label: "MacBook Pro Speakers" },
    {
      kind: "audiooutput",
      deviceId: "dac-1",
      label: "ThinkPad Thunderbolt 3 Dock USB Audio (17ef:3083)",
    },
    {
      kind: "audiooutput",
      deviceId: "dac-1",
      label: "ThinkPad Thunderbolt 3 Dock USB Audio (17ef:3083)",
    },
    { kind: "audiooutput", deviceId: "hp-1", label: "AirPods Max" },
  ]);

  assert.equal(result.needsPermission, false);
  assert.equal(result.defaultLabel, "MacBook Pro Speakers");
  assert.deepEqual(result.devices, [
    { id: "spkr-1", label: "MacBook Pro Speakers", kind: "speaker" },
    { id: "dac-1", label: "ThinkPad Thunderbolt 3 Dock USB Audio", kind: "speaker" },
    { id: "hp-1", label: "AirPods Max", kind: "headphones" },
  ]);

  const parenDefault = normalizeAudioOutputs([
    { kind: "audiooutput", deviceId: "default", label: "Default (Built-in Output)" },
    { kind: "audiooutput", deviceId: "out-1", label: "Built-in Output" },
  ]);
  assert.equal(parenDefault.defaultLabel, "Built-in Output");
  assert.equal(classifyOutputDevice("Sony WH-1000XM5"), "headphones");
  assert.equal(classifyOutputDevice("LG UltraFine Display Audio"), "speaker");
});

test("saved audio output persists cleanly and falls back when a device is gone", (t) => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  });
  t.onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  assert.equal(readSavedAudioOutput(), null);

  writeSavedAudioOutput({ id: "dac-1", label: "Studio Monitors (USB DAC)" });
  assert.deepEqual(readSavedAudioOutput(), { id: "dac-1", label: "Studio Monitors (USB DAC)" });

  store.set(AUDIO_OUTPUT_STORAGE_KEY, "{not-json");
  assert.equal(readSavedAudioOutput(), null);

  writeSavedAudioOutput(null);
  assert.equal(store.has(AUDIO_OUTPUT_STORAGE_KEY), false);

  assert.equal(resolveSelectedOutputLabel("", [], null), null);
  assert.equal(
    resolveSelectedOutputLabel(
      "dac-1",
      [{ id: "dac-1", label: "USB DAC", kind: "speaker" }],
      "Old",
    ),
    "USB DAC",
  );
  assert.equal(resolveSelectedOutputLabel("dac-1", [], "Saved DAC"), "Saved DAC");
  assert.equal(resolveSelectedOutputLabel("dac-1", [], null), "External speaker");
});
