import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright";
import * as v from "valibot";
import { createServer } from "vite";
import { test } from "vite-plus/test";
import { AurralApi } from "../aurral.ts";
import { local } from "../services/service.ts";
import { LISTENER, LOGIN, REPO_ROOT, runId } from "../state.ts";
import { api, aurralRows, has, ports, until, worldRelease } from "./eden.ts";

async function signInBrowser(page: Page) {
  await page.goto(local(ports.aurralWeb));
  const username = page.getByRole("textbox", { name: "Username" });
  const localLogin = page.getByRole("button", { name: "Log in with a local account" });
  await username.or(localLogin).waitFor();
  if (await localLogin.isVisible()) await localLogin.click();
  await username.fill(LOGIN.username);
  await page.getByPlaceholder("Password").fill(LOGIN.password);
  await page.getByRole("button", { name: "Log in" }).click();
  await page.getByRole("textbox", { name: /Search music/ }).waitFor();
}

test.skipIf(!has("plugins"))(
  "plugin pages, userAccess, personal settings, coexisting sections, and search work across two listeners",
  async () => {
    const listener = new AurralApi(ports);
    await listener.login(LISTENER);

    const albumRow = aurralRows(
      `SELECT la.id, la.title, la.artist_id AS artistId, a.mbid AS artistMbid, a.name AS artistName
       FROM library_albums la
       JOIN library_artists a ON a.id = la.artist_id
       JOIN library_album_tracks lat ON lat.album_id = la.id
       GROUP BY la.id
       HAVING COUNT(lat.track_id) >= 4
       ORDER BY la.id ASC
       LIMIT 1`,
    )[0];
    assert.ok(albumRow?.id);
    const albumId = Number(albumRow.id);
    const artistId = Number(albumRow.artistId);

    // 1. Album groups include owning pluginId and work page link; work page resolves recordings + partial availability.
    const groups = v.parse(
      v.looseObject({
        pluginId: v.literal("eden-fixture"),
        tab: v.string(),
        groups: v.array(v.looseObject({ title: v.string(), page: v.optional(v.string()) })),
      }),
      await listener.get(`/plugins/album-groups/${albumId}`),
    );
    assert.equal(groups.groups[0]?.page, `works/${albumId}`);

    const workPage = v.parse(
      v.looseObject({
        pluginId: v.literal("eden-fixture"),
        header: v.looseObject({ title: v.string() }),
        sections: v.array(v.looseObject({ type: v.string() })),
      }),
      await listener.get(
        `/plugins/eden-fixture/page?key=${encodeURIComponent(`works/${albumId}`)}`,
      ),
    );
    assert.equal(workPage.sections[0]?.type, "recordings");
    assert.equal(workPage.sections[1]?.type, "form");

    // 2. Two listeners keep isolated personalSettings and own playlists created via userAccess.
    await api.put("/plugins/eden-fixture/personal-settings", {
      settings: { note: "Admin note", token: "admin-secret" },
    });
    await listener.put("/plugins/eden-fixture/personal-settings", {
      settings: { note: "Listener note" },
    });
    const adminHome = v.parse(
      v.looseObject({ header: v.looseObject({ detail: v.string() }) }),
      await api.get("/plugins/eden-fixture/page?key=home"),
    );
    const listenerHome = v.parse(
      v.looseObject({ header: v.looseObject({ detail: v.string() }) }),
      await listener.get("/plugins/eden-fixture/page?key=home"),
    );
    assert.equal(adminHome.header.detail, "Admin note");
    assert.equal(listenerHome.header.detail, "Listener note");

    const listenerMix = v.parse(
      v.looseObject({
        destination: v.object({ type: v.literal("playlist"), playlistId: v.string() }),
      }),
      await listener.post("/plugins/eden-fixture/actions/saveMix", {}),
    );
    try {
      await until("listener-owned playlist to appear", async () => {
        const status = v.parse(
          v.looseObject({
            staticPlaylists: v.array(
              v.looseObject({ id: v.string(), ownerUserId: v.nullable(v.number()) }),
            ),
          }),
          await listener.get("/playlists/status"),
        );
        const created = status.staticPlaylists.find(
          (p) => p.id === listenerMix.destination.playlistId,
        );
        return created && created.ownerUserId !== null && created.ownerUserId > 0 ? created : false;
      });
    } finally {
      await listener.request(
        "DELETE",
        `/playlists/static-playlists/${listenerMix.destination.playlistId}`,
      );
      await api.request("DELETE", "/plugins/eden-fixture/personal-settings");
      await listener.request("DELETE", "/plugins/eden-fixture/personal-settings");
    }

    // 3. Classical (eden-fixture) + Setlists (eden-shows) coexist on Artist page; hiding for one listener keeps it for the other.
    const artistSections = v.parse(
      v.object({ groups: v.array(v.looseObject({ pluginId: v.string() })) }),
      await listener.get(`/plugins/sections/artist?artistId=${artistId}`),
    );
    assert.deepEqual(artistSections.groups.map((g) => g.pluginId).sort(), [
      "eden-fixture",
      "eden-shows",
    ]);

    await listener.put("/plugins/eden-shows/preferences", { hiddenPlacements: ["artist"] });
    try {
      const listenerAfterHide = v.parse(
        v.object({ groups: v.array(v.looseObject({ pluginId: v.string() })) }),
        await listener.get(`/plugins/sections/artist?artistId=${artistId}`),
      );
      assert.deepEqual(
        listenerAfterHide.groups.map((g) => g.pluginId),
        ["eden-fixture"],
      );
      const adminStillBoth = v.parse(
        v.object({ groups: v.array(v.looseObject({ pluginId: v.string() })) }),
        await api.get(`/plugins/sections/artist?artistId=${artistId}`),
      );
      assert.equal(adminStillBoth.groups.length, 2);
    } finally {
      await listener.put("/plugins/eden-shows/preferences", { hiddenPlacements: [] });
    }

    // 4. Unified plugin search returns page, track, and previewable playlist without creating downloads.
    const jobsBefore = aurralRows("SELECT COUNT(*) AS count FROM download_jobs")[0]?.count;
    const search = v.parse(
      v.object({ results: v.array(v.looseObject({ type: v.string(), pluginId: v.string() })) }),
      await listener.get("/plugins/search?q=Radiohead"),
    );
    assert.deepEqual(search.results.map((r) => r.type).sort(), ["page", "playlist", "track"]);
    const preview = v.parse(
      v.looseObject({ trackCount: v.number(), previewTracks: v.array(v.unknown()) }),
      await listener.post("/playlists/import/preview", {
        provider: "plugin:eden-shows",
        externalId: "https://shows.eden.test/setlist/radiohead/royal-arena",
        previewLimit: 2,
      }),
    );
    assert.equal(preview.trackCount, 4);
    assert.equal(preview.previewTracks.length, 2);
    assert.equal(aurralRows("SELECT COUNT(*) AS count FROM download_jobs")[0]?.count, jobsBefore);
  },
);

