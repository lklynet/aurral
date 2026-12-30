import type { UpdateInfo } from "electron-updater";
import type { UpdateChannel, UpdateState } from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { normalizeReleaseVersion, parseNightlyVersion } from "../../lib/release-version.ts";
import {
  normalizeDesktopUpdateReleaseNotes,
  releaseNotesOfOfferedVersion,
} from "../../lib/desktopReleaseNotes.ts";

const CHECK_EVERY_MS = 60 * 60_000;

export type Feed =
  | { provider: "github"; owner: string; repo: string }
  | { provider: "generic"; url: string };

export type Updater = {
  autoDownload: boolean;
  allowPrerelease: boolean;
  channel: string | null;
  fullChangelog: boolean;
  setFeedURL(feed: Feed): void;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: UpdateInfo } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
};

const GITHUB_FEED: Feed = { provider: "github", owner: "lklynet", repo: "aurral" };

const aurralVersion = ({ releaseName, version }: UpdateInfo) =>
  releaseName && parseNightlyVersion(releaseName)?.sha ? releaseName : version;

const isMissingFeed = (error: unknown) =>
  isRecord(error) && error.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";

async function fetchReleaseNotesByTag(version: string, fetchImpl: typeof fetch) {
  const tag = `v${encodeURIComponent(normalizeReleaseVersion(version))}`;
  try {
    const response = await fetchImpl(
      `https://api.github.com/repos/lklynet/aurral/releases/tags/${tag}`,
      {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Aurral-Desktop" },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return isRecord(body) && typeof body.body === "string" ? body.body : undefined;
  } catch {
    return undefined;
  }
}

export function createUpdates({
  updater,
  enabled,
  channel,
  onChange,
  beforeInstall,
  afterFailedInstall,
  fetchImpl = fetch,
}: {
  updater: Updater;
  enabled: boolean;
  channel: UpdateChannel;
  onChange: (state: UpdateState) => void;
  beforeInstall: () => Promise<void>;
  afterFailedInstall: () => void;
  fetchImpl?: typeof fetch;
}) {
  let state: UpdateState = enabled ? { status: "idle" } : { status: "off" };
  let activeChannel: UpdateChannel = channel;
  let installing: Promise<void> | null = null;

  const set = (next: UpdateState) => {
    state = next;
    onChange(next);
  };

  const applyChannel = (next: UpdateChannel) => {
    activeChannel = next;
    const nightly = next === "nightly";
    updater.channel = nightly ? "nightly" : "latest";
    updater.allowPrerelease = nightly;
    updater.fullChangelog = nightly;
    updater.setFeedURL(GITHUB_FEED);
  };

  const check = async (quiet: boolean) => {
    if (["off", "checking", "downloading", "ready"].includes(state.status)) return;
    if (!quiet) set({ status: "checking" });
    const checkedChannel = activeChannel;
    const next = await updater.checkForUpdates().then(
      async (found): Promise<UpdateState> => {
        if (!found?.isUpdateAvailable) return { status: "current" };
        const version = aurralVersion(found.updateInfo);
        const offeredNotes = releaseNotesOfOfferedVersion(found.updateInfo);
        const rawNotes =
          offeredNotes !== undefined
            ? offeredNotes
            : await fetchReleaseNotesByTag(version, fetchImpl);
        const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
          rawNotes,
          version,
          checkedChannel,
          found.updateInfo.releaseDate,
        );
        return { status: "available", version, releaseNotes, omittedReleaseCount };
      },
      (error: unknown): UpdateState =>
        isMissingFeed(error) ? { status: "current" } : { status: "failed", version: null },
    );
    if (state.status === "downloading" || state.status === "ready") return;
    if (!quiet || next.status === "available") set(next);
  };

  const install = async () => {
    if (state.status !== "ready" || installing) return;
    const attempt = beforeInstall();
    installing = attempt;
    await attempt;
    if (installing === attempt) updater.quitAndInstall(false, true);
  };

  const download = async (restart: boolean) => {
    if (state.status !== "available") return;
    const { version, releaseNotes, omittedReleaseCount } = state;
    set({ status: "downloading", version, percent: 0, releaseNotes, omittedReleaseCount });
    const downloaded = await updater.downloadUpdate().then(
      () => true,
      () => false,
    );
    if (!downloaded) return set({ status: "failed", version });
    set({ status: "ready", version, releaseNotes, omittedReleaseCount });
    if (restart) await install();
  };

  const setChannel = (next: UpdateChannel) => {
    if (!enabled) return;
    applyChannel(next);
    if (state.status === "checking" || state.status === "downloading" || state.status === "ready") {
      return;
    }
    set({ status: "idle" });
    return check(false);
  };

  const start = () => {
    if (!enabled) return;
    updater.autoDownload = false;
    applyChannel(activeChannel);
    setInterval(() => void check(true), CHECK_EVERY_MS).unref();
    return check(true);
  };

  const onProgress = (percent: number) => {
    if (state.status === "downloading" && Math.floor(percent) !== state.percent) {
      set({ ...state, percent: Math.floor(percent) });
    }
  };

  const onError = () => {
    if (state.status !== "downloading" && state.status !== "ready") return;
    set({ status: "failed", version: state.version });
    if (!installing) return;
    void installing.then(afterFailedInstall);
    installing = null;
  };

  return {
    state: () => state,
    start,
    onProgress,
    onError,
    check: () => check(false),
    checkQuiet: () => check(true),
    download,
    install,
    setChannel,
  };
}
