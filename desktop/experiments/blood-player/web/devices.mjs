import assert from "node:assert/strict";
import { journey } from "./journey.mjs";
const audio = (page, status, path) =>
  page.waitForFunction(
    ([playing, src]) => {
      const a = document.querySelector("audio");
      return a && a.src.includes(src) && a.paused !== playing;
    },
    [status, path],
  );
const track = (page, title, playing) =>
  page.waitForFunction(
    ([title, playing]) => {
      const session = globalThis.navigator.mediaSession;
      return (
        session.metadata?.title === title &&
        session.playbackState === (playing ? "playing" : "paused")
      );
    },
    [title, playing],
  );
await journey(async ({ p, width, base, api, token, button, tap }) => {
  const { tracks } = await api(
    "/library?kind=tracks&compact=true&pageSize=20&page=1&source=all",
    token,
  );
  const first = tracks.filter((t) => t.files.some((f) => f.available)).slice(0, 4);
  const paths = first.map(
    (t) => "/library/stream/" + t.files.find((f) => f.available).albumId + "/" + t.id,
  );
  await api("/play-queue", token, "PUT", {
    streamPaths: paths,
    current: 0,
    positionMs: 2000,
    device: "Web 1234abcd",
  });
  const other = await p
    .context()
    .browser()
    .newPage({ viewport: { width: 1280, height: 820 }, serviceWorkers: "block" });
  other.setDefaultTimeout(10000);
  const writes = [];
  if (process.env.TRACE)
    for (const [i, page] of [p, other].entries()) {
      page.on("pageerror", (e) => console.log(i, e.message.slice(0, 150)));
      page.on("websocket", (socket) => {
        for (const dir of ["framereceived", "framesent"])
          socket.on(dir, ({ payload }) => {
            const e = JSON.parse(payload);
            if (e.type?.startsWith("player_"))
              console.log(
                i,
                dir,
                e.type,
                e.command?.type ?? "",
                e.devices?.map((p) => [p.name, p.hasQueue]) ?? e.state?.currentTrack?.title ?? "",
                e.ok ?? "",
              );
          });
      });
    }
  p.on("request", (r) => {
    if (r.url().endsWith("/api/play-queue") && r.method() !== "GET") writes.push(r.method());
  });
  await other.addInitScript((key) => sessionStorage.setItem("eden", key), token);
  await p.goto(base + "/library/tracks");
  await track(p, first[0].title, false);
  await other.goto(base + "/library/tracks");
  await track(other, first[0].title, false);
  const menu = async (name) => {
    if (width < 740 && !(await button(p, name).count())) await tap(p, "Now playing");
    await tap(p, name);
  };
  const choice = p.getByRole("button", { name: /^Move playback to / }).first();
  await menu("Devices");
  await choice.waitFor();
  const peer = (await choice.getAttribute("aria-label")).slice("Move playback to ".length);
  const active = "Controlling " + peer;
  if (process.env.TRACE) {
    await p.screenshot({ path: process.env.CAPTURE + "/devices-" + width + ".png" });
    console.log(
      await p.locator("#access button").evaluateAll((bs) => bs.slice(-14).map((b) => b.ariaLabel)),
    );
  }
  await button(p, "Move playback to " + peer).waitFor();
  if (process.env.CAPTURE)
    await p.screenshot({ path: process.env.CAPTURE + "/devices-" + width + ".png" });
  await tap(p, peer);
  await button(p, active).waitFor();
  await tap(p, "Play");
  await audio(other, true, paths[0]);
  await track(p, first[0].title, true);
  await tap(p, width > 740 ? "next" : "Next track");
  await audio(other, true, paths[1]);
  await track(p, first[1].title, true);
  await tap(p, "Pause");
  await audio(other, false, paths[1]);
  await track(p, first[1].title, false);
  assert.equal(await p.evaluate(() => document.querySelector("audio").paused), true);
  assert.deepEqual(writes, []);
  await menu(active);
  await tap(p, "Stop controlling");
  await track(p, first[0].title, false);
  assert.equal(await p.evaluate(() => document.querySelector("audio").paused), true);
  await menu("Devices");
  if (process.env.TRACE)
    await p.screenshot({ path: process.env.CAPTURE + "/before-move-" + width + ".png" });
  await tap(p, "Move playback to " + peer);
  if (process.env.TRACE)
    await p.screenshot({ path: process.env.CAPTURE + "/after-move-" + width + ".png" });
  await track(other, first[0].title, false);
  await button(p, active).waitFor();
  await tap(p, "Play");
  await audio(other, true, paths[0]);
  await track(p, first[0].title, true);
  await menu(active);
  await tap(p, "This device");
  await audio(other, false, paths[0]);
  await audio(p, true, paths[0]);
  await track(p, first[0].title, true);
  await button(p, "Devices").waitFor();
  await menu("Devices");
  await tap(p, peer);
  await audio(p, false, paths[0]);
  await button(p, active).waitFor();
  await other.close();
  await button(p, active).waitFor({ state: "detached" });
  await track(p, first[0].title, false);
});
console.log(
  "Live remote control, queue isolation, outgoing transfer, pull and disconnect passed at both widths",
);
