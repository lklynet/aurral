import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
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
  type DesktopEvents,
  type DesktopInvoke,
  type LocalResponse,
  type MediaCommand,
  parseServerProbe,
  type NowPlaying,
  type ServerProbe,
} from "../../lib/desktop.ts";
import { isRecord } from "../../lib/isRecord.ts";
import { releaseChannel } from "../../lib/release-version.ts";
import { APP_URL, handleAppProtocol, registerAppScheme } from "./appProtocol.ts";
import { createDesktopSettings, type WindowBounds } from "./desktopSettings.ts";
import { createLocalServer, type ServerLayout } from "./localServer.ts";
import { createMacSelfReplaceUpdater, resolveMacAppBundle } from "./macUpdater.ts";
import { createSignIn } from "./signIn.ts";
import { createUpdates } from "./updates.ts";

const HUB_ORIGIN = process.env.AURRAL_HUB_ORIGIN ?? "https://aurral.org";
const RELEASE_HIDDEN_AFTER_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 10_000;
const LOCAL_REQUEST_PATHS = new Set(["/api/onboarding/complete"]);
const ALLOWED_PERMISSIONS = new Set([
  "clipboard-sanitized-write",
  "fullscreen",
  "local-network",
  "local-network-access",
  "loopback-network",
]);
const isMac = process.platform === "darwin";
const TITLE_BAR_HEIGHT = 64;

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

const probe = async (address: string): Promise<ServerProbe | null> => {
  if (!URL.canParse(address)) return null;
  const url = new URL("/api/health/bootstrap", address);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }).catch(
    () => null,
  );
  if (!response?.ok) return null;
  return parseServerProbe(await response.json().catch(() => null));
};

const requestLocalServer = async (request: unknown): Promise<LocalResponse | null> => {
  if (!isRecord(request) || typeof request.url !== "string" || !URL.canParse(request.url)) {
    return null;
  }
  const url = new URL(request.url);
  const method = request.method === "POST" ? "POST" : "GET";
  if (url.origin !== DESKTOP_SERVER_ADDRESS || !LOCAL_REQUEST_PATHS.has(url.pathname)) return null;
  const headers = new Headers();
  const given = isRecord(request.headers) ? request.headers : {};
  for (const name of ["authorization", "content-type"]) {
    const value = given[name];
    if (typeof value === "string") headers.set(name, value);
  }
  const body = method === "POST" && typeof request.body === "string" ? request.body : undefined;
  const response = await fetch(url, { method, headers, body }).catch(() => null);
  if (!response) return null;
  return {
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body: await response.text(),
  };
};

const parseNowPlaying = (value: unknown): NowPlaying =>
  isRecord(value) &&
  typeof value.title === "string" &&
  typeof value.artist === "string" &&
  typeof value.playing === "boolean"
    ? { title: value.title, artist: value.artist, playing: value.playing }
    : null;

