import { parseSmartRepeat } from "../../../../lib/smartRepeat.ts";

export async function prepareRepeat(src: string, signal: AbortSignal) {
  const url = new URL(src, window.location.href);
  if (!/\/(?:library\/(?:file-)?stream|playlists\/stream)\//.test(url.pathname)) return null;
  url.searchParams.set("smartRepeat", "1");
  const response = await fetch(url, { signal, credentials: "same-origin", redirect: "error" });
  if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel();
    return null;
  }
  return parseSmartRepeat(await response.json());
}
