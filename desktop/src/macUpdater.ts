import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { UpdateInfo } from "electron-updater";
import { isRecord } from "../../lib/isRecord.ts";
import type { Feed, Updater } from "./updates.ts";

const execFileAsync = promisify(execFile);

export const MAC_SWAP_SCRIPT = `
pid="$AURRAL_SWAP_PID"
target="$AURRAL_SWAP_TARGET"
staged="$AURRAL_SWAP_STAGED"
stage_dir="$AURRAL_SWAP_STAGE_DIR"
backup="$AURRAL_SWAP_BACKUP"
launcher="$AURRAL_SWAP_LAUNCHER"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 150 ]; do
  sleep 0.2
  i=$((i + 1))
done
if kill -0 "$pid" 2>/dev/null; then
  exit 1
fi
[ -d "$staged" ] || exit 1
rm -rf "$backup"
if [ -e "$target" ]; then
  mv "$target" "$backup" || exit 1
fi
if mv "$staged" "$target"; then
  rm -rf "$backup" "$stage_dir"
  if [ -n "$launcher" ]; then
    "$launcher" "$target"
  fi
else
  rm -rf "$target"
  if [ -e "$backup" ]; then
    mv "$backup" "$target"
  fi
  exit 1
fi
`;

export function resolveMacAppBundle(execPath: string) {
  let current = path.resolve(execPath);
  while (current !== path.dirname(current)) {
    if (current.endsWith(".app")) return current;
    current = path.dirname(current);
  }
  return null;
}

export function assertReplaceableMacBundle(appPath: string | null): asserts appPath is string {
  if (!appPath || !appPath.endsWith(".app")) {
    throw new Error("Aurral is not running from a macOS application bundle");
  }
  if (appPath.startsWith("/Volumes/") || appPath.includes("/AppTranslocation/")) {
    throw new Error("Move Aurral to Applications before updating");
  }
  fs.accessSync(appPath, fs.constants.W_OK);
  fs.accessSync(path.dirname(appPath), fs.constants.W_OK);
}

function resolveMacZipUrl(chosenUrl: string, updateInfo: UpdateInfo, feed: Feed): string {
  if (/^https?:\/\//i.test(chosenUrl)) return chosenUrl;
  if (feed.provider === "generic") {
    const base = feed.url.endsWith("/") ? feed.url : `${feed.url}/`;
    const encoded = chosenUrl
      .split("/")
      .map((part) => encodeURIComponent(part))
      .join("/");
    return new URL(encoded, base).toString();
  }
  const tag =
    isRecord(updateInfo) && typeof updateInfo.tag === "string" && updateInfo.tag
      ? updateInfo.tag
      : `v${updateInfo.version}`;
  const name = encodeURIComponent(chosenUrl.replace(/ /g, "-"));
  return `https://github.com/${feed.owner}/${feed.repo}/releases/download/${encodeURIComponent(tag)}/${name}`;
}

export function resolveMacZipAsset(
  updateInfo: UpdateInfo,
  feed: Feed,
  arch: string = process.arch,
) {
  const zips = updateInfo.files.filter(
    (file) =>
      file.url.toLowerCase().endsWith(".zip") &&
      typeof file.sha512 === "string" &&
      file.sha512.length > 0,
  );
  const isArm64 = arch === "arm64";
  const matching = zips.filter((file) => isArm64 === file.url.includes("arm64"));
  const chosen = matching[0] ?? (isArm64 ? zips[0] : undefined);
  if (!chosen) throw new Error("No macOS zip asset found in update metadata");

  const url = resolveMacZipUrl(chosen.url, updateInfo, feed);
  const parsed = new URL(url);
  const allowHttp = feed.provider === "generic" && feed.url.startsWith("http://");
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error(`Refusing non-HTTPS update URL: ${url}`);
  }

  return { url, sha512: chosen.sha512, size: chosen.size ?? null };
}

const defaultExtractZip = async (zipPath: string, extractDir: string) => {
  await execFileAsync("ditto", ["-xk", zipPath, extractDir]);
};

const defaultClearQuarantine = async (appPath: string) => {
  await execFileAsync("xattr", ["-dr", "com.apple.quarantine", appPath]).catch(() => {});
};

const findExtractedBundle = (extractDir: string, targetName: string) => {
  const bundles = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
    .map((entry) => entry.name);
  let match: string | null = null;
  if (bundles.includes(targetName)) match = targetName;
  else if (bundles.length === 1) match = bundles[0] ?? null;
  if (!match) throw new Error("Update archive did not contain a macOS application bundle");
  const fullPath = path.join(extractDir, match);
  if (!fs.existsSync(path.join(fullPath, "Contents", "MacOS"))) {
    throw new Error("Extracted macOS application bundle is incomplete");
  }
  return fullPath;
};

