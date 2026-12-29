import { InfiniteBeats } from "./plan.ts";

declare const navigator: Navigator & { audioSession?: { type: string } };

const trackStream = /\/(?:library\/(?:file-)?stream|playlists\/stream)\//;

function createPlaybackContext() {
  const session = navigator.audioSession;
  if (session?.type === "auto") session.type = "playback";
  return new AudioContext();
}

async function loadGraph(src: URL, signal: AbortSignal) {
  src.searchParams.set("smartRepeat", "1");
  const response = await fetch(src, { signal, credentials: "same-origin", redirect: "error" });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    return null;
  }
  const [{ parseSmartRepeat }, json] = await Promise.all([
    import("../../../../lib/smartRepeat.ts"),
    response.json().then((body: unknown) => body),
  ]);
  const plan = parseSmartRepeat(json);
  return plan?.jumps.length ? new InfiniteBeats(plan) : null;
}

export async function prepareRepeat(src: string, signal: AbortSignal, canTranscode = false) {
  const url = new URL(src, window.location.href);
  if (!trackStream.test(url.pathname)) return null;
  try {
    const context = createPlaybackContext();
    const close = () => {
      void context.close().catch(() => {});
    };
    signal.addEventListener("abort", close, { once: true });
    const [graph] = await Promise.all([loadGraph(url, signal), context.resume()]);
    if (!graph || signal.aborted) return null;
    const buffer = await decodeTrack(context, src, signal, canTranscode);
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

async function readAudio(response: Response, budgetSeconds: number) {
  const bytes = Number(response.headers.get("content-length"));
  const lossless = /^audio\/(?:flac|wav|aiff)/i.test(response.headers.get("content-type") ?? "");
  if (!response.body || !lossless || !(bytes > 8 * 1024 ** 2)) return response.arrayBuffer();

  let received = 0;
  const transfer = new AbortController();
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }),
    { signal: transfer.signal },
  );
  const timer = setTimeout(() => {
    if (received * budgetSeconds < bytes) transfer.abort();
  }, 1000);
  try {
    return await new Response(body).arrayBuffer();
  } finally {
    clearTimeout(timer);
  }
}

export async function decodeTrack(
  context: AudioContext,
  src: string,
  signal: AbortSignal,
  canTranscode = false,
  budgetSeconds = 12,
) {
  const url = new URL(src, window.location.href);
  const retry = canTranscode && trackStream.test(url.pathname) && !url.searchParams.has("format");

  async function decode(path: string, original: boolean) {
    const response = await fetch(path, { signal, credentials: "same-origin", redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = original ? await readAudio(response, budgetSeconds) : await response.arrayBuffer();
    signal.throwIfAborted();
    return context.decodeAudioData(data);
  }

  try {
    return await decode(src, retry);
  } catch (error) {
    if (!retry || signal.aborted) throw error;
    url.searchParams.set("format", "mp3");
    return decode(url.href, false);
  }
}
