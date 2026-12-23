// Browser-only visual evidence. Hold both clients at the same route, viewport and Eden account.
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(new URL("../../../../package.json", import.meta.url))(
  "playwright",
);
const out = fileURLToPath(new URL("../../../../.scratch/blood-comparison/", import.meta.url));
await mkdir(out, { recursive: true });
function local(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw Error("Set EDEN_PORT and REACT_PORT to disposable Eden proxy ports");
  return "http://127.0.0.1:" + n;
}
const blood = local(process.env.EDEN_PORT);
const react = local(process.env.REACT_PORT);
const { token } = await fetch(blood + "/api/auth/login", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ username: "test", password: "password" }),
}).then((r) => r.json());
if (!token) throw Error("Eden sign-in failed");
const browser = await chromium.launch({ args: ["--disable-gpu", "--mute-audio"] });
async function client(base, width) {
  const p = await browser.newPage({
    viewport: { width, height: 820 },
    hasTouch: width < 740,
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  p.setDefaultTimeout(12000);
  // A previous session's saved position changes the starting player on both clients.
  await p.route("**/api/play-queue", (route) =>
    route.fulfill({ json: { queue: null, changed: 1 } }),
  );
  await p.addInitScript(
    ({ key, wasm }) => {
      if (wasm) globalThis.sessionStorage.setItem("eden", key);
      else globalThis.localStorage.setItem("auth_token", key);
    },
    { key: token, wasm: base === blood },
  );
  return p;
}
async function play(p, wasm, width) {
  if (wasm && width < 740) await p.touchscreen.tap(112, 330);
  else {
    const selector = wasm ? '#access button[aria-label="play"]' : ".native-library-track__play";
    await p
      .locator(selector)
      .nth(1)
      .evaluate((el) => el.click());
  }
  await p.waitForFunction(() => globalThis.document.querySelector("audio")?.currentTime > 0);
  if (width < 740) {
    await p.touchscreen.tap(110, 735);
    if (wasm) await p.getByRole("button", { name: "Close now playing" }).waitFor();
    else {
      await p.locator(".now-playing-backdrop.is-open").waitFor();
      await p
        .locator(".now-playing__art img")
        .first()
        .evaluate((img) => img.decode());
    }
    await p.waitForLoadState("networkidle");
    await p.screenshot({
      path: out + (wasm ? "blood" : "shipping") + "-390-player.png",
      animations: "disabled",
    });
    await p.touchscreen.tap(25, 34);
  }
}
async function capture(p, base, width, name) {
  const wasm = base === blood;
  const paths = { discover: "/", playlists: "/playlists", flows: "/flows" };
  const path = paths[name] || "/library/" + name;
  const limited = [];
  const check = (r) => {
    if (r.status() === 429) limited.push(r.headers()["retry-after"]);
  };
  p.on("response", check);
  await p.goto(base + path);
  await p.waitForLoadState("networkidle");
  if (limited.length) throw Error("Eden rate limit. Retry after " + limited[0] + " seconds");
  const dismiss = p.getByRole("button", { name: /dismiss|close notification/i }).first();
  if (await dismiss.isVisible()) await dismiss.click();
  if (name === "tracks") await play(p, wasm, width);
  await p.evaluate(async () => {
    await globalThis.document.fonts.ready;
  });
  await p.waitForLoadState("networkidle");
  p.off("response", check);
  if (limited.length) throw Error("Eden rate limit. Retry after " + limited[0] + " seconds");
  return p.screenshot({
    path: out + (wasm ? "blood" : "shipping") + "-" + width + "-" + name + ".png",
    animations: "disabled",
  });
}
async function playerScreens(pages, reader) {
  const steps = [
    ["now", 1212, 32],
    ["queue", 1017, 84],
    ["lyrics", 1077, 84],
    ["friends", 1151, 84],
    ["fullscreen", 1250, 788],
  ];
  for (const [name, x, y] of steps) {
    const shots = await Promise.all(
      pages.map(async (p, i) => {
        if (name === "fullscreen") {
          await p.mouse.click(1250, 84);
          if (i) await p.getByRole("button", { name: "Close panel" }).waitFor({ state: "hidden" });
          else await p.locator(".player-rail.is-open").waitFor({ state: "hidden" });
        }
        await p.mouse.click(x, y);
        if (!i && name === "now") {
          for (const selector of [".player-now__art img", ".player-now__artist-banner img"]) {
            await p
              .locator(selector)
              .first()
              .evaluate((img) => img.decode());
          }
        }
        if (i && name === "now") await p.getByRole("button", { name: "Expand lyrics" }).waitFor();
        if (!i && name === "fullscreen") await p.locator(".fullscreen-player__lyric-now").waitFor();
        await p.mouse.move(0, 0);
        await p.waitForLoadState("networkidle");
        await p.evaluate(
          () =>
            new Promise((resolve) =>
              globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve)),
            ),
        );
        return p.screenshot({
          path: out + (i ? "blood" : "shipping") + "-1280-" + name + ".png",
          animations: "disabled",
        });
      }),
    );
    console.log(JSON.stringify({ width: 1280, name, ...(await compare(reader, shots)) }));
  }
}
async function compare(p, inputs) {
  return p.evaluate(
    async (sources) => {
      const data = await Promise.all(
        sources.map(async (url) => {
          const image = await globalThis.createImageBitmap(await (await fetch(url)).blob());
          const ctx = new globalThis.OffscreenCanvas(image.width, image.height).getContext("2d");
          ctx.drawImage(image, 0, 0);
          return ctx.getImageData(0, 0, image.width, image.height).data;
        }),
      );
      const [a, b] = data;
      let changed = 0;
      let maxDelta = 0;
      let over16 = 0;
      let totalDelta = 0;
      for (let i = 0; i < a.length; i += 4) {
        const delta = Math.max(
          Math.abs(a[i] - b[i]),
          Math.abs(a[i + 1] - b[i + 1]),
          Math.abs(a[i + 2] - b[i + 2]),
        );
        if (delta > 0) changed++;
        if (delta > 16) over16++;
        totalDelta += delta;
        maxDelta = Math.max(maxDelta, delta);
      }
      return {
        changed,
        total: a.length / 4,
        maxDelta,
        over16,
        meanMaxDelta: Number(((totalDelta * 4) / a.length).toFixed(2)),
      };
    },
    inputs.map((bytes) => "data:image/png;base64," + bytes.toString("base64")),
  );
}
try {
  const reader = await browser.newPage();
  for (const width of [1280, 390]) {
    const pages = await Promise.all([react, blood].map((base) => client(base, width)));
    for (const name of [
      "tracks",
      "overview",
      "albums",
      "artists",
      "genres",
      "discover",
      "playlists",
      "flows",
    ]) {
      const shots = await Promise.all(
        pages.map((p, i) => capture(p, [react, blood][i], width, name)),
      );
      console.log(JSON.stringify({ width, name, ...(await compare(reader, shots)) }));
      if (width === 1280 && name === "tracks") await playerScreens(pages, reader);
      if (width === 390 && name === "tracks") {
        const player = await Promise.all(
          ["shipping", "blood"].map((app) => readFile(out + app + "-390-player.png")),
        );
        console.log(JSON.stringify({ width, name: "player", ...(await compare(reader, player)) }));
      }
    }
    for (const page of pages) await page.close();
  }
} finally {
  await browser.close();
  await fetch(blood + "/api/auth/logout", {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
  });
}
