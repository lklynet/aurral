import { parse as parseContentDisposition } from "content-disposition";
import { parseResponse } from "hono/client";
import { libraryFileDownloadsClient } from "./api/clients/libraryFileDownloads.ts";
import type { ToastContent } from "../components/Toast.tsx";
import { apiFetchWithin, resolveApiPath } from "./api/core.ts";
import { shareFiles } from "./browserCapabilities.ts";
import { desktop } from "./desktop.ts";

export type DownloadTarget = { albumId: number | string; trackId?: number | string };

const fetchFile = apiFetchWithin(30 * 60 * 1000);

function downloadUrl(target: DownloadTarget) {
  const album = encodeURIComponent(target.albumId);
  const resource =
    target.trackId == null
      ? `album/${album}`
      : `track/${album}/${encodeURIComponent(target.trackId)}`;
  return new URL(resolveApiPath(`/library/file-downloads/${resource}`), window.location.href);
}

async function fetchDownload(target: DownloadTarget) {
  const response = await fetchFile(downloadUrl(target));
  const header = parseContentDisposition(response.headers.get("Content-Disposition") ?? "");
  const blob = await response.blob();
  return new File([blob], header.parameters.filename ?? "download", { type: blob.type });
}

type Toasts = {
  showInfo: (toast: string | ToastContent) => void;
  showError: (message: string) => void;
};

// iOS opens a download link over the home-screen app with no way back, so share the file instead.
export async function saveFromShareSheet(target: DownloadTarget, { showInfo, showError }: Toasts) {
  if (!window.isSecureContext) {
    showError("Open Aurral in Safari to download. The home-screen app can only save over HTTPS.");
    return;
  }
  showInfo("Preparing your download");
  const files = [await fetchDownload(target)];
  try {
    await shareFiles({ files });
  } catch (error) {
    if (!(error instanceof Error && error.name === "NotAllowedError")) throw error;
    // iOS wants a fresh tap when the file took too long to arrive.
    showInfo({
      message: "Your download is ready",
      duration: Infinity,
      action: {
        label: "Save",
        onClick: () =>
          void shareFiles({ files }).catch(() => showError("Could not save the download")),
      },
    });
  }
}

export async function downloadToDevice(target: DownloadTarget) {
  const { token } = await parseResponse(libraryFileDownloadsClient.token.$post());
  const url = downloadUrl(target);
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
