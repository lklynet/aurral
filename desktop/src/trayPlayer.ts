import { screen, type BrowserWindow, type Rectangle, type WebContents } from "electron";
import { APP_URL } from "./appProtocol.ts";
import { trayBounds } from "./trayBounds.ts";

export function createTrayPlayer(showApp: () => void, scheduleRelease: () => void) {
  let panel: BrowserWindow | null = null;
  let pending: NodeJS.Timeout | null = null;
  let anchor: Rectangle;
  let ready = false;
  let frame = "";

  const cancel = () => {
    if (pending) clearTimeout(pending);
    pending = null;
  };
  const close = () => {
    cancel();
    panel?.close();
  };
  const reset = () => {
    ready = false;
    close();
  };

  const attach = (contents: WebContents, openExternal: (url: string) => void) => {
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument && ready) reset();
    });
    contents.on("render-process-gone", reset);
    contents.on("destroyed", reset);
    contents.setWindowOpenHandler(({ url, frameName }) => {
      // Only the app may create the same-origin portal, in response to a tray click.
      if (
        !pending ||
        panel ||
        frameName !== frame ||
        url !== "about:blank" ||
        !contents.getURL().startsWith(APP_URL)
      ) {
        openExternal(url);
        return { action: "deny" };
      }
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 360,
          height: 300,
          show: false,
          frame: false,
          resizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          alwaysOnTop: true,
          autoHideMenuBar: true,
          backgroundColor: "#0e0e0e",
          ...(process.platform === "darwin" && { type: "panel" }),
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: false,
          },
        },
      };
    });
    contents.on("did-create-window", (child) => {
      panel = child;
      if (process.platform !== "darwin") child.setMenu(null);
      child.webContents.on("will-navigate", (event) => event.preventDefault());
      child.webContents.setWindowOpenHandler(({ url }) => {
        openExternal(url);
        return { action: "deny" };
      });
      if (process.platform === "darwin") {
        child.setVisibleOnAllWorkspaces(true, {
          visibleOnFullScreen: true,
          skipTransformProcessType: true,
        });
      }
      // The opener still runs the player's React tree while the main window is hidden.
      contents.setBackgroundThrottling(false);
      child.on("blur", () => child.close());
      child.once("closed", () => {
        panel = null;
        cancel();
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(true);
        scheduleRelease();
      });
    });
  };

  return {
    attach,
    close,
    active: () => Boolean(panel || pending),
    ready(contents: WebContents, value: boolean) {
      ready = value;
      if (!ready) close();
      else if (pending) contents.send("tray:open", frame);
    },
    toggle(contents: WebContents, bounds: Rectangle) {
      if (panel || pending) return close();
      const point = screen.getCursorScreenPoint();
      anchor = bounds.width ? bounds : { ...point, width: 0, height: 0 };
      // Chromium can still resolve the previous named window just after Electron closes it.
      frame = `aurral-mini-player-${crypto.randomUUID()}`;
      // Login, setup and recovery don't mount the player.
      pending = setTimeout(showApp, 3000);
      if (ready) contents.send("tray:open", frame);
    },
    resize(height: number) {
      if (!panel || !Number.isFinite(height) || height <= 0) return;
      cancel();
      const { workArea } = screen.getDisplayMatching(anchor);
      panel.setBounds(trayBounds(anchor, workArea, height));
      if (!panel.isVisible()) {
        panel.show();
        panel.focus();
      }
    },
  };
}
