import assert from "node:assert/strict";
import { journey } from "./journey.mjs";
await journey(async ({ p, base, token, api, width, button }) => {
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
  await p.addInitScript(() => {
    const session = globalThis.navigator.mediaSession;
    const handlers = new Map();
    const attach = session.setActionHandler.bind(session);
    session.setActionHandler = (key, h) => {
      handlers.set(key, h);
      attach(key, h);
    };
    globalThis.press = (key, info) => handlers.get(key)(info);
  });
  const action = (key, detail = {}) =>
    p.evaluate(([k, d]) => globalThis.press(k, d), [key, detail]);
  const state = (status, title) =>
    p.waitForFunction(
      ([status, title]) => {
        const session = globalThis.navigator.mediaSession;
        return session.playbackState === status && (session.metadata?.title || "") === title;
      },
      [status, title],
    );
  const position = (target) =>
    p.waitForFunction(
      (t) => Number(globalThis.sessionStorage.getItem("queue")?.split("\t")[2]) === t,
      target,
    );
  await p.goto(base + "/library/tracks");
  await state("paused", available[0].title);
  await action("seekto", { seekTime: 8 });
  await position(8000);
  await action("seekbackward");
  await position(0);
  await action("play");
  await state("playing", available[0].title);
  await p.waitForFunction(
    () =>
      !document.querySelector("audio").paused && document.querySelector("audio").currentTime > 0,
  );
  await action("pause");
  await action("pause");
  await state("paused", available[0].title);
  await action("nexttrack");
  await state("playing", available[1].title);
  await action("pause");
  await state("paused", available[1].title);
  await action("seekforward", { seekOffset: 10 });
  await p.waitForFunction(() => document.querySelector("audio").currentTime >= 9.9);
  await action("previoustrack");
  await state("paused", available[1].title);
  await position(0);
  await action("previoustrack");
  await state("playing", available[0].title);
  await p.keyboard.press("m");
  await p.waitForFunction(() => document.querySelector("audio").volume === 0);
  await p.keyboard.press("m");
  await p.waitForFunction(() => document.querySelector("audio").volume > 0);
  if (width === 1280) {
    await p.keyboard.press("l");
    await button(p, "Lyrics").waitFor();
    await p.keyboard.press("l");
  }
  await p.keyboard.press("MediaPlayPause");
  await state("paused", available[0].title);
  await action("stop");
  await state("none", "");
  assert.ok(await p.evaluate(() => globalThis.navigator.mediaSession.metadata === null));
  await button(p, "Undo queue clear").waitFor();
});
console.log("System transport, Media Session metadata, keys, seek and Stop passed");
