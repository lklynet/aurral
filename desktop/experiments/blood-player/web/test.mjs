import { createRequire } from "node:module";
import assert from "node:assert/strict";
const { chromium } = createRequire(new URL("../../../../package.json", import.meta.url))(
  "playwright",
);
function origin(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw Error("Provide a loopback Eden port");
  return "http://127.0.0.1:" + n;
}
const blood = origin(process.env.EDEN_PORT);
const browser = await chromium.launch({ args: ["--disable-gpu", "--mute-audio"] });
const errors = [];
const sessions = new Set();
async function pageAt(width = 1280) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: width < 740 });
  // Keep shared fixture playback intact. The two-device journey uses real writes.
  await page.route("**/api/play-queue", (route) =>
    route.fulfill({ json: { queue: null, changed: 1 } }),
  );
  page.setDefaultTimeout(9000);
  page.on("pageerror", (e) => errors.push(e.message));
  return page;
}
async function login(page) {
  await page.goto(blood + "/library/tracks");
  await page.fill("[name=username]", "test");
  await page.fill("[name=password]", "password");
  await tap(page, "Log in");
  await page.locator("#login").waitFor({ state: "hidden" });
  await page.waitForFunction(() => !!globalThis.sessionStorage.getItem("eden"));
  const token = await page.evaluate(() => globalThis.sessionStorage.getItem("eden"));
  assert.ok(token);
  sessions.add(token);
}
const button = (page, name) => page.getByRole("button", { name, exact: true }).first();
async function tap(page, name) {
  const el = button(page, name);
  await el.waitFor();
  const rect = await el.boundingBox();
  assert.ok(rect, name);
  const x = rect.x + rect.width / 2,
    y = rect.y + rect.height / 2;
  if (page.viewportSize().width < 740) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}
