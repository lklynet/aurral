import assert from "node:assert/strict";
import { journey } from "./journey.mjs";
await journey(async ({ p, api, width, base, token, button, tap }) => {
  if (width < 740) return;
  const { tracks } = await api(
    "/library?kind=tracks&compact=true&pageSize=20&page=1&source=all",
    token,
  );
  const available = tracks.filter((t) => t.files.some((f) => f.available)).slice(0, 3);
  const streamPaths = available.map(
    (t) => "/library/stream/" + t.files.find((f) => f.available).albumId + "/" + t.id,
  );
  await api("/play-queue", token, "PUT", {
    streamPaths,
    current: 0,
    positionMs: 2000,
    device: "Web 1234abcd",
  });
  let effects = 0,
    pulses = 0;
  p.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (path === "/visuals.js") effects++;
    if (path === "/api/visualizer/pulse") pulses++;
  });
  const capture = async (name) => {
    if (process.env.CAPTURE)
      await p.screenshot({ path: process.env.CAPTURE + "/screen-" + name + ".png" });
  };
  const select = async (name) => {
    await tap(p, "Player layout");
    await tap(p, name);
  };
  await p.goto(base + "/library/tracks");
  await tap(p, "Play");
  await tap(p, "expand");
  await button(p, "Player layout").waitFor();
  await p.waitForFunction(() => document.fullscreenElement);
  await tap(p, "Player layout");
  await capture("layout");
  await tap(p, "Beat");
  await p.waitForFunction(() => localStorage.getItem("fullscreen-player:visualizer") === "beat");
  await p.waitForLoadState("networkidle");
  assert.equal(pulses, 1);
  assert.equal(effects, 0);
  await capture("beat");
  await button(p, "Player layout").waitFor({ state: "detached" });
  await capture("idle");
  await p.mouse.move(1010, 200);
  await select("MilkDrop");
  await button(p, "Next preset").waitFor();
  await p.waitForFunction(() => document.querySelector("#stage").width > 320);
  await capture("milk");
  assert.equal(effects, 1);
  await tap(p, "Next preset");
  await p.waitForFunction(() => localStorage.getItem("fullscreen-player:milkdrop-preset"));
  await select("Tabbed");
  await select("No visualizer");
  await p.locator("#stage").waitFor({ state: "hidden" });
  await tap(p, "Exit fullscreen");
  await p.waitForFunction(() => !document.fullscreenElement);
  await p.reload();
  await tap(p, "expand");
  await button(p, "Queue").waitFor();
  await p.locator("#stage").waitFor({ state: "hidden" });
  await select("Split");
  await select("Chill");
  await p.locator("#stage").waitFor();
  await tap(p, "Exit fullscreen");
  assert.equal(effects, 1);
});
console.log(
  "Fullscreen, idle, controls, Beat, lazy MilkDrop, preset switching and restored choices passed",
);
