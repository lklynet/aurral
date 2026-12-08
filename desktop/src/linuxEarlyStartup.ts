import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../lib/isRecord.ts";

const WAYLAND_COLOR_MANAGER_FEATURE = "WaylandWpColorManagerV1";
export const LINUX_SCALE_FACTOR_FILE = "linux-device-scale-factor";

// Hyprland 0.48.0–0.50.1 rejects advertised set_primaries (hyprwm/Hyprland#9444).
const AFFECTED_HYPRLAND_RELEASE_COMMITS: ReadonlyMap<string, string> = new Map([
  ["0.48.0", "5ee35f914f921e5696030698e74fb5566a804768"],
  ["0.48.1", "29e2e59fdbab8ed2cc23a20e3c6043d5decb5cdc"],
  ["0.49.0", "9958d297641b5c84dcff93f9039d80a5ad37ab00"],
  ["0.50.0", "c4a4c341568944bd4fb9cd503558b2de602c0213"],
  ["0.50.1", "4e242d086e20b32951fdc0ebcbfb4d41b5be8dcc"],
]);

const trimNonEmpty = (value: string | undefined): string | null => {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
};

const featureListNames = (value: string | null): string[] =>
  (value ?? "").split(",").flatMap((entry) => entry.trim().match(/^\*?([^<:]+)/)?.[1] ?? []);

const isHyprlandSession = (env: NodeJS.ProcessEnv): boolean =>
  (trimNonEmpty(env.XDG_CURRENT_DESKTOP) ?? trimNonEmpty(env.XDG_SESSION_DESKTOP) ?? "")
    .split(":")
    .some((name) => name.trim().toLowerCase() === "hyprland");

function hasBrokenColorManager(readHyprctlVersionJson: () => string): boolean {
  try {
    const parsed: unknown = JSON.parse(readHyprctlVersionJson());
    if (
      !isRecord(parsed) ||
      typeof parsed.version !== "string" ||
      typeof parsed.tag !== "string" ||
      typeof parsed.commit !== "string" ||
      typeof parsed.dirty !== "boolean"
    ) {
      return false;
    }
    return (
      AFFECTED_HYPRLAND_RELEASE_COMMITS.get(parsed.version) === parsed.commit &&
      parsed.tag === `v${parsed.version}` &&
      !parsed.dirty
    );
  } catch {
    return false;
  }
}

export function resolveLinuxDisableFeaturesSwitch(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly ozonePlatform: string | null;
  readonly enableFeatures: string | null;
  readonly disableFeatures: string | null;
  readonly readHyprctlVersionJson: () => string;
}): string | null {
  if (input.ozonePlatform !== "wayland" || !isHyprlandSession(input.env)) return null;
  if (featureListNames(input.enableFeatures).includes(WAYLAND_COLOR_MANAGER_FEATURE)) return null;
  if (featureListNames(input.disableFeatures).includes(WAYLAND_COLOR_MANAGER_FEATURE)) return null;
  if (!hasBrokenColorManager(input.readHyprctlVersionJson)) return null;
  return input.disableFeatures === null
    ? WAYLAND_COLOR_MANAGER_FEATURE
    : `${input.disableFeatures},${WAYLAND_COLOR_MANAGER_FEATURE}`;
}

export type CommandLineLike = {
  hasSwitch: (name: string) => boolean;
  getSwitchValue: (name: string) => string;
  appendSwitch: (name: string, value?: string) => void;
};

const isValidScaleFactor = (value: string) =>
  value.trim().length > 0 && Number.isFinite(Number(value)) && Number(value) > 0;

export function restoreLinuxDeviceScaleFactor(input: {
  readonly stateDir: string;
  readonly commandLine: CommandLineLike;
}): void {
  const scaleFile = path.join(input.stateDir, LINUX_SCALE_FACTOR_FILE);
  const switchName = "force-device-scale-factor";
  if (input.commandLine.hasSwitch(switchName)) {
    const value = input.commandLine.getSwitchValue(switchName).trim();
    if (isValidScaleFactor(value)) {
      try {
        fs.mkdirSync(input.stateDir, { recursive: true });
        fs.writeFileSync(scaleFile, value);
      } catch {}
    }
    return;
  }
  try {
    const saved = fs.readFileSync(scaleFile, "utf8").trim();
    if (isValidScaleFactor(saved)) {
      input.commandLine.appendSwitch(switchName, saved);
    }
  } catch {}
}

export function applyLinuxEarlyStartup(input: {
  readonly stateDir: string;
  readonly commandLine: CommandLineLike;
  readonly env?: NodeJS.ProcessEnv;
}): void {
  const env = input.env ?? process.env;
  restoreLinuxDeviceScaleFactor({ stateDir: input.stateDir, commandLine: input.commandLine });

  const ozonePlatform = input.commandLine.hasSwitch("ozone-platform")
    ? trimNonEmpty(input.commandLine.getSwitchValue("ozone-platform"))
    : trimNonEmpty(env.XDG_SESSION_TYPE);
  const enableFeatures = input.commandLine.hasSwitch("enable-features")
    ? trimNonEmpty(input.commandLine.getSwitchValue("enable-features"))
    : null;
  const disableFeatures = input.commandLine.hasSwitch("disable-features")
    ? trimNonEmpty(input.commandLine.getSwitchValue("disable-features"))
    : null;

  const nextDisable = resolveLinuxDisableFeaturesSwitch({
    env,
    ozonePlatform,
    enableFeatures,
    disableFeatures,
    readHyprctlVersionJson: () =>
      execFileSync("hyprctl", ["version", "-j"], {
        encoding: "utf8",
        timeout: 1500,
        stdio: ["ignore", "pipe", "ignore"],
      }),
  });
  if (nextDisable) {
    input.commandLine.appendSwitch("disable-features", nextDisable);
  }
}
