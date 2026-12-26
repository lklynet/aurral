import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { createServer } from "vite";
import { local } from "../services/service.ts";
import { LOGIN, REPO_ROOT, runId } from "../state.ts";
import { api, aurralRows, ports, until } from "./eden.ts";

const openPage = async (browser: Browser) => {
  const page = await browser.newPage({ serviceWorkers: "block", reducedMotion: "reduce" });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).hostname === "127.0.0.1" ? route.continue() : route.abort(),
  );
  page.on("pageerror", (error) => console.error(error.message));
  page.on("response", (response) => {
    if (response.status() >= 400 && response.request().resourceType() === "script")
      console.error(response.url(), response.status(), response.statusText());
  });
  await page.goto(local(ports.aurralWeb));
  const username = page.getByRole("textbox", { name: "Username" });
  const localLogin = page.getByRole("button", { name: "Log in with a local account" });
  await username.or(localLogin).waitFor();
  if (await localLogin.isVisible()) await localLogin.click();
  await username.fill(LOGIN.username);
  await page.getByPlaceholder("Password").fill(LOGIN.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByRole("textbox", { name: /Search music/ }).waitFor();
  return page;
};

// Opens the web app signed in as the admin.
export async function withPage(use: (page: Page) => Promise<void>) {
  const cacheDir = path.join(REPO_ROOT, "frontend/node_modules", `.vite-eden-${runId}`);
  const server = runId
    ? await createServer({
        root: path.join(REPO_ROOT, "frontend"),
        cacheDir,
        mode: "development",
        server: {
          host: "127.0.0.1",
          port: ports.aurralWeb,
          strictPort: true,
          proxy: {
            "/api": { target: api.base },
            "/ws": { target: api.base.replace(/^http/, "ws"), ws: true },
          },
        },
      })
    : null;
  try {
    await server?.listen();
    const browser = await chromium.launch();
    try {
      await use(await openPage(browser));
    } finally {
      await browser.close();
    }
  } finally {
    await server?.close();
    if (server) rmSync(cacheDir, { recursive: true, force: true });
  }
}

export async function playFromSearch() {
  const title = "Beware the Friendly Stranger";
  const recording = "c2e874ec-0376-4afc-8f77-4c6596c5283f";
  const jobs = () =>
    aurralRows("SELECT status, download_source FROM download_jobs WHERE track_mbid = ?", recording);
  assert.deepEqual(jobs(), []);
  await withPage(async (page) => {
    const search = page.getByRole("textbox", { name: /Search music/ });
    await search.fill(title);
    await search.press("Enter");
    await page.getByRole("button", { name: "Songs", exact: true }).click();
    await page.getByRole("button", { name: `${title} options` }).click();
    await page.getByRole("menuitem", { name: "Add to Library" }).click();
    const play = page.getByRole("button", { name: `Play ${title}`, exact: true }).first();
    await play.click({ timeout: 60_000 });
    assert.deepEqual(jobs(), [{ status: "done", download_source: "ytdlp" }]);
    await page
      .getByRole("region", { name: "Global audio player" })
      .getByRole("button", { name: "Pause", exact: true })
      .waitFor();
    const position = page.getByRole("slider", { name: "Playback position" });
    await until("playback to advance", async () => Number(await position.inputValue()) > 1, 30_000);
    await until(
      "the browser play to appear in history",
      async () =>
        aurralRows(
          "SELECT id FROM play_events WHERE track_mbid = ? AND source = 'native-player'",
          recording,
        )[0],
      55_000,
    );
  });
}