test.skipIf(!has("plugins"))(
  "plugin pages, album group playback, coexisting sections, sidebar pin, and search preview render in desktop and mobile browsers",
  async () => {
    const albumRow = aurralRows(
      `SELECT la.id, la.title, la.artist_id AS artistId, a.mbid AS artistMbid, a.name AS artistName
       FROM library_albums la
       JOIN library_artists a ON a.id = la.artist_id
       JOIN library_album_tracks lat ON lat.album_id = la.id
       GROUP BY la.id
       HAVING COUNT(lat.track_id) >= 4
       ORDER BY la.id ASC
       LIMIT 1`,
    )[0];
    assert.ok(albumRow?.id && albumRow.artistMbid);
    const albumId = Number(albumRow.id);
    const albumTitle = String(albumRow.title);
    const artistMbid = String(albumRow.artistMbid);

    const cacheDir = path.join(REPO_ROOT, "frontend/node_modules", `.vite-eden-plugins-${runId}`);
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
        // Desktop browser verification (1280x800)
        const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await desktop.newPage();
        await page.route("**/*", (route) =>
          new URL(route.request().url()).hostname === "127.0.0.1"
            ? route.continue()
            : route.abort(),
        );
        await signInBrowser(page);

        // Album page -> By work tab -> Play group -> Navigate to work page -> Favorite action + Back.
        await page.goto(`${local(ports.aurralWeb)}/album/${albumId}`);
        await page.getByRole("tab", { name: "By work" }).waitFor({ timeout: 15_000 });
        await page.getByRole("button", { name: `Play ${albumTitle} (Suite I)` }).click();
        await page.getByRole("region", { name: "Global audio player" }).waitFor();

        await page.getByRole("link", { name: `${albumTitle} (Suite I)` }).click();
        await page.waitForURL(`**/plugins/eden-fixture/works/${albumId}`);
        await page.getByRole("heading", { name: `${albumTitle} (Suite I)` }).waitFor();
        await page.getByText(/of \d+ tracks in Library/).waitFor();
        await page.getByRole("button", { name: "Save as favorite" }).first().click();
        await page.getByText("Saved favorite").waitFor();

        // An album outside the Library -> More -> the plugin's album action gets what the page knows.
        const catalog = worldRelease(12);
        await page.goto(`${local(ports.aurralWeb)}/album/${catalog.id}`);
        await page.getByRole("heading", { name: catalog.album }).waitFor();
        await page
          .getByRole("button", { name: `${catalog.album} options` })
          .first()
          .click();
        await page.getByRole("menuitem", { name: "Eden: open this album" }).click();
        await page
          .getByText(`${catalog.album} by ${catalog.artist} isn't in the Library`)
          .waitFor();

        // Artist page -> Both Eden Fixture & Eden Setlists sections coexist -> Open tour -> Preview playlist modal.
        await page.goto(`${local(ports.aurralWeb)}/artist/${artistMbid}`);
        await page.getByRole("heading", { name: "Eden Works" }).waitFor({ timeout: 15_000 });
        await page.getByRole("heading", { name: "Recent Setlists" }).waitFor({ timeout: 15_000 });
        await page.getByRole("button", { name: "Save artist pick" }).click();
        await page.getByText("Saved artist pick artist-home-link").waitFor();
        await page.getByRole("link", { name: /2025 Tour/ }).click();
        await page.waitForURL("**/plugins/eden-shows/tours/**");
        await page.getByRole("button", { name: /Royal Arena/ }).click();
        await page.getByRole("dialog").getByText("Royal Arena Setlist").waitFor();
        await page.getByRole("dialog").getByRole("button", { name: "Close" }).last().click();

        // Library -> Plugin home link -> Pin to sidebar -> Verify pinned shortcut appears.
        await page.goto(`${local(ports.aurralWeb)}/library`);
        await page
          .getByRole("link", { name: /Eden Works/ })
          .first()
          .click();
        await page.waitForURL("**/plugins/eden-fixture/home");
        await page.getByRole("button", { name: "Pin to sidebar" }).click();
        await page.getByRole("button", { name: "Pinned in sidebar" }).waitFor();

        // Search -> Plugin search results render with provenance.
        const search = page.getByRole("textbox", { name: /Search music/ });
        await search.fill("Radiohead");
        await search.press("Enter");
        await page.getByRole("heading", { name: "From plugins" }).waitFor({ timeout: 15_000 });
        await page.getByText("Eden Works: Radiohead").waitFor();
        const download = "**/api/library/downloads/track";
        await page.route(download, (route) => route.fulfill({ json: { queued: true } }));
        const request = page.waitForRequest(download);
        await page
          .getByRole("region", { name: "From plugins" })
          .getByRole("button", { name: "Add to Library" })
          .click();
        assert.partialDeepStrictEqual((await request).postDataJSON(), {
          trackName: "Radiohead (Rare B-Side)",
          artistName: "Eden Archive",
          albumName: "Lost Sessions",
          durationMs: 213400,
          trackMbid: "11111111-1111-4111-8111-111111111111",
          artistMbid: "22222222-2222-4222-8222-222222222222",
          albumMbid: "33333333-3333-4333-8333-333333333333",
        });

        await desktop.close();

        // Mobile browser verification (375x812) — verify layout has no horizontal overflow and pages/sections render cleanly.
        const mobile = await browser.newContext({ viewport: { width: 375, height: 812 } });
        const mobilePage = await mobile.newPage();
        await mobilePage.route("**/*", (route) =>
          new URL(route.request().url()).hostname === "127.0.0.1"
            ? route.continue()
            : route.abort(),
        );
        await signInBrowser(mobilePage);
        await mobilePage.goto(`${local(ports.aurralWeb)}/plugins/eden-fixture/works/${albumId}`);
        await mobilePage.getByRole("heading", { name: `${albumTitle} (Suite I)` }).waitFor();
        const overflow = Number(
          await mobilePage.evaluate(
            "document.documentElement.scrollWidth - document.documentElement.clientWidth",
          ),
        );
        assert.ok(
          overflow <= 1,
          `Expected no horizontal overflow on mobile plugin page, got ${overflow}px`,
        );
        await mobile.close();
      } finally {
        await api.put("/plugins/eden-fixture/preferences", { pinned: false });
        await browser.close();
      }
    } finally {
      await server?.close();
      if (server) rmSync(cacheDir, { recursive: true, force: true });
    }
  },
  120_000,
);
