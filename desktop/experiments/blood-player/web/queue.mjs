import assert from "node:assert/strict";
import { journey } from "./journey.mjs";

const ready = (p, id, position) =>
  p.waitForFunction(
    ([id, position]) => {
      const [header, ...tracks] = globalThis.sessionStorage.getItem("queue")?.split("\n") || [];
      if (!header) return false;
      const fields = header.split("\t");
      return (
        tracks[Number(fields[0])]?.split("\t")[0] === String(id) && Number(fields[2]) === position
      );
    },
    [id, position],
  );
const writes = (p) =>
  p.waitForResponse((r) => r.url().endsWith("/api/play-queue") && r.request().method() === "PUT");
await journey(async ({ p, width, base, token, button, tap, api }) => {
  const { tracks } = await api(
    "/library?kind=tracks&compact=true&pageSize=20&page=1&source=all",
    token,
  );
  const first = tracks.filter((t) => t.files.some((f) => f.available)).slice(0, 3);
  const streamPaths = first.map(
    (t) => "/library/stream/" + t.files.find((f) => f.available).albumId + "/" + t.id,
  );
  const incoming = await api("/play-queue", token, "PUT", {
    streamPaths,
    current: 1,
    positionMs: 5000,
    device: "Mac 1234abcd",
  });
  const calls = [];
  p.on("request", (r) => {
    if (r.url().endsWith("/api/play-queue") && r.method() !== "GET") calls.push(r.method());
  });
  await p.goto(base + "/library/tracks");
  await ready(p, first[1].id, 5000);
  assert.equal(await p.evaluate(() => document.querySelector("audio").paused), true);
  assert.deepEqual(calls, []);
  const other = await p
    .context()
    .browser()
    .newPage({ viewport: p.viewportSize(), hasTouch: width < 740, serviceWorkers: "block" });
  await other.addInitScript((key) => sessionStorage.setItem("eden", key), token);
  await other.goto(base + "/library/tracks");
  await ready(other, first[1].id, 5000);
  const put = writes(other);
  await tap(other, width > 740 ? "next" : "Next");
  assert.ok((await put).ok());
  await other.waitForFunction(() => !document.querySelector("audio").paused);
  const saved = (await api("/play-queue", token)).queue;
  assert.ok(saved.changed > incoming.changed);
  assert.equal(saved.currentIndex, 2);
  assert.equal(saved.tracks[2].libraryTrackId, first[2].id);
  if (width > 740) {
    await tap(p, "Devices");
    await tap(p, "Pick up from Web");
    await p.waitForFunction(
      (path) => document.querySelector("audio").src.includes(path),
      streamPaths[2],
    );
    await p.waitForFunction(() => !document.querySelector("audio").paused);
    await other.close();
    const clear = p.waitForResponse(
      (r) => r.url().endsWith("/api/play-queue") && r.request().method() === "DELETE",
    );
    await tap(p, "Stop and clear queue");
    assert.equal((await clear).status(), 204);
    assert.equal((await api("/play-queue", token)).queue, null);
    const restore = writes(p);
    await tap(p, "Undo queue clear");
    assert.ok((await restore).ok());
    await p.waitForFunction(() => !document.querySelector("audio").paused);
    assert.equal((await api("/play-queue", token)).queue.currentIndex, 2);
  } else {
    await other.close();
    const validated = p.waitForResponse((r) => r.url().endsWith("/api/play-queue/resolve"));
    await p.reload();
    assert.ok((await validated).ok());
    await ready(p, first[1].id, 5000);
    assert.equal(await p.evaluate(() => document.querySelector("audio").paused), true);
    assert.deepEqual(calls, []);
  }
  if (!other.isClosed()) await other.close();
  await button(p, "Account").waitFor();
});
console.log("Server resume, local identity resolution and pickup across windows passed");
