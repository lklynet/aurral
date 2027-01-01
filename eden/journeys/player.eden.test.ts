import assert from "node:assert/strict";
import type { Locator, Page } from "playwright";
import * as v from "valibot";
import { test } from "vite-plus/test";
import { subsonic } from "../seed.ts";
import { local } from "../services/service.ts";
import { LOGIN } from "../state.ts";
import { withPage } from "./browser.ts";
import { api, aurralRows, ports, until } from "./eden.ts";

const web = local(ports.aurralWeb);
const PLAYLIST = "Player journey";
const BDAY = "9fdbccb2-9b51-36b7-b643-c7ae586b797d";

const playlistTracks = v.object({
  staticPlaylists: v.array(v.object({ id: v.string(), trackCount: v.number() })),
});

async function createPlaylist() {
  const tracks = aurralRows(
    `SELECT t.id AS libraryTrackId, t.artist_name AS artistName, t.title AS trackName,
            t.mbid AS trackMbid
     FROM library_tracks t JOIN library_media_files f ON f.track_id = t.id
     GROUP BY t.title ORDER BY t.id LIMIT 40`,
  );
  const { playlistId } = v.parse(
    v.object({ playlistId: v.string() }),
    await api.post("/playlists/static-playlists", { name: PLAYLIST, tracks }),
  );
  const count = async () =>
    v
      .parse(playlistTracks, await api.get("/playlists/status"))
      .staticPlaylists.find(({ id }) => id === playlistId)?.trackCount;
  await until("the playlist to fill", async () => (await count()) === tracks.length, 30_000);
  return {
    api: `/playlists/static-playlists/${playlistId}`,
    path: `/library/playlists/${playlistId}`,
    count,
    titles: tracks.map(titleOf),
  };
}

type Playlist = Awaited<ReturnType<typeof createPlaylist>>;

const titleOf = (track: Record<string, unknown>) => String(track.trackName);

const player = (page: Page) => page.getByRole("region", { name: "Global audio player" });
const button = (scope: Page | Locator, name: string) =>
  scope.getByRole("button", { name, exact: true });
const row = (page: Page, title: string) =>
  page.getByRole("row").filter({ has: button(page, `${title} options`) });
const main = (page: Page) => page.locator(".app-main");
const scrollMain = (page: Page, top: number) =>
  main(page).evaluate((node, value) => node.scrollTo(0, value), top);

const frames = (page: Page) =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 5; frame += 1)
      await new Promise((resolve) => globalThis.requestAnimationFrame(resolve));
  });

async function clearedQueueStaysGone(page: Page) {
  const song = aurralRows("SELECT mbid FROM library_tracks ORDER BY id LIMIT 1")[0];
  assert.ok(song);
  await subsonic(ports, LOGIN, "savePlayQueue", [["id", `song:recording:${String(song.mbid)}`]]);
  await page.reload();
  const clear = button(player(page), "Stop and clear queue");
  await clear.click();
  await clear.waitFor({ state: "detached" });
  const queue = v.object({ queue: v.unknown() });
  await until(
    "the server to forget the queue",
    async () => {
      return v.parse(queue, await api.get("/play-queue")).queue === null;
    },
    15_000,
  );
  const restored = page.waitForResponse((response) => response.url().endsWith("/api/play-queue"));
  await page.reload();
  await restored;
  await frames(page);
  assert.equal(await clear.count(), 0);
}

const missingSongs = () =>
  aurralRows(
    `SELECT t.title AS trackName FROM library_albums a
     JOIN library_album_tracks at ON at.album_id = a.id JOIN library_tracks t ON t.id = at.track_id
     LEFT JOIN library_media_files f ON f.track_id = t.id
     WHERE a.release_group_mbid = ? AND f.id IS NULL ORDER BY at.track_number`,
    BDAY,
  ).map(titleOf);