type MacSelfReplaceOptions = {
  base: Updater;
  appPath: string | null;
  stagingRoot: string;
  onProgress: (percent: number) => void;
  onError: () => void;
  exitApp: () => void;
  arch?: string;
  pid?: number;
  launcher?: string;
  fetchImpl?: typeof fetch;
  extractZip?: (zipPath: string, extractDir: string) => Promise<void>;
  clearQuarantine?: (appPath: string) => Promise<void>;
};

export function createMacSelfReplaceUpdater({
  base,
  appPath,
  stagingRoot,
  onProgress,
  onError,
  exitApp,
  arch = process.arch,
  pid = process.pid,
  launcher = "/usr/bin/open",
  fetchImpl = fetch,
  extractZip = defaultExtractZip,
  clearQuarantine = defaultClearQuarantine,
}: MacSelfReplaceOptions): Updater {
  let feed: Feed | null = null;
  let pending: { feed: Feed; updateInfo: UpdateInfo } | null = null;
  let staged: { stageDir: string; appPath: string } | null = null;

  fs.rmSync(stagingRoot, { recursive: true, force: true });

  return {
    get autoDownload() {
      return base.autoDownload;
    },
    set autoDownload(value) {
      base.autoDownload = value;
    },
    get allowPrerelease() {
      return base.allowPrerelease;
    },
    set allowPrerelease(value) {
      base.allowPrerelease = value;
    },
    get channel() {
      return base.channel;
    },
    set channel(value) {
      base.channel = value;
    },
    get fullChangelog() {
      return base.fullChangelog;
    },
    set fullChangelog(value) {
      base.fullChangelog = value;
    },
    setFeedURL(next) {
      feed = next;
      base.setFeedURL(next);
    },
    async checkForUpdates() {
      const checkedFeed = feed;
      const result = await base.checkForUpdates();
      pending =
        result?.isUpdateAvailable && checkedFeed && checkedFeed === feed
          ? { feed: checkedFeed, updateInfo: result.updateInfo }
          : null;
      return result;
    },
    async downloadUpdate() {
      if (!pending) throw new Error("No pending macOS update");
      assertReplaceableMacBundle(appPath);
      const asset = resolveMacZipAsset(pending.updateInfo, pending.feed, arch);
      await fsPromises.rm(stagingRoot, { recursive: true, force: true });
      const stageDir = path.join(stagingRoot, randomUUID());
      const zipPath = path.join(stageDir, "update.zip");
      const extractDir = path.join(stageDir, "extracted");
      await fsPromises.mkdir(extractDir, { recursive: true });
      try {
        const response = await fetchImpl(asset.url, { redirect: "follow" });
        if (!response.ok || !response.body) {
          throw new Error(`Update download failed (${response.status})`);
        }
        const total = Number(response.headers.get("content-length")) || asset.size || 0;
        const hash = createHash("sha512");
        const reader = response.body.getReader();
        const handle = await fsPromises.open(zipPath, "w");
        let received = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            hash.update(value);
            await handle.write(value);
            received += value.byteLength;
            if (total > 0) onProgress(Math.min(99, (received / total) * 100));
          }
        } finally {
          await handle.close();
        }
        const actual = Buffer.from(hash.digest("base64"), "utf8");
        const expected = Buffer.from(asset.sha512, "utf8");
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
          throw new Error("Update checksum mismatch");
        }
        await extractZip(zipPath, extractDir);
        await fsPromises.rm(zipPath, { force: true });
        const extractedApp = findExtractedBundle(extractDir, path.basename(appPath));
        await clearQuarantine(extractedApp);
        staged = { stageDir, appPath: extractedApp };
        onProgress(100);
        return [extractedApp];
      } catch (error) {
        staged = null;
        await fsPromises.rm(stageDir, { recursive: true, force: true });
        throw error;
      }
    },
    quitAndInstall() {
      if (!staged || !appPath) {
        onError();
        return;
      }
      const backupPath = `${appPath}.aurral-old-${pid}`;
      try {
        const helper = spawn("/bin/sh", ["-c", MAC_SWAP_SCRIPT], {
          detached: true,
          stdio: "ignore",
          env: {
            ...process.env,
            AURRAL_SWAP_PID: String(pid),
            AURRAL_SWAP_TARGET: appPath,
            AURRAL_SWAP_STAGED: staged.appPath,
            AURRAL_SWAP_STAGE_DIR: staged.stageDir,
            AURRAL_SWAP_BACKUP: backupPath,
            AURRAL_SWAP_LAUNCHER: launcher,
          },
        });
        helper.unref();
        staged = null;
        exitApp();
      } catch {
        onError();
      }
    },
  };
}
