import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import * as v from "valibot";
import { test } from "vite-plus/test";
import { AurralApi } from "../aurral.ts";
import { CATALOGUE_ARTISTS } from "../catalogue/artists.ts";
import { subsonic } from "../seed.ts";
import { local } from "../services/service.ts";
import { LISTENER, LOGIN, paths } from "../state.ts";
import { api, getJson, has, ports, until } from "./eden.ts";

const songs = v.object({
  "subsonic-response": v.looseObject({
    searchResult3: v.looseObject({ song: v.array(v.looseObject({ id: v.string() })) }),
  }),
});

// Plays one Library track to the end, as a Subsonic client reports it.
async function play(user: { username: string; password: string }, submission = true) {
  const [song] = v.parse(
    songs,
    await subsonic(ports, user, "search3", [
      ["query", "Radiohead"],
      ["songCount", "1"],
    ]),
  )["subsonic-response"].searchResult3.song;
  assert.ok(song);
  await subsonic(ports, user, "scrobble", [
    ["id", song.id],
    ["submission", String(submission)],
  ]);
}

const outsideRequests = v.array(v.object({ host: v.string(), path: v.string(), body: v.string() }));

test("a linked listener's play reaches ListenBrainz", async () => {
  const listener = new AurralApi(ports);
  await listener.login(LISTENER);
  const status = v.parse(
    v.looseObject({ listenbrainz: v.looseObject({ connected: v.boolean() }) }),
    await listener.get("/scrobbling/status"),
  );
  assert.equal(status.listenbrainz.connected, true);

  await play(LISTENER);
  await until("the play to reach ListenBrainz", async () => {
    const sent = v.parse(outsideRequests, await getJson(`${local(ports.outside)}/requests`));
    return sent.some((request) => request.path.startsWith("/1/submit-listens"));
  });
});