async function missingSongsDownloadOneByOne(page: Page) {
  const [downloading = "", waiting = ""] = missingSongs();
  const active = "**/api/library/downloads/state";
  await page.route(active, (route) =>
    route.fulfill({
      json: {
        albums: [BDAY],
        artists: [],
        tracks: [{ artistName: "Beyoncé", trackName: downloading, status: "downloading" }],
      },
    }),
  );
  await page.goto(`${web}/album/${BDAY}`);
  await row(page, downloading).getByText("Downloading", { exact: true }).waitFor();
  assert.ok(await button(page, `Add to Library: ${waiting}`).isEnabled());
  await page.unroute(active);
}

async function mixedSelectionReachesPlaylist(page: Page, playlist: Playlist) {
  // Enough playlists that the picker itself has to scroll.
  const status = "**/api/playlists/status*";
  await page.route(status, async (route) => {
    const response = await route.fetch();
    const body = v.parse(
      v.looseObject({ staticPlaylists: v.array(v.looseObject({ name: v.string() })) }),
      await response.json(),
    );
    const [own] = body.staticPlaylists;
    const others = Array.from({ length: 30 }, (_, index) => ({
      ...own,
      id: `other-${index}`,
      name: `A${index}`,
    }));
    return route.fulfill({
      response,
      json: { ...body, staticPlaylists: [...others, ...body.staticPlaylists] },
    });
  });
  await page.goto(`${web}/album/${BDAY}`);
  const [missing = ""] = missingSongs();
  const before = (await playlist.count()) ?? 0;
  await row(page, "Green Light").click();
  await row(page, missing).click({ modifiers: ["ControlOrMeta"] });
  // A selected row names its menu after the whole selection.
  await main(page).getByText(missing, { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to playlist" }).click();
  await button(page, "Add to A0").hover();
  await page.mouse.wheel(0, 200);
  await frames(page);
  await button(page, `Add to ${PLAYLIST}`).click();
  await until(
    "both songs to join the playlist",
    async () => (await playlist.count()) === before + 2,
    20_000,
  );
  await page.unroute(status);

  await page.goto(web + playlist.path);
  await button(page, "Search tracks").click();
  await page
    .getByPlaceholder(/Search/)
    .last()
    .fill(missing);
  await row(page, missing)
    .getByRole("img", { name: /Queued|Search|Download|Missing|Failed/i })
    .waitFor();
  assert.equal(await button(page, `Play ${missing}`).count(), 0);
}

async function sortSurvivesRemoval(page: Page, { path, titles }: Playlist) {
  await page.goto(web + path);
  const heading = page.getByRole("columnheader", { name: "Title" });
  await heading.getByRole("button").click();
  const removed = titles[0] ?? "";
  await button(page, "Search tracks").click();
  const search = page.getByPlaceholder(/Search/).last();
  await search.fill(removed);
  await button(page, `${removed} options`).click();
  await page.getByRole("menuitem", { name: "Remove from playlist" }).click();
  await row(page, removed).waitFor({ state: "detached" });
  await search.fill("");
  await frames(page);
  assert.equal(await heading.getAttribute("aria-sort"), "ascending");
}

async function optionalColumnsAreRemembered(page: Page, { path }: Playlist) {
  await page.goto(web + path);
  const added = page.getByRole("columnheader", { name: "Date added" });
  await page.getByRole("columnheader", { name: "Title" }).waitFor();
  assert.equal(await added.count(), 0);
  await button(page, "Columns").click();
  await page.getByRole("menuitemcheckbox", { name: "Date added" }).click();
  await added.waitFor();
  await page.reload();
  await added.waitFor();
}

async function titleFindsPlayingSong(page: Page, { path, titles }: Playlist) {
  const title = titles.at(-1) ?? "";
  await page.goto(web + path);
  await row(page, titles[1] ?? "").waitFor();
  await scrollMain(page, 1e6);
  await row(page, title).hover();
  await button(page, `Play ${title}`).click();
  await button(player(page), "Pause").waitFor();
  const visible = () =>
    row(page, title).evaluateAll((rows) =>
      rows.some((element) => {
        const box = element.getBoundingClientRect();
        const view = element.closest(".app-main")?.getBoundingClientRect();
        return view && box.top >= view.top && box.bottom <= view.bottom;
      }),
    );
  for (const top of [300, 0, 300]) {
    await scrollMain(page, top);
    await until("the song to scroll away", async () => !(await visible()), 5_000);
    await player(page).getByRole("link", { name: title, exact: true }).first().click();
    await until(`the playing song to show from ${top}`, visible, 5_000);
    await frames(page);
    assert.ok(await visible(), "the page scrolled away from the playing song");
  }
}

async function brokenPageKeepsThePlayer(page: Page, { path, titles }: Playlist) {
  const shows = "**/src/pages/ShowsPage.tsx*";
  await page.route(shows, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: 'export default function ShowsPage() { throw new Error("Broken by Eden"); }',
    }),
  );
  const title = titles[1] ?? "";
  await page.goto(web + path);
  await row(page, title).hover();
  await button(page, `Play ${title}`).click();
  await button(player(page), "Pause").waitFor();
  await page.getByRole("link", { name: "Shows", exact: true }).click();
  const crash = page.getByRole("heading", { name: "This page stopped working" });
  await crash.waitFor();
  assert.ok(await button(player(page), "Pause").isVisible(), "the crash stopped the song");
  await page.getByRole("link", { name: "Discover", exact: true }).first().click();
  await crash.waitFor({ state: "detached" });
  await page.unroute(shows);
}

