const { app, BrowserWindow, nativeTheme, ipcMain } = require("electron");
const { writeFileSync, mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const profile = mkdtempSync(join(tmpdir(), "eden-electron-"));
app.setPath("userData", profile);
app.on("quit", () => rmSync(profile, { recursive: true, force: true }));
app.commandLine.appendSwitch("mute-audio");
const origin = "http://127.0.0.1:" + Number(process.env.EDEN_PORT);
ipcMain.on("session", (e) => {
  e.returnValue = e.senderFrame.url.startsWith(origin + "/") ? process.env.EDEN_TOKEN : null;
});
void app.whenReady().then(async () => {
  nativeTheme.themeSource = "dark";
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    useContentSize: true,
    webPreferences: {
      partition: "eden",
      preload: join(__dirname, "preload.cjs"),
    },
  });
  ipcMain.on("mark", (_, event, value) => console.log(event, value));
  ipcMain.handle("capture", async (_, playing) => {
    const image = await win.webContents.capturePage();
    writeFileSync(playing ? "electron-playing.png" : "electron-library.png", image.toPNG());
  });
  ipcMain.on("done", () => app.quit());
  await win.loadURL(origin + "/library/tracks");
});
