import fs from "node:fs";
import path from "node:path";
import type { DesktopSettings } from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";

export type WindowBounds = { x: number; y: number; width: number; height: number };

type Stored = DesktopSettings & { windowBounds: WindowBounds | null; windowMaximized: boolean };

const isBounds = (value: unknown): value is WindowBounds =>
  isRecord(value) && ["x", "y", "width", "height"].every((key) => Number.isFinite(value[key]));

export function createDesktopSettings(
  dir: string,
  defaultChannel: DesktopSettings["updateChannel"],
) {
  const file = path.join(dir, "desktop-settings.json");
  const defaults: Stored = {
    runServer: false,
    shareOnNetwork: false,
    openAtLogin: false,
    discordPresence: false,
    closeToTray: true,
    updateChannel: defaultChannel,
    windowBounds: null,
    windowMaximized: false,
  };

  const parse = (value: unknown): Stored => {
    if (!isRecord(value)) return defaults;
    const flag = (
      key:
        | "runServer"
        | "shareOnNetwork"
        | "openAtLogin"
        | "discordPresence"
        | "closeToTray"
        | "windowMaximized",
    ) => (typeof value[key] === "boolean" ? value[key] : defaults[key]);
    return {
      runServer: flag("runServer"),
      shareOnNetwork: flag("shareOnNetwork"),
      openAtLogin: flag("openAtLogin"),
      discordPresence: flag("discordPresence"),
      closeToTray: flag("closeToTray"),
      updateChannel:
        value.updateChannel === "stable" || value.updateChannel === "nightly"
          ? value.updateChannel
          : defaults.updateChannel,
      windowBounds: isBounds(value.windowBounds) ? value.windowBounds : null,
      windowMaximized: flag("windowMaximized"),
    };
  };

  let current: Stored = (() => {
    try {
      return parse(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      return defaults;
    }
  })();

  const write = () => {
    fs.mkdirSync(dir, { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(current, null, 2));
    fs.renameSync(temp, file);
  };

  return {
    get: (): DesktopSettings => ({
      runServer: current.runServer,
      shareOnNetwork: current.shareOnNetwork,
      openAtLogin: current.openAtLogin,
      discordPresence: current.discordPresence,
      closeToTray: current.closeToTray,
      updateChannel: current.updateChannel,
    }),
    windowBounds: () => current.windowBounds,
    windowMaximized: () => current.windowMaximized,
    update: (patch: Partial<Stored>) => {
      current = parse({ ...current, ...patch });
      write();
      return current;
    },
  };
}
