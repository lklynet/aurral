import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  powerSaveBlocker,
  screen,
  session,
  shell,
  Tray,
  type BrowserWindowConstructorOptions,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type OpenDialogOptions,
} from "electron";
import { autoUpdater } from "electron-updater";
import fs from "node:fs";
import path from "node:path";
import {
  DESKTOP_SERVER_ADDRESS,
  DESKTOP_SERVER_PORT,
  desktopDownloadUrl,
  isSignInCallbackPath,
  type DesktopEvents,
  type DesktopInvoke,
  type LocalResponse,
  type MediaCommand,
  parseServerProbe,
  type NowPlaying,
  type ServerProbe,
} from "../../lib/desktop.ts";
import { DEEZER_DOMAINS, headersForHost } from "../../lib/deezer.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { releaseChannel, versionLabel } from "../../lib/release-version.ts";
import { APP_URL, handleAppProtocol, registerAppScheme } from "./appProtocol.ts";
import {
  buildDiscordActivity,
  isDiscordArtworkUrl,
  type DiscordActivity,
} from "./discordActivity.ts";
import { DiscordArtwork } from "./discordArtwork.ts";
import { DISCORD_APPLICATION_ID, DiscordPresence } from "./discordPresence.ts";
import {
  nextRendererReloadDelay,
  stopChildProcessesBeforeExit,
  stopZygotesBeforeExit,
} from "./desktopLifecycle.ts";
import { createDesktopSettings, type WindowBounds } from "./desktopSettings.ts";
import { removeLocalServerData } from "./desktopTeardown.ts";
import { applyLinuxEarlyStartup } from "./linuxEarlyStartup.ts";
import { createLocalServer, type ServerLayout } from "./localServer.ts";
import { createMacSelfReplaceUpdater, resolveMacAppBundle } from "./macUpdater.ts";
import { LOCAL_SERVER_RECOVERY_FILE } from "./serverRecovery.ts";
import { createSignIn } from "./signIn.ts";
import {
  parseRecoveryAction,
  readLastStartedVersion,
  recordSuccessfulStart,
  renderStartupRecoveryHtml,
  startupRecoveryDataUrl,
} from "./startupRecovery.ts";
import { updateThumbar } from "./thumbar.ts";
import { createTrayPlayer } from "./trayPlayer.ts";
import { createUpdates } from "./updates.ts";
import { clearStaleGpuCaches } from "./userDataCache.ts";
import { trackLabel, windowTitle } from "./windowTitle.ts";

const WM_SETTINGCHANGE = 0x001a;

// Electron reads the color of the Windows taskbar only when the theme for apps changes, so
// this changes it and puts it back.
const readTaskbarTheme = () => {
  nativeTheme.themeSource = nativeTheme.shouldUseDarkColors ? "light" : "dark";
  nativeTheme.themeSource = "system";
};
const HUB_ORIGIN = process.env.AURRAL_HUB_ORIGIN ?? "https://aurral.org";
const RELEASE_HIDDEN_AFTER_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const SHUTDOWN_STALL_MS = 12_000;
const LOCAL_REQUEST_PATHS = new Set([
  "/api/onboarding/complete",
  "/api/onboarding/hub-link",
  "/api/onboarding/restore",
  "/api/onboarding/restore/apply",
]);
const ALLOWED_PERMISSIONS = new Set([
  "clipboard-sanitized-write",
  "fullscreen",
  "local-network",
  "local-network-access",
  "loopback-network",
  "speaker-selection",
]);
const APP_ORIGIN = new URL(APP_URL).origin;
const isMac = process.platform === "darwin";
const isLinux = process.platform === "linux";
const TITLE_BAR_HEIGHT = 64;
const MAC_TRAFFIC_LIGHT_RADIUS = 7;

const titleBarOverlay = (themeColor: string) => {
  const rgb = Number.parseInt(themeColor.slice(1, 7), 16);
  const brightness = ((rgb >> 16) & 255) * 299 + ((rgb >> 8) & 255) * 587 + (rgb & 255) * 114;
  return {
    // Fully transparent (#00000000) renders opaque on Linux.
    color: "#01000000",
    symbolColor: brightness > 128_000 ? "#171717" : "#ffffff",
    height: TITLE_BAR_HEIGHT,
  };
};

const titleBar: Pick<
  BrowserWindowConstructorOptions,
  "titleBarStyle" | "titleBarOverlay" | "trafficLightPosition"
> = isMac
  ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 25 } }
  : { titleBarStyle: "hidden", titleBarOverlay: titleBarOverlay("#000000") };

