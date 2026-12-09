import { isRecord } from "../../../lib/isRecord.ts";
import { getBrowserStorage } from "./browserCapabilities.ts";

export const AUDIO_OUTPUT_STORAGE_KEY = "aurral.player.output";

export type AudioOutputDevice = {
  id: string;
  label: string;
  kind: "speaker" | "headphones";
};

export type AudioOutputList = {
  devices: AudioOutputDevice[];
  defaultLabel: string | null;
  needsPermission: boolean;
};

export type SavedAudioOutput = {
  id: string;
  label: string;
};

export type RawMediaDevice = Pick<MediaDeviceInfo, "kind" | "deviceId" | "label">;

export type SelectableMediaDevices = MediaDevices & {
  selectAudioOutput?: (options?: { deviceId?: string }) => Promise<MediaDeviceInfo>;
};

const HEADPHONE_PATTERN =
  /headphone|headset|airpods|earpods|earbud|buds|beats|wh-?\d|wf-?\d|qc\s?\d|quietcomfort|momentum|hd\s?\d{3}/i;

const DEFAULT_PREFIX_PATTERN = /^default\s*[-–—:]\s*/i;
const DEFAULT_PAREN_PATTERN = /^default\s*\((.+)\)$/i;
const USB_ID_SUFFIX_PATTERN = /\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i;

export function cleanOutputLabel(label: string): string {
  const trimmed = label.trim();
  const cleaned = trimmed.replace(USB_ID_SUFFIX_PATTERN, "").trim();
  return cleaned || trimmed;
}

export function classifyOutputDevice(label: string): "speaker" | "headphones" {
  return HEADPHONE_PATTERN.test(label) ? "headphones" : "speaker";
}

function stripDefaultPrefix(label: string): string | null {
  const trimmed = label.trim();
  if (!trimmed || /^default$/i.test(trimmed)) return null;
  const paren = DEFAULT_PAREN_PATTERN.exec(trimmed);
  if (paren?.[1]?.trim()) return cleanOutputLabel(paren[1]);
  const stripped = trimmed.replace(DEFAULT_PREFIX_PATTERN, "").trim();
  return stripped ? cleanOutputLabel(stripped) : null;
}

export function normalizeAudioOutputs(raw: readonly RawMediaDevice[]): AudioOutputList {
  const outputs = raw.filter((device) => device.kind === "audiooutput");
  if (outputs.length === 0) {
    return { devices: [], defaultLabel: null, needsPermission: false };
  }

  const hasLabeled = outputs.some((device) => device.label.trim().length > 0);
  if (!hasLabeled) {
    return { devices: [], defaultLabel: null, needsPermission: true };
  }

  const defaultEntry = outputs.find((device) => device.deviceId === "default");
  const defaultLabel = defaultEntry ? stripDefaultPrefix(defaultEntry.label) : null;

  const seen = new Set<string>();
  const devices: AudioOutputDevice[] = [];
  for (const entry of outputs) {
    const id = entry.deviceId;
    const label = cleanOutputLabel(entry.label);
    if (!id || !label || id === "default" || id === "communications" || seen.has(id)) {
      continue;
    }
    seen.add(id);
    devices.push({ id, label, kind: classifyOutputDevice(label) });
  }

  return { devices, defaultLabel, needsPermission: false };
}

export function getMediaDevices(): SelectableMediaDevices | null {
  const env: Partial<typeof globalThis> = globalThis;
  const nav: Partial<Navigator> | undefined = env.navigator;
  return nav?.mediaDevices ?? null;
}

export function supportsSelectAudioOutput(mediaDevices: SelectableMediaDevices | null): boolean {
  return typeof mediaDevices?.selectAudioOutput === "function";
}

export function readSavedAudioOutput(): SavedAudioOutput | null {
  const storage = getBrowserStorage("local");
  if (!storage) return null;
  try {
    const raw = storage.getItem(AUDIO_OUTPUT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const { id, label } = parsed;
    if (typeof id !== "string" || !id) return null;
    return { id, label: typeof label === "string" ? label : "" };
  } catch {
    return null;
  }
}

export function writeSavedAudioOutput(output: SavedAudioOutput | null): void {
  const storage = getBrowserStorage("local");
  if (!storage) return;
  try {
    if (!output?.id) {
      storage.removeItem(AUDIO_OUTPUT_STORAGE_KEY);
      return;
    }
    storage.setItem(
      AUDIO_OUTPUT_STORAGE_KEY,
      JSON.stringify({ id: output.id, label: output.label }),
    );
  } catch {}
}

export function resolveSelectedOutputLabel(
  sinkId: string,
  devices: readonly AudioOutputDevice[],
  fallbackLabel: string | null,
): string | null {
  if (!sinkId) return null;
  const matched = devices.find((device) => device.id === sinkId);
  if (matched) return matched.label;
  return fallbackLabel?.trim() || "External speaker";
}

export function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "NotAllowedError";
}
