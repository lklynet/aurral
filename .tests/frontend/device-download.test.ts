import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vite-plus/test";
import type { ToastContent } from "../../frontend/src/components/Toast.tsx";
import { saveFromShareSheet } from "../../frontend/src/utils/deviceDownload.ts";

const share = vi.fn(async (_data: ShareData) => {});
const showInfo = vi.fn((_toast: string | ToastContent) => {});
const showError = vi.fn((_message: string) => {});
const save = () => saveFromShareSheet({ albumId: 7, trackId: 9 }, { showInfo, showError });
const blocked = (name: string) => new DOMException("", name);

const location = { href: "https://aurral.example/album/7" };

beforeEach(() => {
  vi.stubGlobal("window", { isSecureContext: true, location });
  vi.stubGlobal("navigator", { share });
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response("audio", {
          headers: {
            "Content-Type": "audio/flac",
            "Content-Disposition": `attachment; filename="01 ?.flac"; filename*=UTF-8''01%20%E2%80%A6.flac`,
          },
        }),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("the home-screen app shares the song under the server's file name", async () => {
  await save();
  const url = String(vi.mocked(fetch).mock.calls[0]?.[0]);
  assert.equal(url, "https://aurral.example/api/library/file-downloads/track/7/9");
  const file = share.mock.calls[0]?.[0].files?.[0];
  assert.equal(file?.name, "01 ….flac");
  assert.equal(file.type, "audio/flac");
  assert.equal(await file.text(), "audio");
});

test("closing the share sheet is not an error", async () => {
  share.mockRejectedValueOnce(blocked("AbortError"));
  await save();
  assert.equal(showError.mock.calls.length, 0);
});

test("a download too slow for the first tap waits for another", async () => {
  share.mockRejectedValueOnce(blocked("NotAllowedError"));
  await save();
  const toast = showInfo.mock.lastCall?.[0];
  assert.ok(typeof toast === "object");
  assert.equal(share.mock.calls.length, 1);
  toast.action?.onClick();
  assert.equal(share.mock.calls.length, 2);
  assert.equal(vi.mocked(fetch).mock.calls.length, 1);
});

test("plain HTTP points to Safari without fetching the file", async () => {
  vi.stubGlobal("window", { isSecureContext: false, location });
  await save();
  assert.match(showError.mock.lastCall?.[0] ?? "", /Safari/);
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
});
