import type { UpdateInfo } from "electron-updater";
import { DESKTOP_RELEASES, type UpdateChannel, type UpdateState } from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";

const CHECK_EVERY_MS = 6 * 60 * 60_000;

export type Feed =
  | { provider: "github"; owner: string; repo: string }
  | { provider: "generic"; url: string };

export type Updater = {
  autoDownload: boolean;
  allowPrerelease: boolean;
  setFeedURL(feed: Feed): void;
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: UpdateInfo } | null>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void;
};

const FEEDS: Record<UpdateChannel, Feed> = {
  stable: { provider: "github", owner: "lklynet", repo: "aurral" },
  nightly: { provider: "generic", url: `${DESKTOP_RELEASES}/download/nightly` },
};

const aurralVersion = ({ releaseName, version }: UpdateInfo) => releaseName ?? version;

const isMissingFeed = (error: unknown) =>
  isRecord(error) && error.code === "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";

export function createUpdates({
  updater,
  enabled,
  channel,
  onChange,
  beforeInstall,
  afterFailedInstall,
}: {
  updater: Updater;
  enabled: boolean;
  channel: UpdateChannel;
  onChange: (state: UpdateState) => void;
  beforeInstall: () => Promise<void>;
  afterFailedInstall: () => void;
}) {
  let state: UpdateState = enabled ? { status: "idle" } : { status: "off" };
  let installing: Promise<void> | null = null;

  const set = (next: UpdateState) => {
    state = next;
    onChange(next);
  };

  const check = async (quiet: boolean) => {
    if (["off", "checking", "downloading", "ready"].includes(state.status)) return;
    if (!quiet) set({ status: "checking" });
    const next = await updater.checkForUpdates().then(
      (found): UpdateState =>
        found?.isUpdateAvailable
          ? { status: "available", version: aurralVersion(found.updateInfo) }
          : { status: "current" },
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
    const { version } = state;
    set({ status: "downloading", version, percent: 0 });
    const downloaded = await updater.downloadUpdate().then(
      () => true,
      () => false,
    );
    if (!downloaded) return set({ status: "failed", version });
    set({ status: "ready", version });
    if (restart) await install();
  };

  const setChannel = (next: UpdateChannel) => {
    if (!enabled) return;
    updater.setFeedURL(FEEDS[next]);
    if (state.status === "checking" || state.status === "downloading" || state.status === "ready") {
      return;
    }
    set({ status: "idle" });
    return check(false);
  };

  const start = () => {
    if (!enabled) return;
    updater.autoDownload = false;
    updater.allowPrerelease = false;
    updater.setFeedURL(FEEDS[channel]);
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
    download,
    install,
    setChannel,
  };
}
