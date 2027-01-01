import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { isRecord } from "../../lib/isRecord.ts";
import * as v from "valibot";
import { guestCollection } from "../../lib/guestCollection.ts";
import { guestKey } from "../../frontend/src/hosted/guest/storage.ts";
import { chromium, type Page } from "playwright";
import { createServer } from "vite";
import { test } from "vite-plus/test";
import { local } from "../services/service.ts";
import { LOGIN, REPO_ROOT, runId } from "../state.ts";
import { music } from "../catalogue/fixtures.ts";
import { generatedCover } from "../library/cover.ts";
import { HOME } from "../outside/local.ts";
import { api, ports } from "./eden.ts";

async function guestDiscovery(page: Page) {
  const link = (name: string) => page.getByRole("link", { name, exact: true }).first();
  await link("Shows").click();
  await page.getByRole("button", { name: "Choose location" }).click();
  await page.getByRole("menuitemradio", { name: "Your location" }).click();
  await page.getByRole("button", { name: "Location: " + HOME.city }).waitFor();
  await link("Saved").click();
  await page.locator(".feed-lead").getByText("Radiohead Live").waitFor();
  await link("Discover").click();
  await link("Trending").click();
  const [lead] = music.hits;
  assert.ok(lead);
  await page.getByRole("region", { name: "No. 1 song" }).getByText(lead.title).waitFor();
  const country = page.getByRole("combobox", { name: "Chart country", disabled: false });
  await country.click();
  await page.getByRole("option", { name: "United Kingdom" }).click();
  await country.filter({ hasText: "United Kingdom" }).waitFor();
  await page.reload();
  await country.filter({ hasText: "United Kingdom" }).waitFor();
}

async function guestPlaylistArtwork(page: Page, url: string) {
  await page.goto(url + "search?q=Karma%20Police");
  await page.getByRole("button", { name: "Karma Police options", exact: true }).first().click();
  await page.getByText("Add to playlist", { exact: true }).last().click();
  await page.getByText("New playlist", { exact: true }).last().click();
  await page.getByText("Added Karma Police to Radiohead Picks").first().waitFor();
  const saved = await page.evaluate((key) => localStorage.getItem(key), guestKey);
  assert.ok(saved);
  const state = v.parse(v.looseObject(guestCollection.entries), JSON.parse(saved));
  const playlist = state.playlists[0];
  const track = playlist?.tracks[0];
  assert.ok(playlist && track);
  assert.ok(track.artworkUrl?.startsWith("https://"));

  // Playlists saved by older guests only have catalog IDs.
  track.artworkUrl = null;
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    guestKey,
    JSON.stringify(state),
  ] as const);
  await page.goto(url + "library/playlists/" + playlist.id);
  const header = page.locator('.playlist-detail__cover img[src^="data:image/"]');
  await header.waitFor();
  await page.locator('.native-library-track__cover img[src^="https://"]').first().waitFor();
  await page.getByRole("button", { name: "Edit Radiohead Picks details" }).click();
  const dialog = page.getByRole("dialog");
  const preview = dialog.locator('.playlist-edit__cover img[src^="data:image/"]');
  assert.equal(await preview.getAttribute("src"), await header.getAttribute("src"));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page
    .getByRole("main")
    .getByRole("button", { name: "Preview Radiohead Picks", exact: true })
    .click();
  await page.waitForFunction(() =>
    navigator.mediaSession.metadata?.artwork[0]?.src.startsWith("https://"),
  );
}

