import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { createAudioEngine } from "../utils/audioEngine.ts";
import {
  getMediaDevices,
  isAbortLikeError,
  normalizeAudioOutputs,
  readSavedAudioOutput,
  resolveSelectedOutputLabel,
  supportsSelectAudioOutput,
  writeSavedAudioOutput,
  type AudioOutputDevice,
} from "../utils/audioOutput.ts";
import type { AudioOutputValue } from "./audioQueueContext.ts";

type AudioEngine = ReturnType<typeof createAudioEngine>;

export function useAudioOutputController(
  engine: AudioEngine,
  showError: (message: string) => void,
): AudioOutputValue {
  const output = useSyncExternalStore(
    engine.subscribeOutput,
    engine.getOutputSnapshot,
    engine.getOutputSnapshot,
  );
  const [devices, setDevices] = useState<AudioOutputDevice[]>([]);
  const [defaultLabel, setDefaultLabel] = useState<string | null>(null);
  const [needsPermission, setNeedsPermission] = useState(false);
  const [fallbackLabel, setFallbackLabel] = useState<string | null>(
    () => readSavedAudioOutput()?.label || null,
  );
  const refreshSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const mediaDevices = getMediaDevices();
  const canUseNativePicker = output.supportsSinkId && supportsSelectAudioOutput(mediaDevices);

  const refreshDevices = useCallback(async () => {
    const currentMediaDevices = getMediaDevices();
    if (!output.supportsSinkId || typeof currentMediaDevices?.enumerateDevices !== "function") {
      return;
    }
    const seq = ++refreshSeqRef.current;
    try {
      const raw = await currentMediaDevices.enumerateDevices();
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      const normalized = normalizeAudioOutputs(raw);
      setDevices(normalized.devices);
      setDefaultLabel(normalized.defaultLabel);
      setNeedsPermission(normalized.needsPermission);

      const activeSinkId = engine.getOutputSnapshot().sinkId;
      if (
        activeSinkId &&
        !normalized.needsPermission &&
        normalized.devices.length > 0 &&
        !normalized.devices.some((device) => device.id === activeSinkId)
      ) {
        writeSavedAudioOutput(null);
        setFallbackLabel(null);
        await engine.setSinkId("").catch(() => {});
      }
    } catch {}
  }, [engine, output.supportsSinkId]);

  useEffect(() => {
    mountedRef.current = true;
    const currentMediaDevices = getMediaDevices();
    if (!output.supportsSinkId) {
      return () => {
        mountedRef.current = false;
      };
    }

    void (async () => {
      const saved = readSavedAudioOutput();
      if (saved?.id) {
        try {
          await engine.setSinkId(saved.id);
          if (mountedRef.current && saved.label) setFallbackLabel(saved.label);
        } catch {
          writeSavedAudioOutput(null);
          if (mountedRef.current) setFallbackLabel(null);
        }
      }
      if (mountedRef.current) await refreshDevices();
    })();

    const handleDeviceChange = () => {
      void refreshDevices();
    };
    if (typeof currentMediaDevices?.addEventListener === "function") {
      currentMediaDevices.addEventListener("devicechange", handleDeviceChange);
    }
    return () => {
      mountedRef.current = false;
      if (typeof currentMediaDevices?.removeEventListener === "function") {
        currentMediaDevices.removeEventListener("devicechange", handleDeviceChange);
      }
    };
  }, [engine, output.supportsSinkId, refreshDevices]);

  const selectOutput = useCallback(
    async (deviceId: string, label?: string) => {
      if (!output.supportsSinkId) return false;
      try {
        const applied = await engine.setSinkId(deviceId);
        if (!applied) return false;
        if (!deviceId) {
          writeSavedAudioOutput(null);
          setFallbackLabel(null);
          return true;
        }
        const resolvedLabel =
          label?.trim() || devices.find((device) => device.id === deviceId)?.label || "";
        writeSavedAudioOutput({ id: deviceId, label: resolvedLabel });
        setFallbackLabel(resolvedLabel || null);
        return true;
      } catch {
        showError("Couldn't switch audio output.");
        void refreshDevices();
        return false;
      }
    },
    [devices, engine, output.supportsSinkId, refreshDevices, showError],
  );

  const requestDeviceListAccess = useCallback(async () => {
    const currentMediaDevices = getMediaDevices();
    if (typeof currentMediaDevices?.getUserMedia !== "function") return false;
    let stream: MediaStream | null = null;
    try {
      stream = await currentMediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      stream = null;
      await refreshDevices();
      return true;
    } catch {
      showError("Browser blocked access to the speaker list.");
      return false;
    } finally {
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
      }
    }
  }, [refreshDevices, showError]);

  const chooseOutputNative = useCallback(async () => {
    const currentMediaDevices = getMediaDevices();
    if (!output.supportsSinkId || typeof currentMediaDevices?.selectAudioOutput !== "function") {
      return false;
    }
    try {
      const chosen = await currentMediaDevices.selectAudioOutput();
      const switched = await selectOutput(chosen.deviceId, chosen.label);
      if (switched) void refreshDevices();
      return switched;
    } catch (error) {
      if (!isAbortLikeError(error)) {
        showError("Couldn't switch audio output.");
      }
      return false;
    }
  }, [output.supportsSinkId, refreshDevices, selectOutput, showError]);

  const showAirPlayPicker = useCallback(() => engine.showAirPlayPicker(), [engine]);

  const selectedLabel = useMemo(
    () => resolveSelectedOutputLabel(output.sinkId, devices, fallbackLabel),
    [devices, fallbackLabel, output.sinkId],
  );

  return useMemo(
    () => ({
      supportsSinkId: output.supportsSinkId,
      supportsSelectAudioOutput: canUseNativePicker,
      airplayAvailable: output.airplayAvailable,
      airplayWireless: output.airplayWireless,
      devices,
      defaultLabel,
      needsPermission,
      selectedSinkId: output.sinkId,
      selectedLabel,
      refreshDevices,
      requestDeviceListAccess,
      selectOutput,
      chooseOutputNative,
      showAirPlayPicker,
    }),
    [
      canUseNativePicker,
      chooseOutputNative,
      defaultLabel,
      devices,
      needsPermission,
      output.airplayAvailable,
      output.airplayWireless,
      output.sinkId,
      output.supportsSinkId,
      refreshDevices,
      requestDeviceListAccess,
      selectOutput,
      selectedLabel,
      showAirPlayPicker,
    ],
  );
}
