import assert from "node:assert/strict";
import { journey } from "./journey.mjs";
await journey(async ({ p, api, width, base, token, button, tap }) => {
  const { tracks } = await api(
    "/library?kind=tracks&compact=true&pageSize=20&page=1&source=all",
    token,
  );
  const first = tracks.filter((t) => t.files.some((f) => f.available)).slice(0, 2);
  const paths = first.map(
    (t) => "/library/stream/" + t.files.find((f) => f.available).albumId + "/" + t.id,
  );
  await api("/play-queue", token, "PUT", {
    streamPaths: paths,
    current: 0,
    positionMs: 0,
    device: "Web 1234abcd",
  });
  let plans = 0;
  await p.route("**/api/library/stream/**", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("smartRepeat") !== "1") return route.continue();
    plans++;
    return route.fulfill({
      json: {
        plan: {
          overlap: 0,
          beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4],
          jumps: [{ exit: 3.5, enter: 1, score: 1 }],
        },
      },
    });
  });
  await p.addInitScript(() => {
    globalThis.starts = [];
    const old = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      globalThis.starts.push(args[1]);
      return old.apply(this, args);
    };
  });
  await p.goto(base + "/library/tracks");
  if (width < 740) await tap(p, "Now playing");
  await tap(p, "Repeat off");
  await tap(p, "Repeat all");
  await tap(p, "Repeat one");
  await button(p, "Smart repeat").waitFor();
  await tap(p, "Play");
  await p.waitForFunction(() => globalThis.starts.includes(1));
  assert.equal(plans, 1);
  if (width >= 740) {
    await tap(p, "expand");
    await tap(p, "Player layout");
    await tap(p, "Orbit");
    await p.waitForFunction(
      () =>
        document.querySelector("#stage").width > 320 &&
        document.querySelectorAll("canvas").length >= 7,
    );
    await tap(p, "Exit fullscreen");
  }
  await tap(p, "Smart repeat");
  await button(p, "Repeat off").waitFor();
  await p.waitForFunction(
    () =>
      !document.querySelector("audio").paused && document.querySelector("audio").currentTime > 0,
  );
  await tap(p, "Pause");
  await p.waitForFunction(() => document.querySelector("audio").paused);
  if (width < 740) {
    await p.mouse.move(192, 720);
    await p.mouse.wheel(0, 490);
    await tap(p, "Autoplay similar music when the queue ends");
  } else {
    await tap(p, "Up next");
    await tap(p, "Autoplay similar music when the queue ends");
  }
  await p.waitForFunction(() => localStorage.getItem("aurral.player.autoplay") === "false");
  await p.reload();
  await button(p, "Play").waitFor();
  if (width < 740) {
    await tap(p, "Now playing");
    await p.mouse.move(192, 720);
    await p.mouse.wheel(0, 490);
  } else await tap(p, "Up next");
  await tap(p, "Autoplay similar music when the queue ends");
  await p.waitForFunction(() => localStorage.getItem("aurral.player.autoplay") === "true");
});
console.log("Real FLAC with controlled repeat graph, restore and Autoplay preferences passed");