const assetPath = (name: string) => path.join(app.getAppPath(), "assets", name);

const serverLayout = (): ServerLayout => {
  if (!app.isPackaged) {
    return {
      root: path.resolve(app.getAppPath(), ".."),
      entry: "backend/server.ts",
      node: process.env.AURRAL_DESKTOP_NODE ?? "node",
      binDir: null,
    };
  }
  const root = path.join(process.resourcesPath, "server");
  const binDir = path.join(root, "bin");
  return {
    root,
    entry: "backend/dist/server.mjs",
    binDir,
    // On Linux, sharp's libvips and Electron load separate GLibs into one process.
    node: process.platform === "linux" ? path.join(binDir, "node") : process.execPath,
  };
};

const webRoot = () =>
  app.isPackaged
    ? path.join(process.resourcesPath, "web")
    : path.resolve(app.getAppPath(), "..", "frontend", "dist-hosted");

const openExternal = (url: string) => {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
};

const probe = async (address: string, timeoutMs?: number): Promise<ServerProbe | null> => {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/health/bootstrap`;
  url.search = "";
  url.hash = "";
  const ms =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs)
      ? Math.min(Math.max(timeoutMs, 200), PROBE_TIMEOUT_MS)
      : PROBE_TIMEOUT_MS;
  const response = await net
    .fetch(url.toString(), { signal: AbortSignal.timeout(ms) })
    .catch(() => null);
  if (!response?.ok) return null;
  return parseServerProbe(await response.json().catch(() => null));
};

const readLocalRequestHeaders = (headersInput: unknown) => {
  const headers = new Headers();
  const given = isRecord(headersInput) ? headersInput : {};
  for (const name of ["authorization", "content-type"]) {
    const value = given[name];
    if (typeof value === "string") headers.set(name, value);
  }
  return headers;
};

const requestLocalServer = async (request: unknown): Promise<LocalResponse | null> => {
  if (!isRecord(request) || typeof request.url !== "string" || !URL.canParse(request.url)) {
    return null;
  }
  const url = new URL(request.url);
  if (url.origin !== DESKTOP_SERVER_ADDRESS || !LOCAL_REQUEST_PATHS.has(url.pathname)) return null;
  const method = request.method === "POST" || request.method === "DELETE" ? request.method : "GET";
  const body = method === "POST" && typeof request.body === "string" ? request.body : undefined;
  const response = await fetch(url, {
    method,
    headers: readLocalRequestHeaders(request.headers),
    body,
  }).catch(() => null);
  if (!response) return null;
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body: await response.text(),
  };
};

const optionalNowPlayingText = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

const optionalNowPlayingMs = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

const parseNowPlaying = (value: unknown): NowPlaying => {
  if (
    !isRecord(value) ||
    typeof value.title !== "string" ||
    typeof value.artist !== "string" ||
    typeof value.playing !== "boolean"
  ) {
    return null;
  }
  const album = optionalNowPlayingText(value.album);
  const artwork = optionalNowPlayingText(value.artwork);
  const positionMs = optionalNowPlayingMs(value.positionMs);
  const durationMs = optionalNowPlayingMs(value.durationMs);
  return {
    title: value.title,
    artist: value.artist,
    playing: value.playing,
    ...(album && { album }),
    ...(artwork && { artwork }),
    ...(positionMs !== undefined && { positionMs }),
    ...(durationMs !== undefined && { durationMs }),
  };
};

const sameNowPlaying = (left: NowPlaying, right: NowPlaying) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.title === right.title &&
    left.artist === right.artist &&
    left.playing === right.playing);

const trayLabel = (track: NonNullable<NowPlaying>) => {
  const label = trackLabel(track);
  return label.length > 48 ? `${label.slice(0, 47)}…` : label;
};

const onScreen = (bounds: WindowBounds) =>
  screen
    .getAllDisplays()
    .some(
      ({ workArea: area }) =>
        bounds.x < area.x + area.width &&
        bounds.x + bounds.width > area.x &&
        bounds.y < area.y + area.height &&
        bounds.y + bounds.height > area.y,
    );

const linuxAutostartFile = () => path.join(app.getPath("appData"), "autostart", "aurral.desktop");

const applyOpenAtLogin = (enabled: boolean) => {
  if (process.platform !== "linux") {
    app.setLoginItemSettings({ openAtLogin: enabled, args: ["--hidden"] });
    return;
  }
  const file = linuxAutostartFile();
  if (!enabled) {
    fs.rmSync(file, { force: true });
    return;
  }
  const executable = process.env.APPIMAGE ?? process.execPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `[Desktop Entry]\nType=Application\nName=Aurral\nExec="${executable}" --hidden\nX-GNOME-Autostart-enabled=true\n`,
  );
};

const readAppManifest = () => {
  try {
    const manifest: unknown = JSON.parse(
      fs.readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"),
    );
    return {
      version:
        isRecord(manifest) && typeof manifest.aurralVersion === "string"
          ? manifest.aurralVersion
          : null,
      macSelfReplace:
        isRecord(manifest) &&
        (manifest.aurralMacSelfReplace === true || manifest.aurralMacSelfReplace === "true"),
    };
  } catch {
    return { version: null, macSelfReplace: false };
  }
};

const startedHidden = () =>
  process.argv.includes("--hidden") || (isMac && app.getLoginItemSettings().wasOpenedAtLogin);

function buildApplicationMenu(
  checkForUpdatesFromMenu: () => Promise<void>,
  adjustZoom: (delta: number | null) => void,
): MenuItemConstructorOptions[] {
  const macZoomExtra: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: "Zoom In",
          accelerator: "CmdOrCtrl+Shift+=",
          visible: false,
          click: () => adjustZoom(0.5),
        },
      ]
    : [];
  return [
    isMac
      ? {
          label: app.name,
          submenu: [
            { role: "about" },
            { label: "Check for Updates…", click: () => void checkForUpdatesFromMenu() },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            { role: "quit" },
          ],
        }
      : { label: "File", submenu: [{ role: "quit" }] },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => adjustZoom(null) },
        { label: "Zoom In", accelerator: "CmdOrCtrl+=", click: () => adjustZoom(0.5) },
        {
          label: "Zoom In",
          accelerator: "CmdOrCtrl+Plus",
          visible: false,
          click: () => adjustZoom(0.5),
        },
        ...macZoomExtra,
        { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => adjustZoom(-0.5) },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
}

function registerProcessShutdownHooks(isQuitAllowed: () => boolean) {
  if (process.platform !== "win32") {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => app.quit());
    }
  }
  if (isLinux) {
    process.once("exit", () => {
      if (!isQuitAllowed()) stopChildProcessesBeforeExit(process.pid);
      if (process.env.APPIMAGE) stopZygotesBeforeExit(process.pid);
    });
  }
}

function start() {
  const userData = app.getPath("userData");
  const dataDir = path.join(userData, "server");
  const logFile = path.join(app.getPath("logs"), "server.log");
  const { version: aurralVersion, macSelfReplace } = readAppManifest();
  const currentVersion = aurralVersion ?? app.getVersion();
  const lastStartedVersion = readLastStartedVersion(userData);
  const settings = createDesktopSettings(
    userData,
    releaseChannel(aurralVersion ?? undefined) === "nightly" ? "nightly" : "stable",
  );
  let window: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let nowPlaying: NowPlaying = null;
  let nowPlayingAt = 0;
  let releaseTimer: NodeJS.Timeout | null = null;
  let closedToTray = false;
  let quitPhase: "running" | "stopping" | "allowed" = "running";
  let quitStartedAt = 0;
  let startupSucceeded = false;
  let recoveryContext: { reason: string; detail?: string } | null = null;
  const discord = new DiscordPresence({ clientId: DISCORD_APPLICATION_ID });
  const discordArtwork = new DiscordArtwork();
  let discordActivity: DiscordActivity | null = null;
  let discordTimer: NodeJS.Timeout | null = null;

  const refreshDiscord = () => {
    if (!settings.get().discordPresence) {
      discordActivity = null;
      return;
    }
    const track = nowPlaying;
    let cover: string | undefined;
    if (track) {
      if (isDiscordArtworkUrl(track.artwork)) {
        cover = track.artwork ?? undefined;
      } else {
        cover = discordArtwork.get(
          {
            title: track.title,
            artist: track.artist,
            ...(track.album && { album: track.album }),
          },
          () => refreshDiscord(),
        );
      }
    }
    discordActivity = buildDiscordActivity(track, cover, nowPlayingAt || Date.now());
    void discord.update(discordActivity);
  };

  const retryDiscord = () => {
    if (discordActivity) void discord.update(discordActivity);
  };

  const applyDiscordSettings = () => {
    if (discordTimer) clearInterval(discordTimer);
    discordTimer = null;
    if (!settings.get().discordPresence) {
      discordActivity = null;
      discord.disconnect();
      return;
    }
    refreshDiscord();
    discordTimer = setInterval(retryDiscord, 10_000);
    discordTimer.unref();
  };

  const syncMacWindowButtons = (target: BrowserWindow) => {
    if (!isMac || target.isDestroyed() || target.isFullScreen()) return;
    target.setWindowButtonPosition({
      x: 16,
      y: Math.round(
        (TITLE_BAR_HEIGHT * target.webContents.getZoomFactor()) / 2 - MAC_TRAFFIC_LIGHT_RADIUS,
      ),
    });
  };

  const emit = <K extends keyof DesktopEvents>(channel: K, payload: DesktopEvents[K]) =>
    window?.webContents.send(channel, payload);

  let sleepBlocker: number | null = null;
  const keepAwake = (on: boolean) => {
    if (on) {
      sleepBlocker ??= powerSaveBlocker.start("prevent-app-suspension");
    } else if (sleepBlocker !== null) {
      powerSaveBlocker.stop(sleepBlocker);
      sleepBlocker = null;
    }
  };

  const server = createLocalServer({
    layout: serverLayout(),
    dataDir,
    logFile,
    recoveryFile: path.join(userData, LOCAL_SERVER_RECOVERY_FILE),
    port: DESKTOP_SERVER_PORT,
    version: aurralVersion,
    // An AppImage mounts at a new path on every launch, so a cache would never hit.
    compileCache: process.env.APPIMAGE ? null : path.join(app.getPath("userData"), "Compile Cache"),
    onChange: (state) => {
      emit("server:changed", state);
      refreshTray();
    },
    onKeepAwake: keepAwake,
  });

  const signIn = createSignIn({
    hubOrigin: HUB_ORIGIN,
    openExternal: (url) => shell.openExternal(url),
    onReturn: () => showWindow(),
  });

  const cancelRelease = () => {
    if (releaseTimer) clearTimeout(releaseTimer);
    releaseTimer = null;
  };

  const scheduleRelease = () => {
    cancelRelease();
    const current = window;
    if (
      !current ||
      !closedToTray ||
      trayPlayer.active() ||
      current.webContents.isCurrentlyAudible()
    )
      return;
    releaseTimer = setTimeout(() => {
      if (!current.webContents.isCurrentlyAudible()) current.destroy();
    }, RELEASE_HIDDEN_AFTER_MS);
  };

  const trayPlayer = createTrayPlayer(() => showWindow(), scheduleRelease);

  const createWindow = (show: boolean) => {
    const bounds = settings.windowBounds();
    const created = new BrowserWindow({
      ...(bounds && onScreen(bounds) ? bounds : { width: 1280, height: 820 }),
      minWidth: 360,
      minHeight: 560,
      show: false,
      title: windowTitle(null),
      backgroundColor: "#000000",
      autoHideMenuBar: true,
      ...titleBar,
      icon: process.platform === "linux" ? assetPath("icon.png") : undefined,
      webPreferences: {
        preload: path.join(__dirname, "preload.cjs"),
        contextIsolation: true,
        sandbox: true,
        spellcheck: false,
      },
    });
    window = created;
    const { webContents } = created;
    created.on("page-title-updated", (event) => event.preventDefault());
    // Windows drops the taskbar buttons whenever the window is hidden.
    created.on("show", () => refreshThumbar());
    if (process.platform === "win32") created.hookWindowMessage(WM_SETTINGCHANGE, readTaskbarTheme);
    trayPlayer.attach(webContents, openExternal);
    webContents.on("will-navigate", (event, url) => {
      const recoveryAction = parseRecoveryAction(url);
      if (recoveryAction) {
        event.preventDefault();
        handleRecoveryAction(recoveryAction);
        return;
      }
      if (url.startsWith(APP_URL) || url.startsWith("data:text/html")) return;
      event.preventDefault();
      openExternal(url);
    });
    webContents.on("did-finish-load", () => {
      if (!startupSucceeded && webContents.getURL().startsWith(APP_URL)) {
        startupSucceeded = true;
        recoveryContext = null;
        recordSuccessfulStart(userData, currentVersion);
      }
    });
    webContents.on(
      "did-fail-load",
      (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
        if (!isMainFrame || errorCode === -3 || !validatedURL.startsWith(APP_URL)) return;
        enterRecovery("The Aurral interface failed to load.", `${errorDescription} (${errorCode})`);
      },
    );
    webContents.on("audio-state-changed", scheduleRelease);
    webContents.on("did-change-theme-color", (_event, color) => {
      if (!isMac && color) created.setTitleBarOverlay(titleBarOverlay(color));
    });
    webContents.on("context-menu", (_event, params) => {
      if (!params.isEditable && !params.selectionText.trim()) return;
      const items: MenuItemConstructorOptions[] = params.isEditable
        ? [
            { role: "cut", enabled: params.editFlags.canCut },
            { role: "copy", enabled: params.editFlags.canCopy },
            { role: "paste", enabled: params.editFlags.canPaste },
            { type: "separator" },
            { role: "selectAll", enabled: params.editFlags.canSelectAll },
          ]
        : [{ role: "copy", enabled: params.editFlags.canCopy }];
      Menu.buildFromTemplate(items).popup({ window: created });
    });

    let rendererCrashTimestamps: number[] = [];
    let reloadTimer: NodeJS.Timeout | null = null;
    webContents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit" || created.isDestroyed() || reloadTimer) return;
      const { delayMs, nextTimestamps } = nextRendererReloadDelay(
        rendererCrashTimestamps,
        Date.now(),
      );
      rendererCrashTimestamps = nextTimestamps;
      if (!startupSucceeded && nextTimestamps.length >= 3) {
        enterRecovery("Aurral crashed repeatedly while starting up.", details.reason);
        return;
      }
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        if (!created.isDestroyed()) created.reload();
      }, delayMs);
    });

    if (isMac) {
      webContents.on("did-finish-load", () => syncMacWindowButtons(created));
      webContents.on("zoom-changed", () => syncMacWindowButtons(created));
      created.on("leave-full-screen", () => syncMacWindowButtons(created));
      created.on("swipe", (_event, direction) => {
        const history = webContents.navigationHistory;
        if (direction === "left" && history.canGoBack()) history.goBack();
        else if (direction === "right" && history.canGoForward()) history.goForward();
      });
    }

    let revealed = false;
    const reveal = () => {
      if (revealed || !show || created.isDestroyed() || quitPhase !== "running") return;
      revealed = true;
      if (settings.windowMaximized()) created.maximize();
      created.show();
    };
    created.once("ready-to-show", reveal);
    if (isLinux) webContents.once("did-finish-load", reveal);

    const saveWindowState = () => {
      if (created.isDestroyed()) return;
      settings.update({
        windowBounds: created.getNormalBounds(),
        windowMaximized: created.isMaximized(),
      });
    };
    created.on("maximize", saveWindowState);
    created.on("unmaximize", saveWindowState);
    created.on("close", (event) => {
      saveWindowState();
      if (quitPhase !== "running") return;
      event.preventDefault();
      if (!settings.get().closeToTray) {
        // Electron can cancel a synchronous quit along with this close event.
        setImmediate(() => app.quit());
        return;
      }
      closedToTray = true;
      created.hide();
      if (isMac) app.dock?.hide();
      scheduleRelease();
    });
    created.on("closed", () => {
      cancelRelease();
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = null;
      if (window !== created) return;
      window = null;
      nowPlaying = null;
      nowPlayingAt = 0;
      refreshTray();
      refreshDiscord();
    });
    void created.loadURL(APP_URL);
    return created;
  };

  const showWindow = () => {
    if (quitPhase !== "running") return;
    trayPlayer.close();
    closedToTray = false;
    cancelRelease();
    if (isMac) void app.dock?.show();
    if (!window) {
      createWindow(true);
      return;
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };

  const sendMedia = (command: MediaCommand) => emit("media:command", command);

  const togglePlayer = () => {
    if (!tray || quitPhase !== "running") return;
    if (!window) closedToTray = true;
    const target = window ?? createWindow(false);
    trayPlayer.toggle(target.webContents, tray.getBounds());
    scheduleRelease();
  };

  const trayMenu = () => {
    const state = server.state().status;
    const serverRuns = state === "running" || state === "starting";
    const playback: MenuItemConstructorOptions[] = nowPlaying
      ? [
          { type: "separator" },
          { label: trayLabel(nowPlaying), enabled: false },
          { label: nowPlaying.playing ? "Pause" : "Play", click: () => sendMedia("toggle") },
          { label: "Next", click: () => sendMedia("next") },
          { label: "Previous", click: () => sendMedia("previous") },
        ]
      : [];
    return Menu.buildFromTemplate([
      { label: "Mini player", click: togglePlayer },
      { label: "Open Aurral", click: showWindow },
      ...playback,
      { type: "separator" },
      {
        label: serverRuns ? "Quit Aurral and stop the server" : "Quit Aurral",
        click: () => app.quit(),
      },
    ]);
  };

  const refreshTray = () => {
    if (!isMac) tray?.setContextMenu(trayMenu());
  };

  const refreshThumbar = () => updateThumbar(window, nowPlaying, assetPath, sendMedia);
  nativeTheme.on("updated", refreshThumbar);

  const createTray = () => {
    const icon = nativeImage.createFromPath(assetPath(isMac ? "trayTemplate.png" : "tray.png"));
    if (isMac) icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip("Aurral");
    tray.on("click", togglePlayer);
    if (isMac) tray.on("right-click", () => tray?.popUpContextMenu(trayMenu()));
    refreshTray();
  };

  const useMacSelfReplace = isMac && macSelfReplace;
  let notifyUpdateProgress = (_percent: number) => {};
  let notifyUpdateError = () => {};
  const updater = useMacSelfReplace
    ? createMacSelfReplaceUpdater({
        base: autoUpdater,
        appPath: resolveMacAppBundle(process.execPath),
        stagingRoot: path.join(userData, "pending-update"),
        onProgress: (percent) => notifyUpdateProgress(percent),
        onError: () => notifyUpdateError(),
        exitApp: () => app.quit(),
      })
    : autoUpdater;

  const renderRecovery = () => {
    if (!recoveryContext || quitPhase !== "running") return;
    const target = window && !window.isDestroyed() ? window : createWindow(true);
    const html = renderStartupRecoveryHtml({
      version: currentVersion,
      lastStartedVersion,
      reason: recoveryContext.reason,
      detail: recoveryContext.detail,
      update: updates.state(),
      hasLogFile: fs.existsSync(logFile),
    });
    void target.loadURL(startupRecoveryDataUrl(html));
    if (!target.isVisible()) target.show();
  };

  const enterRecovery = (reason: string, detail?: string) => {
    if (quitPhase !== "running") return;
    recoveryContext = { reason, detail };
    renderRecovery();
    if (updates.state().status === "idle") void updates.check();
  };

  const retryFromRecovery = () => {
    recoveryContext = null;
    if (settings.get().runServer && server.state().status === "failed") {
      server.start(settings.get().shareOnNetwork);
    }
    if (window && !window.isDestroyed()) void window.loadURL(APP_URL);
    else createWindow(true);
  };

  const updateFromRecovery = () => {
    const current = updates.state();
    if (current.status === "available") void updates.download(true);
    else if (current.status === "ready") void updates.install();
    else void updates.check();
  };

  const handleRecoveryAction = (action: NonNullable<ReturnType<typeof parseRecoveryAction>>) => {
    const actions: Record<typeof action, () => void> = {
      retry: retryFromRecovery,
      update: updateFromRecovery,
      releases: () => openExternal(desktopDownloadUrl(settings.get().updateChannel)),
      logs: () => shell.showItemInFolder(logFile),
      quit: () => app.quit(),
    };
    actions[action]();
  };

  const updates = createUpdates({
    updater,
    enabled: app.isPackaged && autoUpdater.isUpdaterActive(),
    channel: settings.get().updateChannel,
    onChange: (state) => {
      emit("update:changed", state);
      if (recoveryContext) renderRecovery();
    },
    beforeInstall: async () => {
      quitPhase = "stopping";
      quitStartedAt = Date.now();
      await server.stop();
      quitPhase = "allowed";
    },
    afterFailedInstall: () => {
      quitPhase = "running";
      if (settings.get().runServer) server.start(settings.get().shareOnNetwork);
    },
  });
  notifyUpdateProgress = updates.onProgress;
  notifyUpdateError = updates.onError;

  const startServer = () => {
    settings.update({ runServer: true });
    return server.start(settings.get().shareOnNetwork);
  };

  const stopServer = async () => {
    settings.update({ runServer: false });
    await server.stop();
  };

  const teardownServer = async (options?: unknown) => {
    const preservePaths =
      isRecord(options) && Array.isArray(options.preservePaths)
        ? options.preservePaths.filter((entry): entry is string => typeof entry === "string")
        : [];
    settings.update({ runServer: false });
    await server.stop();
    removeLocalServerData(userData, dataDir, preservePaths);
  };

  const updateSettings = (patch: unknown) => {
    if (!isRecord(patch)) return settings.get();
    const before = settings.get();
    const flag = (key: "shareOnNetwork" | "openAtLogin" | "discordPresence" | "closeToTray") =>
      typeof patch[key] === "boolean" ? patch[key] : before[key];
    const next = settings.update({
      shareOnNetwork: flag("shareOnNetwork"),
      openAtLogin: flag("openAtLogin"),
      discordPresence: flag("discordPresence"),
      closeToTray: flag("closeToTray"),
      updateChannel:
        patch.updateChannel === "stable" || patch.updateChannel === "nightly"
          ? patch.updateChannel
          : before.updateChannel,
    });
    if (next.openAtLogin !== before.openAtLogin) applyOpenAtLogin(next.openAtLogin);
    if (next.discordPresence !== before.discordPresence) applyDiscordSettings();
    if (next.updateChannel !== before.updateChannel) void updates.setChannel(next.updateChannel);
    if (next.shareOnNetwork !== before.shareOnNetwork && server.state().status !== "off") {
      void server.restart(next.shareOnNetwork);
    }
    return settings.get();
  };

  const chooseFolder = async () => {
    const options: OpenDialogOptions = { properties: ["openDirectory", "createDirectory"] };
    const result = await (window
      ? dialog.showOpenDialog(window, options)
      : dialog.showOpenDialog(options));
    return result.canceled ? null : (result.filePaths[0] ?? null);
  };

  type Handlers = {
    [K in keyof DesktopInvoke]: (
      ...args: unknown[]
    ) => ReturnType<DesktopInvoke[K]> | Promise<ReturnType<DesktopInvoke[K]>>;
  };

  const handlers: Handlers = {
    "file:download": (url) => {
      if (typeof url !== "string" || !["http:", "https:"].includes(new URL(url).protocol)) {
        throw new Error("Invalid download URL");
      }
      window?.webContents.downloadURL(url);
    },
    "app:info": () => ({
      version: aurralVersion ?? app.getVersion(),
      dataDir,
      libraryDir: path.join(app.getPath("home"), "Aurral"),
      update: updates.state(),
    }),
    "update:check": () => updates.check(),
    "update:download": (restart) => updates.download(restart === true),
    "update:install": () => updates.install(),
    "server:state": () => server.state(),
    "server:start": () => startServer(),
    "server:stop": () => stopServer(),
    "server:teardown": (options) => teardownServer(options),
    "server:reveal": (target) => {
      if (target === "log") shell.showItemInFolder(logFile);
      else void shell.openPath(dataDir);
    },
    "server:probe": (address, timeoutMs) =>
      typeof address === "string"
        ? probe(address, typeof timeoutMs === "number" ? timeoutMs : undefined)
        : null,
    "server:request": (request) => requestLocalServer(request),
    "settings:get": () => settings.get(),
    "settings:update": (patch) => updateSettings(patch),
    "signIn:begin": (callbackPath) =>
      signIn.begin(
        typeof callbackPath === "string" && isSignInCallbackPath(callbackPath)
          ? callbackPath
          : "/connect/callback",
      ),
    "signIn:finish": (url) =>
      typeof url === "string" ? signIn.finish(url) : { error: "invalid_request" },
    "signIn:cancel": () => signIn.cancel(),
    "folder:choose": () => chooseFolder(),
  };

  const fromApp = (event: IpcMainEvent | IpcMainInvokeEvent) =>
    event.sender === window?.webContents && event.senderFrame?.url.startsWith(APP_URL) === true;

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      if (!fromApp(event)) throw new Error(`Blocked ${channel}`);
      return handler(...args);
    });
  }

  ipcMain.on("tray:ready", (event, value: unknown) => {
    if (fromApp(event)) trayPlayer.ready(event.sender, value === true);
  });
  ipcMain.on("tray:resize", (event, height: unknown) => {
    if (fromApp(event) && typeof height === "number") trayPlayer.resize(height);
  });
  ipcMain.on("tray:showApp", (event) => {
    if (fromApp(event)) showWindow();
  });
  ipcMain.on("tray:quit", (event) => {
    if (fromApp(event) && trayPlayer.active()) app.quit();
  });

  ipcMain.on("nowPlaying:set", (event, value: unknown) => {
    if (!fromApp(event)) return;
    const previous = nowPlaying;
    const next = parseNowPlaying(value);
    nowPlaying = next;
    nowPlayingAt = next ? Date.now() : 0;
    if (!sameNowPlaying(previous, next)) {
      refreshTray();
      window?.setTitle(windowTitle(next));
      refreshThumbar();
    }
    refreshDiscord();
  });

  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: DEEZER_DOMAINS.map((domain) => `*://*.${domain}/*`) },
    ({ url, requestHeaders }, callback) =>
      callback({ requestHeaders: headersForHost(new URL(url).hostname, requestHeaders) }),
  );

  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(ALLOWED_PERMISSIONS.has(permission)),
  );
  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin, details) => {
    if (ALLOWED_PERMISSIONS.has(permission)) return true;
    // Allow main-frame audio device enumeration without granting microphone capture.
    return (
      permission === "media" &&
      details.mediaType === "audio" &&
      details.isMainFrame &&
      (details.requestingUrl?.startsWith(APP_URL) === true || origin === APP_ORIGIN)
    );
  });

  handleAppProtocol({ webRoot: webRoot() });

  const adjustZoom = (delta: number | null) => {
    if (!window || window.isDestroyed()) return;
    const next =
      delta === null ? 0 : Math.max(-5, Math.min(5, window.webContents.getZoomLevel() + delta));
    window.webContents.setZoomLevel(next);
    syncMacWindowButtons(window);
  };

  const checkForUpdatesFromMenu = async () => {
    const showBox = (options: Electron.MessageBoxOptions) =>
      window && !window.isDestroyed()
        ? dialog.showMessageBox(window, options)
        : dialog.showMessageBox(options);
    const current = updates.state();
    if (current.status === "off") {
      await showBox({
        type: "info",
        title: "Updates",
        message: "Updates aren't available in this build.",
        buttons: ["OK"],
      });
      return;
    }
    if (current.status === "downloading") {
      await showBox({
        type: "info",
        title: "Updates",
        message: `Downloading Aurral ${versionLabel(current.version)} (${current.percent}%)…`,
        buttons: ["OK"],
      });
      return;
    }
    if (current.status !== "ready") await updates.check();
    const after = updates.state();
    if (after.status === "current") {
      await showBox({
        type: "info",
        title: "You're up to date",
        message: `Aurral ${aurralVersion ?? app.getVersion()} is the latest version.`,
        buttons: ["OK"],
      });
    } else if (after.status === "available") {
      const { response } = await showBox({
        type: "info",
        title: "Update available",
        message: `Aurral ${versionLabel(after.version)} is available.`,
        buttons: ["Update and restart", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) void updates.download(true);
    } else if (after.status === "ready") {
      const { response } = await showBox({
        type: "info",
        title: "Update ready",
        message: `Aurral ${versionLabel(after.version)} is ready to install.`,
        buttons: ["Restart to update", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) void updates.install();
    } else if (after.status === "failed") {
      const { response } = await showBox({
        type: "warning",
        title: "Update check failed",
        message: "Couldn't check for updates right now.",
        buttons: ["Open Releases", "OK"],
        defaultId: 1,
        cancelId: 1,
      });
      if (response === 0) openExternal(desktopDownloadUrl(settings.get().updateChannel));
    }
  };

  Menu.setApplicationMenu(
    Menu.buildFromTemplate(buildApplicationMenu(checkForUpdatesFromMenu, adjustZoom)),
  );

  app.on("second-instance", showWindow);
  app.on("activate", () => {
    if (!trayPlayer.active()) showWindow();
  });
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
    if (discordTimer) {
      clearInterval(discordTimer);
      discordTimer = null;
    }
    discord.disconnect();
    if (quitPhase === "allowed") return;
    if (server.state().status === "off") {
      quitPhase = "allowed";
      return;
    }
    event.preventDefault();
    if (quitPhase === "stopping") {
      if (Date.now() - quitStartedAt >= SHUTDOWN_STALL_MS) app.exit(0);
      return;
    }
    quitPhase = "stopping";
    quitStartedAt = Date.now();
    window?.hide();
    void server.stop().finally(() => {
      quitPhase = "allowed";
      app.quit();
    });
  });

  registerProcessShutdownHooks(() => quitPhase === "allowed");

  const bootDesktopServices = () => {
    const currentSettings = settings.get();
    if (currentSettings.runServer) server.start(currentSettings.shareOnNetwork);
    if (currentSettings.openAtLogin && isLinux) applyOpenAtLogin(true);
    if (process.platform === "win32") readTaskbarTheme();
    createTray();
    applyDiscordSettings();
    if (!startedHidden()) createWindow(true);
    else if (isMac) app.dock?.hide();
    if (!useMacSelfReplace) {
      autoUpdater.on("download-progress", ({ percent }) => updates.onProgress(percent));
      autoUpdater.on("error", () => updates.onError());
    }
    powerMonitor.on("resume", () => void updates.checkQuiet());
    void updates.start();
  };

  bootDesktopServices();
}

registerAppScheme();
if (!app.isPackaged) app.setPath("userData", path.join(app.getAppPath(), ".data"));
clearStaleGpuCaches(app.getPath("userData"), process.versions.electron);
if (isLinux) {
  applyLinuxEarlyStartup({ stateDir: app.getPath("userData"), commandLine: app.commandLine });
}
if (process.platform === "win32") app.setAppUserModelId("org.aurral.desktop");
if (isLinux) app.setDesktopName("aurral.desktop");

if (app.requestSingleInstanceLock()) void app.whenReady().then(start);
else app.quit();
