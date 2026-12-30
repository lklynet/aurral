import { isRecord } from "./isRecord.ts";
import { normalizeReleaseVersion } from "./release-version.ts";

export const DESKTOP_ORIGIN = "aurral://app";

// Android WebViews can't give a custom scheme an origin, so the app uses a name
// that browsers reserve for the device itself.
export const ANDROID_ORIGIN = "http://aurral.localhost";

export const DESKTOP_SERVER_PORT = 2875;

export const SERVER_EXIT_CODE_DATA_DIR_OWNED = 75;

export const DESKTOP_SERVER_ADDRESS = `http://127.0.0.1:${DESKTOP_SERVER_PORT}`;

export const DESKTOP_API_FEATURE = "desktopApp";

export const ANDROID_API_FEATURE = "androidApp";

export const DESKTOP_HUB_SIGN_IN_FEATURE = "desktopHubSignIn";

export const DESKTOP_OIDC_SIGN_IN_FEATURE = "desktopOidcSignIn";

const SIGN_IN_CALLBACK_PATHS = [
  "/connect/callback",
  "/api/auth/hub/callback",
  "/api/auth/oidc/callback",
] as const;

export type SignInCallbackPath = (typeof SIGN_IN_CALLBACK_PATHS)[number];

export const isSignInCallbackPath = (value: string): value is SignInCallbackPath =>
  SIGN_IN_CALLBACK_PATHS.some((path) => path === value);

export type LocalServerState =
  | { status: "off" }
  | { status: "starting" }
  | { status: "running"; networkAddress: string | null }
  | { status: "failed"; reason: "portInUse" | "crashed"; detail: string };

export type UpdateChannel = "stable" | "nightly";

export type DesktopSettings = {
  runServer: boolean;
  shareOnNetwork: boolean;
  openAtLogin: boolean;
  discordPresence: boolean;
  closeToTray: boolean;
  updateChannel: UpdateChannel;
};

export type DesktopUpdateReleaseNote = {
  version: string;
  releasedAt?: string;
  intro?: string;
  stats?: string;
  footer?: string;
  items: string[];
  totalItems: number;
};

export type UpdateState =
  | { status: "off" }
  | { status: "idle" }
  | { status: "checking" }
  | { status: "current" }
  | { status: "failed"; version: string | null }
  | {
      status: "available";
      version: string;
      releaseNotes: DesktopUpdateReleaseNote[];
      omittedReleaseCount: number;
    }
  | {
      status: "ready";
      version: string;
      releaseNotes: DesktopUpdateReleaseNote[];
      omittedReleaseCount: number;
    }
  | {
      status: "downloading";
      version: string;
      percent: number;
      releaseNotes: DesktopUpdateReleaseNote[];
      omittedReleaseCount: number;
    };

export const DESKTOP_RELEASES = "https://github.com/lklynet/aurral/releases";

export const desktopReleaseUrl = (version: string) =>
  `${DESKTOP_RELEASES}/tag/v${encodeURIComponent(normalizeReleaseVersion(version))}`;

export const desktopDownloadUrl = (channel: UpdateChannel) =>
  channel === "nightly" ? DESKTOP_RELEASES : `${DESKTOP_RELEASES}/latest`;

export type DesktopInfo = {
  version: string;
  dataDir: string;
  libraryDir: string;
  update: UpdateState;
};

export type ServerProbe = {
  version: string;
  apiVersion: number;
  authRequired: boolean;
  onboardingRequired: boolean;
  features: string[];
  connectInstanceId?: string;
};

const positiveInt = (value: unknown, fallback: number) =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;

export const parseServerProbe = (body: unknown): ServerProbe | null => {
  if (!isRecord(body) || typeof body.appVersion !== "string") return null;
  const api = isRecord(body.api) ? body.api : null;
  const features: unknown[] = api && Array.isArray(api.features) ? api.features : [];
  const connectInstanceId =
    typeof body.connectInstanceId === "string" && body.connectInstanceId
      ? body.connectInstanceId
      : undefined;
  return {
    version: body.appVersion,
    apiVersion: positiveInt(api?.version, 1),
    authRequired: body.authRequired === true,
    onboardingRequired: body.onboardingRequired === true,
    features: features.filter((feature) => typeof feature === "string"),
    ...(connectInstanceId && { connectInstanceId }),
  };
};

type LocalRequest = {
  url: string;
  method: "GET" | "POST" | "DELETE";
  headers: Record<string, string>;
  body: string | null;
};

export type LocalResponse = { status: number; contentType: string; body: string };

export type SignInCallback = { code: string; state: string } | { error: string };

export type MediaCommand = "toggle" | "next" | "previous";

export type NowPlaying = {
  title: string;
  artist: string;
  album?: string;
  artwork?: string;
  playing: boolean;
  positionMs?: number;
  durationMs?: number;
} | null;

export type DesktopInvoke = {
  "file:download": (url: string) => void;
  "app:info": () => DesktopInfo;
  "update:check": () => void;
  "update:download": (restartWhenReady: boolean) => void;
  "update:install": () => void;
  "server:state": () => LocalServerState;
  "server:start": () => LocalServerState;
  "server:stop": () => void;
  "server:teardown": (options?: { preservePaths?: string[] }) => void;
  "server:reveal": (target: "data" | "log") => void;
  "server:probe": (address: string, timeoutMs?: number) => ServerProbe | null;
  "server:request": (request: LocalRequest) => LocalResponse | null;
  "settings:get": () => DesktopSettings;
  "settings:update": (
    patch: Partial<
      Pick<
        DesktopSettings,
        "shareOnNetwork" | "openAtLogin" | "discordPresence" | "closeToTray" | "updateChannel"
      >
    >,
  ) => DesktopSettings;
  "signIn:begin": (path?: SignInCallbackPath) => string;
  "signIn:finish": (authorizeUrl: string) => SignInCallback;
  "signIn:cancel": () => void;
  "folder:choose": () => string | null;
};

type DesktopSend = {
  "tray:ready": (ready: boolean) => void;
  "tray:resize": (height: number) => void;
  "tray:showApp": () => void;
  "tray:quit": () => void;
  "nowPlaying:set": (nowPlaying: NowPlaying) => void;
};

export type DesktopEvents = {
  "tray:open": string;
  "server:changed": LocalServerState;
  "update:changed": UpdateState;
  "media:command": MediaCommand;
};

export type AurralDesktop = {
  platform: string;
  invoke: <K extends keyof DesktopInvoke>(
    channel: K,
    ...args: Parameters<DesktopInvoke[K]>
  ) => Promise<ReturnType<DesktopInvoke[K]>>;
  send: <K extends keyof DesktopSend>(channel: K, ...args: Parameters<DesktopSend[K]>) => void;
  on: <K extends keyof DesktopEvents>(
    channel: K,
    listener: (payload: DesktopEvents[K]) => void,
  ) => () => void;
};