async function tryGuest(page: Page, url: string) {
  const requests: string[] = [];
  const clips: string[] = [];
  const audio = local(ports.outside) + "/deezer/preview/1.mp3";
  const image = generatedCover("Radiohead");
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname.startsWith("/ws")) requests.push(socket.url());
  });
  await page.route("**/*", (route) => {
    const request = route.request();
    const { hostname, pathname } = new URL(request.url());
    if (hostname !== "127.0.0.1" && request.resourceType() === "image")
      return route.fulfill({
        contentType: image.mimeType,
        body: image.data,
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    if (hostname === "itunes.apple.com") {
      return route.fulfill({
        headers: { "Access-Control-Allow-Origin": "*" },
        json: {
          results: [
            {
              artistName: "Radiohead",
              trackName: "Airbag",
              trackTimeMillis: 284000,
              previewUrl: "https://audio-ssl.itunes.apple.com/airbag.m4a",
            },
          ],
        },
      });
    }
    if (hostname === "audio-ssl.itunes.apple.com") {
      clips.push("itunes");
      return route.fulfill({ status: 302, headers: { Location: audio } });
    }
    if (hostname !== "127.0.0.1") return route.abort();
    if (pathname.startsWith("/api/")) requests.push(pathname);
    if (pathname === "/catalog/community") return route.fulfill({ json: { playlists: [] } });
    if (pathname === "/catalog/location") {
      return route.fulfill({
        json: {
          ...HOME,
          source: "ip",
          resolved: true,
          postalCode: null,
          region: HOME.state,
          regionCode: HOME.stateCode,
        },
      });
    }
    if (pathname === "/catalog/preview") {
      clips.push("deezer");
      return route.fulfill({ status: 302, headers: { Location: audio } });
    }
    return route.continue();
  });
  const button = (name: string) => page.getByRole("button", { name, exact: true }).last();
  const blockedStorage = await page.addInitScript(() => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new DOMException("Site data is blocked", "SecurityError");
      },
    });
  });
  await page.goto(url);
  await page.getByRole("heading", { name: "Artists we think you’ll love", exact: true }).waitFor();
  await blockedStorage.dispose();
  await page.goto(url + "album/b1392450-e666-3926-a536-22c65f834433");
  await button("Preview OK Computer").click();
  const player = page.getByRole("region", { name: "Global audio player" });
  await player.getByRole("button", { name: "Pause", exact: true }).waitFor();
  const position = player.getByRole("slider", { name: "Playback position", disabled: false });
  const duration = Number(await position.getAttribute("max"));
  assert.ok(duration > 29 && duration < 31);
  assert.deepEqual([...new Set(clips)], ["itunes"]);
  await button("Karma Police options").click();
  await page.getByText("Play next", { exact: true }).click();
  await button("Next track").click();
  await player.getByText("Karma Police", { exact: true }).waitFor();
  await player.getByRole("button", { name: "Pause", exact: true }).waitFor();
  assert.deepEqual([...new Set(clips)], ["itunes", "deezer"]);
  await page.goto(url + "artist/a74b1b7f-71a5-4011-9441-d0b5e4122711");
  await button("Add Radiohead to favorites").click();
  await button("Remove Radiohead from favorites").waitFor();
  await guestDiscovery(page);
  await guestPlaylistArtwork(page, url);
  await page.goto(url + "favorites");
  await page.locator(".app-main").getByText("Radiohead", { exact: true }).first().waitFor();
  assert.equal(requests.length, 0, requests.join(", "));
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await page.getByPlaceholder(/tailnet/).fill(url);
  await button("Connect").click();
  const username = page.getByRole("textbox", { name: "Username" });
  const localLogin = button("Log in with a local account");
  await username.or(localLogin).waitFor();
  if (await localLogin.isVisible()) await localLogin.click();
  await username.fill(LOGIN.username);
  await page.getByPlaceholder("Password").fill(LOGIN.password);
  await button("Log in").click();
  const dialog = page.getByRole("alertdialog").filter({ hasText: "Keep your guest saves?" });
  await dialog.waitFor();
  const endpoint = "/api/discover/guest-collection";
  assert.ok(!requests.includes(endpoint));
  const completed = page.waitForResponse((r) => new URL(r.url()).pathname === endpoint);
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  const result = await completed;
  assert.equal(result.status(), 200);
  const payload: unknown = result.request().postDataJSON();
  assert.ok(isRecord(payload));
  assert.deepEqual(Object.keys(payload).sort(), ["favorites", "playlists"]);
  assert.ok(!JSON.stringify(payload.playlists).includes("artworkUrl"));
  await dialog.waitFor({ state: "hidden" });
  assert.equal(requests.filter((p) => p === endpoint).length, 1);
}

test("hosted guests can preview music and choose whether to copy favorites at sign-in", async () => {
  const cacheDir = path.join(REPO_ROOT, "frontend/node_modules", `.vite-eden-guest-${runId}`);
  const server = await createServer({
    root: path.join(REPO_ROOT, "frontend"),
    cacheDir,
    mode: "hosted",
    server: {
      host: "127.0.0.1",
      port: 0,
      hmr: false,
      proxy: {
        "/catalog": {
          target: local(ports.metadata),
          rewrite: (path) =>
            path.replace(/^\/catalog\/chart-ids/, "/v1/ids").replace(/^\/catalog\//, "/v1/"),
        },
        "/api": { target: api.base },
        "/ws": { target: api.base.replace(/^http/, "ws"), ws: true },
      },
    },
  });
  try {
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    assert.ok(url);
    const browser = await chromium.launch();
    try {
      await tryGuest(await browser.newPage({ serviceWorkers: "block" }), url);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}, 90000);
