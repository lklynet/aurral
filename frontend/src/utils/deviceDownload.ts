import { parseResponse } from "hono/client";
import { libraryFileDownloadsClient } from "./api/clients/libraryFileDownloads.ts";
import { resolveApiPath } from "./api/core.ts";
import { desktop } from "./desktop.ts";

export type DownloadTarget = { albumId: number | string; trackId?: number | string };

export async function downloadToDevice(target: DownloadTarget, format: "raw" | "mp3" | "opus") {
  const { token } = await parseResponse(libraryFileDownloadsClient.token.$post());
  const album = encodeURIComponent(target.albumId);
  const resource =
    target.trackId == null
      ? `album/${album}`
      : `track/${album}/${encodeURIComponent(target.trackId)}`;
  const url = new URL(resolveApiPath(`/library/file-downloads/${resource}`), window.location.href);
  url.searchParams.set("format", format);
  if (token) url.searchParams.set("st", token);
  if (desktop) {
    try {
      await desktop.invoke("file:download", url.href);
      return;
    } catch (error) {
      // Older Desktop versions have no handler for this channel.
      if (!(error instanceof Error && error.message.includes("No handler registered"))) throw error;
    }
  }
  const anchor = document.createElement("a");
  anchor.hidden = true;
  anchor.href = url.href;
  anchor.download = "";
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
