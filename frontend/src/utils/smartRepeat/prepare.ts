import { parseSmartRepeat } from "../../../../lib/smartRepeat.ts";
import { InfiniteBeats } from "./plan.ts";

async function loadGraph(src: URL, signal: AbortSignal) {
  src.searchParams.set("smartRepeat", "1");
  const response = await fetch(src, { signal, credentials: "same-origin", redirect: "error" });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    return null;
  }
  const plan = parseSmartRepeat(await response.json());
  return plan?.jumps.length ? new InfiniteBeats(plan) : null;
}

export async function prepareRepeat(src: string, signal: AbortSignal) {
  const url = new URL(src, window.location.href);
  if (!/\/(?:library\/(?:file-)?stream|playlists\/stream)\//.test(url.pathname)) return null;
  try {
    const context = new AudioContext();
    const close = () => {
      void context.close().catch(() => {});
    };
    signal.addEventListener("abort", close, { once: true });
    const [graph] = await Promise.all([loadGraph(url, signal), context.resume()]);
    if (!graph || signal.aborted) return null;
    const buffer = await decodeTrack(context, src, signal);
    if (!buffer) return null;
    let previous = -1;
    for (const { start } of graph.beats) {
      if (start < 0 || start <= previous || start >= buffer.duration) return null;
      previous = start;
    }
    return { context, buffer, graph };
  } catch {
    return null;
  }
}

export async function decodeTrack(context: AudioContext, src: string, signal: AbortSignal) {
  const response = await fetch(src, { signal, credentials: "same-origin", redirect: "error" });
  if (!response.ok) return null;
  const data = await response.arrayBuffer();
  signal.throwIfAborted();
  return context.decodeAudioData(data);
}
