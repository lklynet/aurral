import assert from "node:assert/strict";
import { journey } from "./journey.mjs";
await journey(
  async ({ p, width, base, button, tap, api, token }) => {
    const actions = await api("/plugins/actions", token);
    const home = actions.placements.homes.find((x) => x.pluginId === "eden-fixture");
    assert.ok(home, "Run this journey in Eden with plugins enabled.");
    const { albums } = await api(
      "/library?kind=albums&compact=true&page=1&pageSize=5&source=all",
      token,
    );
    const { groups } = await api("/plugins/album-groups/" + albums[0].id, token);
    await p.goto(base + "/plugins/eden-fixture/home");
    await tap(p, "Pin to sidebar");
    await button(p, "Pinned in sidebar").waitFor();
    if (width > 740) await button(p, "Eden Works").waitFor();
    await tap(p, "Pinned in sidebar");
    await button(p, "Pin to sidebar").waitFor();
    const preview = p.waitForResponse((r) => r.url().endsWith("/api/playlists/import/preview"));
    await tap(p, "Eden Sampler Playlist");
    assert.ok((await preview).ok());
    await button(p, "Save playlist").waitFor();
    await tap(p, "Close dialog");
    assert.equal(new URL(p.url()).pathname, "/plugins/eden-fixture/home");
    await p.goto(base + "/album/" + albums[0].id);
    await tap(p, "By work");
    await tap(p, groups[0].title);
    await p.waitForURL((u) => u.pathname === "/plugins/eden-fixture/" + groups[0].page);
    await tap(p, "Preferred edition");
    const edition = width > 740 ? "Live" : "Studio";
    await tap(p, edition);
    const refresh = p.waitForResponse((r) =>
      new URL(r.url()).pathname.endsWith("/eden-fixture/page"),
    );
    const write = p.waitForResponse((r) => r.url().endsWith("/actions/savePreference"));
    await tap(p, "Save preference");
    assert.ok((await write).ok());
    assert.ok((await refresh).ok());
    await p.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const path = "/plugins/eden-fixture/page?key=" + encodeURIComponent(groups[0].page);
    const work = await api(path, token);
    assert.equal(work.sections[1].values.edition, edition.toLowerCase());
    const second = work.sections[0].items[1];
    assert.equal(second.unavailableTracks, 1);
    await tap(p, "Play " + second.title);
    await p.waitForFunction(
      (path) => document.querySelector("audio").src.includes(path),
      second.tracks[0].streamPath,
    );
    await p.waitForFunction(() => !document.querySelector("audio").paused);
    await p.waitForFunction(
      (n) => globalThis.sessionStorage.getItem("queue")?.split("\n").length === n + 1,
      second.availableTracks,
    );
  },
  { accessPlaylists: true },
);
console.log(
  "Plugin home pins, preview, album groups, custom form and partial recording playback passed",
);