async function panelKeepsItsWidth(page: Page) {
  const size = page.viewportSize();
  assert.ok(size);
  await page.setViewportSize({ width: 1024, height: 720 });
  await page.evaluate(() => {
    localStorage.setItem("playerRailOpen", "true");
    localStorage.setItem("playerRailWidth", "480");
  });
  await page.reload();
  // The handle has no width of its own, so press where a mouse would.
  const handle = page.getByRole("separator", { name: "Resize panel" });
  await handle.waitFor({ state: "attached" });
  const box = await handle.boundingBox();
  assert.ok(box);
  await page.mouse.click(box.x, box.y + 200);
  await frames(page);
  assert.equal(await page.evaluate(() => localStorage.getItem("playerRailWidth")), "480");
  await page.setViewportSize(size);
}

async function dialogsOpenAboveThePlayer(page: Page, { path }: Playlist) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(web + path);
  await player(page).waitFor();
  await button(page, `Edit ${PLAYLIST} details`).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  // The page behind a dialog is inert, which hides it from hit tests even where it paints on top.
  const dialogOnTop = await dialog.evaluate((element) => {
    const { ownerDocument: page } = element;
    for (const node of page.querySelectorAll("[inert]")) node.removeAttribute("inert");
    const { clientWidth, clientHeight } = page.documentElement;
    const front = page.elementFromPoint(clientWidth / 2, clientHeight - 80);
    return Boolean(front && element.parentElement?.contains(front));
  });
  assert.ok(dialogOnTop, "the player covers the open dialog");
  await dialog.getByRole("textbox", { name: "Name" }).fill("Renamed on a phone");
  await button(dialog, "Save").click({ timeout: 10_000 });
  await page.getByRole("heading", { name: "Renamed on a phone" }).waitFor();
}

// Holds a response back until released, so the page has only what the last visit saved.
async function hold(page: Page, url: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  await page.route(url, async (route) => {
    await promise;
    await route.continue().catch(() => {});
  });
  return async () => {
    resolve();
    await page.unroute(url);
  };
}