const trayLabel = ({ title, artist }: { title: string; artist: string }) => {
  const label = artist ? `${title} · ${artist}` : title;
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

function start() {
  const userData = app.getPath("userData");
  const dataDir = path.join(userData, "server");
  const logFile = path.join(app.getPath("logs"), "server.log");
  const { version: aurralVersion, macSelfReplace } = readAppManifest();
  const settings = createDesktopSettings(
    userData,
    releaseChannel(aurralVersion ?? undefined) === "nightly" ? "nightly" : "stable",
  );
  let window: BrowserWindow | null = null;
  let tray: Tray | null = null;
  let nowPlaying: NowPlaying = null;
  let releaseTimer: NodeJS.Timeout | null = null;
  let closedToTray = false;
  let readyToQuit = false;

  const emit = <K extends keyof DesktopEvents>(channel: K, payload: DesktopEvents[K]) =>
    window?.webContents.send(channel, payload);

  const server = createLocalServer({
    layout: serverLayout(),
    dataDir,
    logFile,
    port: DESKTOP_SERVER_PORT,
    version: aurralVersion,
    // An AppImage mounts at a new path on every launch, so a cache would never hit.
    compileCache: process.env.APPIMAGE ? null : path.join(app.getPath("userData"), "Compile Cache"),
    onChange: (state) => {
      emit("server:changed", state);
      refreshTray();
    },
  });

  const signIn = createSignIn({ hubOrigin: HUB_ORIGIN, onReturn: () => showWindow() });

  const cancelRelease = () => {
    if (releaseTimer) clearTimeout(releaseTimer);
    releaseTimer = null;
  };

  const scheduleRelease = () => {
    cancelRelease();
    const current = window;
    if (!current || !closedToTray || current.webContents.isCurrentlyAudible()) return;
    releaseTimer = setTimeout(() => {
      if (!current.webContents.isCurrentlyAudible()) current.destroy();
    }, RELEASE_HIDDEN_AFTER_MS);
  };

  const createWindow = (show: boolean) => {
    const bounds = settings.windowBounds();
    const created = new BrowserWindow({
      ...(bounds && onScreen(bounds) ? bounds : { width: 1280, height: 820 }),
      minWidth: 360,
      minHeight: 560,
      show: false,
      title: "Aurral",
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
    webContents.setWindowOpenHandler(({ url }) => {
      openExternal(url);
      return { action: "deny" };
    });
    webContents.on("will-navigate", (event, url) => {
      if (url.startsWith(APP_URL)) return;
      event.preventDefault();
      openExternal(url);
    });
    webContents.on("audio-state-changed", scheduleRelease);
    webContents.on("did-change-theme-color", (_event, color) => {
      if (!isMac && color) created.setTitleBarOverlay(titleBarOverlay(color));
    });
    webContents.on("render-process-gone", (_event, details) => {
      if (details.reason !== "clean-exit") created.reload();
    });
    created.once("ready-to-show", () => {
      if (show) created.show();
    });
    created.on("close", (event) => {
      settings.update({ windowBounds: created.getNormalBounds() });
      if (readyToQuit) return;
      event.preventDefault();
      closedToTray = true;
      created.hide();
      if (isMac) app.dock?.hide();
      scheduleRelease();
    });
    created.on("closed", () => {
      cancelRelease();
      if (window !== created) return;
      window = null;
      nowPlaying = null;
      refreshTray();
    });
    void created.loadURL(APP_URL);
    return created;
  };

  const showWindow = () => {
    const current = window ?? createWindow(true);
    closedToTray = false;
    cancelRelease();
    if (isMac) void app.dock?.show();
    if (current.isMinimized()) current.restore();
    current.show();
    current.focus();
  };

  const sendMedia = (command: MediaCommand) => emit("media:command", command);

  const refreshTray = () => {
    if (!tray) return;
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
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open Aurral", click: showWindow },
        ...playback,
        { type: "separator" },
        {
          label: serverRuns ? "Quit Aurral and stop the server" : "Quit Aurral",
          click: () => app.quit(),
        },
      ]),
    );
  };

  const createTray = () => {
    const icon = nativeImage.createFromPath(assetPath(isMac ? "trayTemplate.png" : "tray.png"));
    if (isMac) icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip("Aurral");
    if (!isMac) tray.on("click", showWindow);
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

  const updates = createUpdates({
    updater,
    enabled: app.isPackaged && autoUpdater.isUpdaterActive(),
    channel: settings.get().updateChannel,
    onChange: (state) => emit("update:changed", state),
    beforeInstall: async () => {
      readyToQuit = true;
      await server.stop();
    },
    afterFailedInstall: () => {
      readyToQuit = false;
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

  const updateSettings = (patch: unknown) => {
    if (!isRecord(patch)) return settings.get();
    const before = settings.get();
    const flag = (key: "shareOnNetwork" | "openAtLogin") =>
      typeof patch[key] === "boolean" ? patch[key] : before[key];
    const next = settings.update({
      shareOnNetwork: flag("shareOnNetwork"),
      openAtLogin: flag("openAtLogin"),
      updateChannel:
        patch.updateChannel === "stable" || patch.updateChannel === "nightly"
          ? patch.updateChannel
          : before.updateChannel,
    });
    if (next.openAtLogin !== before.openAtLogin) applyOpenAtLogin(next.openAtLogin);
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
    "server:reveal": (target) => {
      if (target === "log") shell.showItemInFolder(logFile);
      else void shell.openPath(dataDir);
    },
    "server:probe": (address) => (typeof address === "string" ? probe(address) : null),
    "server:request": (request) => requestLocalServer(request),
    "settings:get": () => settings.get(),
    "settings:update": (patch) => updateSettings(patch),
    "signIn:begin": () => signIn.begin(),
    "signIn:finish": (url) =>
      typeof url === "string" && URL.canParse(url)
        ? signIn.finish(url)
        : { error: "invalid_request" },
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

  ipcMain.on("nowPlaying:set", (event, value: unknown) => {
    if (!fromApp(event)) return;
    nowPlaying = parseNowPlaying(value);
    refreshTray();
  });

  session.defaultSession.setPermissionRequestHandler((_contents, permission, callback) =>
    callback(ALLOWED_PERMISSIONS.has(permission)),
  );
  session.defaultSession.setPermissionCheckHandler((_contents, permission) =>
    ALLOWED_PERMISSIONS.has(permission),
  );

  handleAppProtocol({ webRoot: webRoot(), cacheRoot: path.join(userData, "web-cache") });

  const menu: MenuItemConstructorOptions[] = [
    isMac ? { role: "appMenu" } : { label: "File", submenu: [{ role: "quit" }] },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));

  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
    readyToQuit = true;
    if (server.state().status === "off") return;
    event.preventDefault();
    window?.hide();
    void server.stop().finally(() => app.quit());
  });

  if (settings.get().runServer) server.start(settings.get().shareOnNetwork);
  if (settings.get().openAtLogin && process.platform === "linux") applyOpenAtLogin(true);
  nativeTheme.themeSource = "dark";
  createTray();
  if (!startedHidden()) createWindow(true);
  else if (isMac) app.dock?.hide();
  if (!useMacSelfReplace) {
    autoUpdater.on("download-progress", ({ percent }) => updates.onProgress(percent));
    autoUpdater.on("error", () => updates.onError());
  }
  void updates.start();
}

registerAppScheme();
if (!app.isPackaged) app.setPath("userData", path.join(app.getAppPath(), ".data"));
if (process.platform === "win32") app.setAppUserModelId("org.aurral.desktop");

if (app.requestSingleInstanceLock()) void app.whenReady().then(start);
else app.quit();
