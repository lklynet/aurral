import butterchurn from "butterchurn";
import base from "butterchurn-presets/dist/base.js";
import extra from "butterchurn-presets/dist/extra.js";
import md1 from "butterchurn-presets/dist/md1.js";

const presets = { ...base.default, ...extra.default, ...md1.default };
const first = [
  "martin, flexi, fishbrain + sto - enterstate [random mashup]",
  "flexi - bouncing balls [double mindblob neon mix]",
  "Flexi - mindblob mix",
  "MilkDrop2077.R033",
];
// Astral projection traps in Butterchurn's WASM equations.
const names = [...new Set([...first, ...Object.keys(presets)])].filter(
  (name) => presets[name] && name !== "Flexi + Martin - astral projection",
);
const storageKey = "fullscreen-player:milkdrop-preset";

function initialIndex() {
  try {
    return Math.max(0, names.indexOf(localStorage.getItem(storageKey) ?? ""));
  } catch {
    return 0;
  }
}

export function createMilkDrop(
  source: AudioNode | AudioContext,
  onPreset: (name: string) => void,
  onError: () => void,
) {
  const context = source instanceof AudioContext ? source : source.context;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 320;
  const renderer = butterchurn.createVisualizer(context, canvas, {
    width: canvas.width,
    height: canvas.height,
    pixelRatio: 1,
    onlyUseWASM: true,
  });
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.65;
  const spectrum = new Uint8Array(analyser.frequencyBinCount);
  renderer.connectAudio(analyser);
  if (source instanceof AudioNode) source.connect(analyser);
  const samples = new Uint8Array(1024);
  const audioLevels = { timeByteArray: samples, timeByteArrayL: samples, timeByteArrayR: samples };
  let index = initialIndex();
  let loading = false;
  let disposed = false;
  return {
    canvas,
    spectrum,
    async listen(stream: MediaStream | null, signal: AbortSignal) {
      if (!stream || !(source instanceof AudioContext)) return false;
      let input: MediaStreamAudioSourceNode | undefined;
      const attach = (track: MediaStreamTrack) => {
        const previous = input?.mediaStream.getAudioTracks()[0];
        if (track.readyState !== "live" || track === previous) return;
        if (previous) {
          previous.stop();
          stream.removeTrack(previous);
        }
        input?.disconnect();
        input = source.createMediaStreamSource(new MediaStream([track]));
        input.connect(analyser);
      };
      stream.onaddtrack = ({ track }) => attach(track);
      signal.addEventListener(
        "abort",
        () => {
          input?.disconnect();
          // Chromium can add tracks to an old capture when the player changes songs.
          stream.onaddtrack = ({ track }) => track.stop();
          for (const track of stream.getTracks()) track.stop();
        },
        { once: true },
      );
      try {
        for (const track of stream.getAudioTracks()) attach(track);
        await source.resume();
        return true;
      } catch {
        return false;
      }
    },
    resize(width: number, height: number) {
      if (disposed || !width || !height) return;
      const scale = Math.min(1, 960 / Math.max(width, height));
      const w = Math.round(width * scale);
      const h = Math.round(height * scale);
      if (canvas.width === w && canvas.height === h) return;
      canvas.width = w;
      canvas.height = h;
      renderer.setRendererSize(w, h);
    },
    async select(step: -1 | 0 | 1) {
      if (loading) return;
      loading = true;
      index = (index + step + names.length) % names.length;
      const name = names[index];
      const preset = name && presets[name];
      if (!preset) return onError();
      try {
        await renderer.loadPreset(preset, step ? 0.7 : 0);
      } catch {
        return onError();
      }
      if (disposed) return;
      loading = false;
      if (step) {
        try {
          localStorage.setItem(storageKey, name);
        } catch {}
      }
      onPreset(name);
    },
    render(bass?: number) {
      if (disposed) return;
      if (source instanceof AudioNode) analyser.getByteFrequencyData(spectrum);
      try {
        if (bass === undefined) return renderer.render();
        // Butterchurn takes PCM, so encode Beat's bass envelope as a low tone.
        for (let i = 0; i < samples.length; i++) {
          samples[i] = 128 + Math.round(Math.sin((4 * Math.PI * i) / samples.length) * bass * 0.49);
        }
        renderer.render({ audioLevels });
      } catch {
        onError();
      }
    },
    dispose() {
      disposed = true;
      if (source instanceof AudioNode) source.disconnect(analyser);
      analyser.disconnect();
      renderer.loseGLContext();
    },
  };
}

export type MilkDrop = ReturnType<typeof createMilkDrop>;