test("a linked account's now playing reaches a custom ListenBrainz server", async () => {
  const submissions: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const path = new URL(request.url ?? "/", "http://listenbrainz.local").pathname;
      const authed = request.headers.authorization === "Token eden-custom";
      const validToken = path === "/1/validate-token" && authed;
      const submission = path === "/1/submit-listens" && authed;
      response.writeHead(validToken || submission ? 200 : 404, {
        "content-type": "application/json",
      });
      if (submission) submissions.push(body);
      response.end(validToken ? JSON.stringify({ valid: true, user_name: "custom-eden" }) : "{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const admin = new AurralApi(ports);
  try {
    await admin.login(LOGIN);
    await admin.put("/scrobbling/listenbrainz/link", { url: baseUrl, token: "eden-custom" });
    const status = v.parse(
      v.looseObject({ listenbrainz: v.looseObject({ baseUrl: v.string() }) }),
      await admin.get("/scrobbling/status"),
    );
    assert.equal(status.listenbrainz.baseUrl, baseUrl);

    await play(LOGIN, false);
    await until("now playing to reach the custom ListenBrainz server", async () =>
      submissions.some((body) => body.includes('"listen_type":"playing_now"')),
    );
  } finally {
    await admin.request("DELETE", "/scrobbling/listenbrainz/link").catch(() => null);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test.skipIf(!has("navidrome", "jellyfin"))("both media servers are history servers", async () => {
  const { servers } = v.parse(
    v.object({ servers: v.array(v.looseObject({ provider: v.string() })) }),
    await api.get("/history-servers"),
  );
  const providers = servers.map((server) => server.provider);
  assert.ok(providers.includes("navidrome"));
  assert.ok(providers.includes("jellyfin"));
});

test.skipIf(!has("plugins"))(
  "the fixture plugin returns links for a Library artist and hears about a play",
  async () => {
    assert.deepEqual(await api.post("/plugins/eden-fixture/test"), { message: "Hello from Eden" });
    const artist = CATALOGUE_ARTISTS.find(([, name]) => name === "Radiohead");
    assert.ok(artist);
    const [artistId, name] = artist;
    assert.deepEqual(await api.post("/plugins/eden-fixture/actions/artist", { artistId }), {
      message: name,
      artistMbid: artistId,
      links: [{ title: name, url: `https://eden.test/artists/${artistId}` }],
    });
    await play(LOGIN);
    const calls = path.join(paths.aurralData, "plugin-data", "eden-fixture", "calls.jsonl");
    await until("the plugin to receive track.played", async () =>
      readFileSync(calls, "utf8").includes('"call":"event:track.played"'),
    );
  },
);

const session = v.looseObject({
  user: v.looseObject({ username: v.string(), role: v.string() }),
});

// Picks Ada at the provider as a browser would, and returns where Aurral sends the
// browser after the callback, with the cookie the browser holds.
async function signInAtProvider(query = "") {
  const started = await fetch(`${api.base}/api/auth/oidc/login${query}`, { redirect: "manual" });
  const cookie = started.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .join("; ");
  const approve = new URL(started.headers.get("location") ?? "");
  approve.pathname = "/approve";
  approve.searchParams.set("person", "ada");
  const approved = await fetch(approve, { redirect: "manual" });
  // The provider sends the browser to the app's address. The backend answers there too.
  const callback = new URL(approved.headers.get("location") ?? "");
  callback.port = String(ports.aurralApi);
  const finished = await fetch(callback, { redirect: "manual", headers: { cookie } });
  return { location: finished.headers.get("location") ?? "", cookie };
}

const exchangeSsoCode = async (location: string, body: object, headers: HeadersInit = {}) => {
  const code = new URLSearchParams(location.split("#")[1]).get("code");
  const exchanged = await fetch(`${api.base}/api/auth/oidc/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ code, ...body }),
  });
  return v.parse(v.looseObject({ token: v.string() }), await exchanged.json()).token;
};

const signedInPerson = async (token: string) =>
  v.parse(
    session,
    await getJson(`${api.base}/api/auth/me`, { headers: { authorization: `Bearer ${token}` } }),
  ).user;

test.skipIf(!has("sso"))("single sign-on and a proxy header both sign a person in", async () => {
  const { location, cookie } = await signInAtProvider();
  assert.match(location, /^\/sso\/complete#code=/);
  const ada = await signedInPerson(await exchangeSsoCode(location, {}, { cookie }));
  assert.deepEqual([ada.username, ada.role], ["ada", "admin"]);

  const grace = v.parse(
    session,
    await getJson(`${api.base}/api/auth/me`, {
      headers: { "remote-user": "grace", "remote-groups": "listeners" },
    }),
  ).user;
  assert.deepEqual([grace.username, grace.role], ["grace", "user"]);
});

test.skipIf(!has("sso"))(
  "an app finishes single sign-on at its own address and signs in with its verifier",
  async () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const { location } = await signInAtProvider(
      `?app_redirect=${encodeURIComponent("aurralpocket://sso")}&code_challenge=${challenge}`,
    );
    assert.match(location, /^aurralpocket:\/\/sso#code=/);
    const ada = await signedInPerson(await exchangeSsoCode(location, { code_verifier: verifier }));
    assert.deepEqual([ada.username, ada.role], ["ada", "admin"]);
  },
);

test("Shows finds the same tour date as the artist page after choosing a location", async () => {
  const listener = new AurralApi(ports);
  await listener.login(LISTENER);
  const artist = CATALOGUE_ARTISTS.find(([, name]) => name === "The Beatles");
  assert.ok(artist);
  const tour = v.object({ shows: v.array(v.object({ url: v.string(), near: v.boolean() })) });
  const dates = async () => v.parse(tour, await listener.get(`/artists/${artist[0]}/shows`)).shows;
  const before = await dates();
  assert.ok(before.length && before.every((show) => !show.near));
  await listener.put("/discover/nearby-shows/location", { mode: "zip", zip: "97201" });
  try {
    const [nearest] = await dates();
    assert.ok(nearest?.near);
    const nearby = v.parse(
      v.object({ shows: v.array(v.object({ url: v.string() })) }),
      await listener.get("/discover/nearby-shows"),
    );
    assert.ok(nearby.shows.some((show) => show.url === nearest.url));
  } finally {
    await listener.put("/discover/nearby-shows/location", { mode: "none" });
  }
});