async function movedSongStillPlays(page: Page) {
  const key = "aurral.player.queue.v1";
  const savedTracks = async () =>
    v.parse(
      v.object({ tracks: v.array(v.looseObject({ src: v.string() })) }),
      JSON.parse((await page.evaluate((name) => localStorage.getItem(name), key)) ?? "{}"),
    ).tracks;
  await page.goto(`${web}/album/${BDAY}`);
  await main(page).getByRole("button", { name: /^Play/ }).first().click();
  await page.waitForFunction((name) => localStorage.getItem(name), key);
  const { length } = await savedTracks();
  await page.addInitScript((name) => {
    if (globalThis.origin === "null") return;
    const saved = localStorage.getItem(name);
    if (!saved || sessionStorage.getItem("moved")) return;
    sessionStorage.setItem("moved", "true");
    localStorage.setItem(
      name,
      saved.replace(/\/library\/stream\/\d+\/\d+/g, "/library/stream/9/99999"),
    );
  }, key);
  const release = await hold(page, "**/api/play-queue/resolve");
  await page.reload();
  await button(player(page), "Play").first().click();
  await release();
  await page.waitForFunction((name) => !localStorage.getItem(name)?.includes("/9/99999"), key);
  await button(player(page), "Pause").first().waitFor();
  assert.equal((await savedTracks()).length, length);
}

async function newPlaylistIsNotMissing(page: Page) {
  await page.goto(web);
  await page.waitForFunction(() => localStorage.getItem("aurral:view:v1:playlists:status:1"));
  await page.goto("about:blank");
  const playlist = await createPlaylist();
  const release = await hold(page, "**/api/playlists/status*");
  // A socket nobody answers, or the server would push the new playlist first.
  await page.routeWebSocket(/\/ws\?/, () => {});
  try {
    await page.goto(web + playlist.path);
    const missing = page.getByText("Playlist not found");
    await missing.or(page.getByText("Loading playlist")).first().waitFor();
    assert.equal(await missing.count(), 0);
    await release();
    await page.getByRole("heading", { name: PLAYLIST }).waitFor();
  } finally {
    await release();
    await api.request("DELETE", playlist.api);
  }
}

async function foldersFromElsewhereSurvive(page: Page) {
  const order = "/users/me/playlist-order";
  const folder = (name: string) => ({ name, collapsed: false, ids: [] });
  const names = async () =>
    v
      .parse(v.object({ folders: v.array(v.object({ name: v.string() })) }), await api.get(order))
      .folders.map(({ name }) => name);
  await api.request("PUT", order, { ids: [], folders: [folder("Here")] });
  await page.goto(web);
  const here = page.locator(".sidebar-playlists__list").getByRole("button", { name: /Here/ });
  await here.first().waitFor();
  await page.goto("about:blank");
  await api.request("PUT", order, { ids: [], folders: [folder("Here"), folder("Phone")] });
  const release = await hold(page, `**/api${order}`);
  try {
    await page.goto(web);
    await here.first().click();
    await page.getByText("Your playlists are still loading.").first().waitFor();
    assert.deepEqual(await names(), ["Here", "Phone"]);
  } finally {
    await release();
    await api.request("PUT", order, { ids: [], folders: [] });
  }
}

test("a refresh never acts on what the last visit saved until the server confirms it", async () => {
  await withPage(async (page) => {
    await movedSongStillPlays(page);
    await foldersFromElsewhereSurvive(page);
    await newPlaylistIsNotMissing(page);
  });
});

test("a listener keeps control of the queue, player and playlists in a real browser", async () => {
  const playlist = await createPlaylist();
  await api.request("DELETE", "/play-queue", { device: "eden", changed: Date.now() });
  try {
    await withPage(async (page) => {
      await clearedQueueStaysGone(page);
      await missingSongsDownloadOneByOne(page);
      await mixedSelectionReachesPlaylist(page, playlist);
      await sortSurvivesRemoval(page, playlist);
      await optionalColumnsAreRemembered(page, playlist);
      await titleFindsPlayingSong(page, playlist);
      await brokenPageKeepsThePlayer(page, playlist);
      await panelKeepsItsWidth(page);
      await dialogsOpenAboveThePlayer(page, playlist);
    });
  } finally {
    await api.request("DELETE", playlist.api);
  }
});