async function journey() {
  const page = await pageAt();
  await login(page);
  await tap(page, "Search Library");
  await page.getByRole("textbox", { name: "Search Library" }).fill("Airbag");
  await button(page, "Airbag").waitFor();
  await tap(page, "play");
  await page.waitForFunction(() => globalThis.document.querySelector("audio")?.currentTime > 0.3);
  await tap(page, "Side panel");
  await tap(page, "Queue");
  await tap(page, "Save as playlist");
  await page.getByRole("textbox", { name: "Playlist name" }).fill("Blood-Shared");
  const existing = await page.evaluate(async () => {
    const r = await fetch("/api/playlists/status", {
      headers: { Authorization: "Bearer " + globalThis.sessionStorage.getItem("eden") },
    });
    return (await r.json()).staticPlaylists.some((p) => p.name === "Blood-Shared");
  });
  if (existing) await tap(page, "Playlists");
  else {
    const save = page.waitForResponse((r) => r.url().endsWith("/api/playlists/static-playlists"));
    await page
      .getByRole("button", { name: "Save", exact: true })
      .last()
      .evaluate((el) => el.click());
    assert.ok((await save).ok());
  }
  await tap(page, "Blood-Shared");
  await button(page, "Airbag").waitFor();
  await page.waitForURL("**/library/playlists/*");
  const detail = page.url();
  await page.goBack();
  await button(page, "Blood-Shared").waitFor();
  await page.goForward();
  await button(page, "Airbag").waitFor();
  assert.equal(page.url(), detail);
  assert.ok(await page.evaluate(() => !globalThis.document.querySelector("audio").paused));
  await page.reload();
  await button(page, "Airbag").waitFor();
  await button(page, "Play").waitFor();
  assert.ok(await page.evaluate(() => globalThis.document.querySelector("audio").paused));
  await tap(page, "Search catalog");
  await page.getByRole("textbox", { name: "Search" }).fill("Radiohead");
  await tap(page, "Radiohead");
  await page.waitForURL("**/artist/*");
  await tap(page, "Account");
  await tap(page, "Log out");
  await page.locator("#login").waitFor();
  await page.close();
}
async function compact() {
  const p = await pageAt(390);
  await login(p);
  await button(p, "Shuffle all").waitFor();
  const first = () =>
    p
      .locator("#access button")
      .evaluateAll((buttons) => buttons.map((b) => b.ariaLabel).slice(10, 16));
  const before = await first();
  const session = await p.context().newCDPSession(p);
  for (const y of [590, 540, 420, 310, 240, 150]) {
    await session.send("Input.dispatchTouchEvent", {
      type: y === 590 ? "touchStart" : "touchMove",
      touchPoints: [{ x: 130, y }],
    });
  }
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await p.waitForFunction(
    (old) =>
      JSON.stringify(
        [...globalThis.document.querySelectorAll("#access button")]
          .map((b) => b.ariaLabel)
          .slice(10, 16),
      ) !== JSON.stringify(old),
    before,
  );
  assert.ok(await p.evaluate(() => globalThis.document.querySelector("audio").paused));
  await tap(p, "Library");
  await tap(p, "Albums");
  await p.waitForURL("**/library/albums*");
  await tap(p, "More actions");
  await tap(p, "Play next");
  await button(p, "Play").waitFor();
  assert.ok(await p.evaluate(() => globalThis.document.querySelector("audio").paused));
  await tap(p, "Now playing");
  await tap(p, "Play");
  await p.waitForFunction(() => globalThis.document.querySelector("audio")?.currentTime > 0);
  await tap(p, "Next track");
  await tap(p, "Pause");
  await tap(p, "Show lyrics");
  const line = p.getByRole("button", { name: /, line 2$/ }).first();
  await line.waitFor();
  await tap(p, "Friends");
  await button(p, "listener").waitFor();
  await tap(p, "Friends");
  await button(p, "Show lyrics").waitFor();
  await tap(p, "Close now playing");
  await tap(p, "More actions");
  await tap(p, "Open album");
  await button(p, "Play album").waitFor();
  await tap(p, "Back");
  await button(p, "Grid").waitFor();
  await p.close();
}
async function favorites() {
  const p = await pageAt();
  await login(p);
  await tap(p, "Search Library");
  await p.getByRole("textbox", { name: "Search Library" }).fill("Airbag");
  await button(p, "Airbag").waitFor();
  const update = async (label) => {
    const result = p.waitForResponse(
      (r) => r.url().endsWith("/api/library/favorites") && r.request().method() === "POST",
    );
    await tap(p, label);
    const response = await result;
    assert.ok(response.ok());
    return response.request().postDataJSON();
  };
  await tap(p, "More actions");
  await button(p, "Close actions").waitFor();
  if (await button(p, "Add to favorites").count()) {
    const change = await update("Add to favorites");
    try {
      await tap(p, "Favorites");
      await tap(p, "Tracks");
      await button(p, "Airbag").waitFor();
      await p.waitForURL("**/favorites?type=tracks");
      const removal = await update("Remove from favorites");
      assert.deepEqual(removal, { ...change, starred: false });
    } catch (error) {
      await p.evaluate(
        async (body) =>
          fetch("/api/library/favorites", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer " + globalThis.sessionStorage.getItem("eden"),
            },
            body: JSON.stringify({ ...body, starred: false }),
          }).then((r) => r.ok),
        change,
      );
      throw error;
    }
  }
  await p.close();
}
async function playlistEditing() {
  const p = await pageAt();
  await login(p);
  await button(p, "Shuffle all").waitFor();
  const name = "Blood-edit-" + Date.now();
  await tap(p, "Create playlist");
  await p.getByRole("textbox", { name: "Playlist name" }).fill(name);
  const saved = p.waitForResponse(
    (r) => r.url().endsWith("/api/playlists/static-playlists") && r.request().method() === "POST",
  );
  await tap(p, "Save");
  const response = await saved;
  assert.ok(response.ok());
  const { playlistId } = await response.json();
  assert.match(playlistId, /^[0-9a-f-]{36}$/);
  try {
    await button(p, name).waitFor();
    await tap(p, "Library");
    await tap(p, "Tracks");
    await tap(p, "Search Library");
    await p.getByRole("textbox", { name: "Search Library" }).fill("Airbag");
    await button(p, "Airbag").waitFor();
    await tap(p, "More actions");
    await tap(p, "Add to playlist");
    const update = p.waitForResponse((r) => r.url().endsWith("/api/playlists/jobs/" + playlistId));
    await tap(p, "Add to " + name);
    assert.ok((await update).ok());
    await tap(p, name);
    await p.waitForURL("**/library/playlists/" + playlistId);
    await button(p, "Airbag").waitFor();
    await tap(p, "Add");
    await button(p, "Paranoid Android").waitFor();
    await reorderAndUndo(p, playlistId);
  } finally {
    const removed = await p.evaluate(async (id) => {
      const r = await fetch("/api/playlists/static-playlists/" + id + "?deleteTracks=false", {
        method: "DELETE",
        headers: { Authorization: "Bearer " + globalThis.sessionStorage.getItem("eden") },
      });
      return r.ok;
    }, playlistId);
    await p.close();
    assert.ok(removed);
  }
}
async function reorderAndUndo(p, id) {
  const order = p.waitForResponse((r) =>
    r.url().endsWith("/api/playlists/static-playlists/" + id + "/track-order"),
  );
  await p.mouse.move(1182, 590);
  await p.mouse.down();
  await p.mouse.move(1182, 530, { steps: 5 });
  await p.mouse.up();
  assert.ok((await order).ok());
  await p.waitForFunction(() => {
    const button = (name) => globalThis.document.querySelector('button[aria-label="' + name + '"]');
    return (
      button("Paranoid Android")?.getBoundingClientRect().top <
      button("Airbag")?.getBoundingClientRect().top
    );
  });
  const writes = [];
  p.on("request", (r) => {
    if (r.url().includes("/static-playlists/" + id + "/") && r.method() !== "GET") writes.push(r);
  });
  await tap(p, "More actions");
  await tap(p, "Remove from playlist");
  await button(p, "Undo removal").waitFor();
  assert.equal(await button(p, "Paranoid Android").count(), 0);
  await tap(p, "Undo removal");
  await button(p, "Paranoid Android").waitFor();
  assert.equal(writes.length, 0, "Undo should cancel removal before it reaches the server");
  assert.ok(
    (await button(p, "Paranoid Android").boundingBox()).y <
      (await button(p, "Airbag").boundingBox()).y,
  );
  await tap(p, "More actions");
  const committed = p.waitForResponse(
    (r) =>
      r.url().includes("/static-playlists/" + id + "/tracks/") && r.request().method() === "DELETE",
    { timeout: 15000 },
  );
  await tap(p, "Remove from playlist");
  await button(p, "Undo removal").waitFor();
  assert.ok((await committed).ok());
  const confirmed = await p.waitForResponse(
    async (r) => r.url().endsWith("/api/playlists/jobs/" + id) && (await r.json()).length === 1,
  );
  assert.ok(confirmed.ok());
  assert.equal(writes.length, 1);
  await button(p, "Undo removal").waitFor({ state: "hidden" });
}
async function selection() {
  const p = await pageAt();
  await login(p);
  await button(p, "Shuffle all").waitFor();
  await p.mouse.click(430, 262);
  await p.keyboard.down("Shift");
  await p.mouse.click(430, 374);
  await p.keyboard.up("Shift");
  await tap(p, "Selection actions");
  await tap(p, "Play selection");
  await p.waitForFunction(
    () => globalThis.sessionStorage.getItem("queue")?.split("\n").length === 4,
  );
  await tap(p, "expand");
  const stage = p.locator("#stage");
  await stage.waitFor();
  assert.equal(await stage.evaluate((c) => c.width), 320);
  await tap(p, "Player layout");
  await tap(p, "Tabbed");
  await tap(p, "Queue");
  await button(p, "Save as playlist").waitFor();
  await tap(p, "Player layout");
  await tap(p, "Split");
  await button(p, "Save as playlist").waitFor();
  await tap(p, "Player layout");
  await tap(p, "No visualizer");
  await stage.waitFor({ state: "hidden" });
  await tap(p, "Exit fullscreen");
  await tap(p, "Clear selection");
  await p.mouse.click(435, 316, { button: "right" });
  await tap(p, "Add to playlist");
  await button(p, "Add to Blood-Shared").waitFor();
  await p.keyboard.press("Escape");
  await p.close();
}
async function queuePage() {
  const p = await pageAt();
  const initial = p.waitForResponse(
    (r) => r.url().includes("/api/library?") && r.url().includes("kind=tracks"),
  );
  await login(p);
  const rows = (await (await initial).json()).tracks;
  assert.equal(rows.length, 100);
  await tap(p, "play");
  await tap(p, "Side panel");
  await tap(p, "Queue");
  await button(p, "Clear").waitFor();
  await p.mouse.move(1070, 490);
  await p.mouse.wheel(0, 5400);
  const last = rows.at(-1);
  const second = p.waitForResponse(
    (r) => r.url().includes("/api/library?") && new URL(r.url()).searchParams.get("page") === "2",
  );
  await tap(p, "Play " + last.title);
  await tap(p, "Flows");
  const more = await (await second).json();
  await p.waitForFunction(
    () => globalThis.sessionStorage.getItem("queue")?.split("\n").length === 201,
  );
  await tap(p, "next");
  const first = more.tracks[0];
  await p.waitForFunction(
    (id) => globalThis.document.querySelector("audio").src.includes("/" + id + "?"),
    first.id,
  );
  await p.waitForFunction(() => globalThis.document.querySelector("audio").currentTime > 0.4);
  await tap(p, "Repeat off");
  await tap(p, "Volume");
  await tap(p, "Pause");
  await p.waitForFunction(() => globalThis.document.querySelector("audio").paused);
  await p.waitForFunction(
    () => Number(globalThis.sessionStorage.getItem("queue").split("\t")[2]) > 0,
  );
  const saved = await p.evaluate(() =>
    globalThis.sessionStorage.getItem("queue").split("\n")[0].split("\t"),
  );
  assert.equal(Number(saved[0]), 100);
  assert.equal(saved[4], "true");
  assert.ok(Math.abs(Number(saved[3]) - 500) < 50);
  await p.reload();
  await button(p, "Repeat all").waitFor();
  await tap(p, "Play");
  await p.waitForFunction(
    (position) => globalThis.document.querySelector("audio").currentTime * 1000 > position,
    Number(saved[2]),
  );
  assert.ok(
    await p.evaluate(
      () => Math.abs(globalThis.document.querySelector("audio").volume - 0.5) < 0.05,
    ),
  );
  await tap(p, "Side panel");
  await button(p, "Expand lyrics").waitFor();
  await p.mouse.move(1080, 430);
  await p.mouse.wheel(0, 380);
  await button(p, "Artist page").waitFor();
  await tap(p, "Lyrics");
  await button(p, first.title + ", line 2").waitFor();
  await tap(p, "Friends");
  await button(p, "listener").waitFor();
  await tap(p, "Queue");
  await tap(p, "Clear");
  await p.waitForFunction(
    () => globalThis.sessionStorage.getItem("queue").split("\n").length === 102,
  );
  await tap(p, "Close panel");
  await button(p, "Custom").waitFor();
  await tap(p, "Custom");
  await p.getByRole("textbox", { name: "Flow name" }).fill("Local mix");
  await tap(p, "Cancel");
  await tap(p, "Discover Weekly");
  await button(p, "Create flow").waitFor();
  await tap(p, "Cancel");
  await p.close();
}
async function library() {
  const p = await pageAt();
  await login(p);
  await button(p, "Shuffle all").waitFor();
  const next = p.waitForResponse(
    (r) => r.url().includes("/api/library?") && new URL(r.url()).searchParams.get("page") === "2",
  );
  await p.mouse.move(750, 420);
  await p.mouse.wheel(0, 5500);
  const response = await next;
  assert.ok(response.ok());
  const first = (await response.json()).tracks[0];
  await button(p, first.title).waitFor({ state: "attached" });
  await p.mouse.wheel(0, 260);
  await button(p, first.title).waitFor();
  const albums = p.waitForResponse(
    (r) =>
      r.url().includes("/api/library?") && new URL(r.url()).searchParams.get("kind") === "albums",
  );
  await tap(p, "Albums");
  await p.waitForURL("**/library/albums*");
  await button(p, "Grid").waitFor();
  const album = (await (await albums).json()).albums[0];
  await tap(p, album.title);
  await button(p, "Play album").waitFor();
  const url = p.url();
  assert.equal(new URL(url).pathname, "/album/" + (album.releaseGroupMbid || album.id));
  await tap(p, "Play album");
  await p.waitForFunction(() => globalThis.document.querySelector("audio")?.currentTime > 0);
  await tap(p, "Repeat off");
  await tap(p, "Repeat all");
  await tap(p, "Repeat one");
  await tap(p, "Volume");
  await p.waitForFunction(
    () => Math.abs(globalThis.document.querySelector("audio").volume - 0.5) < 0.05,
  );
  await tap(p, "Pause");
  await p.waitForFunction(() => globalThis.document.querySelector("audio")?.paused);
  await p.goBack();
  await button(p, "Grid").waitFor();
  await p.goForward();
  await button(p, "Play album").waitFor();
  assert.equal(p.url(), url);
  await p.close();
}
async function measure(client, base, token) {
  const page = await pageAt();
  const bloodClient = client === "blood";
  await page.addInitScript(
    ({ key, bloodClient }) => {
      if (bloodClient) globalThis.sessionStorage.setItem("eden", key);
      else globalThis.localStorage.setItem("auth_token", key);
      const selector = bloodClient
        ? '#access button[aria-label="play"]'
        : ".native-library-track__play";
      const observer = new globalThis.MutationObserver(() => {
        if (globalThis.document.querySelectorAll(selector).length < 2) return;
        observer.disconnect();
        globalThis.requestAnimationFrame(() => performance.mark("rows"));
      });
      observer.observe(globalThis.document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["aria-label"],
      });
    },
    { key: token, bloodClient },
  );
  await page.goto(base + "/library/tracks", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => performance.getEntriesByName("rows").length);
  const firstRowsMs = await page.evaluate(() =>
    Math.round(performance.getEntriesByName("rows")[0].startTime),
  );
  console.log(JSON.stringify({ client, firstRowsMs }));
  await page.close();
}
async function benchmark() {
  const react = origin(process.env.REACT_PORT);
  const { token } = await fetch(blood + "/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "test", password: "password" }),
  }).then((r) => r.json());
  assert.ok(token);
  sessions.add(token);
  for (const client of [
    "blood",
    "react",
    ...Array(3).fill(["blood", "react", "react", "blood"]).flat(),
  ]) {
    await measure(client, client === "blood" ? blood : react, token);
  }
}
try {
  if (process.env.REACT_PORT) await benchmark();
  else {
    await playlistEditing();
    await selection();
    await queuePage();
    await journey();
    await compact();
    await library();
    await favorites();
    console.log("Desktop and touch journeys passed");
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  await Promise.allSettled(
    [...sessions].map((token) =>
      fetch(blood + "/api/auth/logout", {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
      }),
    ),
  );
}
