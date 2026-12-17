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
import { api, aurralRows, getJson, has, ports, until } from "./eden.ts";

const songs = v.object({
  "subsonic-response": v.looseObject({
    searchResult3: v.looseObject({
      song: v.array(v.looseObject({ id: v.string(), title: v.string() })),
    }),
  }),
});

// Plays one Library track to the end, as a Subsonic client reports it.
async function play(
  user: { username: string; password: string },
  submission = true,
  query = "Radiohead",
) {
  const [song] = v.parse(
    songs,
    await subsonic(ports, user, "search3", [
      ["query", query],
      ["songCount", "1"],
    ]),
  )["subsonic-response"].searchResult3.song;
  assert.ok(song);
  const playedAt = Date.now();
  await subsonic(ports, user, "scrobble", [
    ["time", String(playedAt)],
    ["id", song.id],
    ["submission", String(submission)],
  ]);
  return { title: song.title, playedAt };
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

  const { title, playedAt } = await play(LISTENER);
  const submitted = v.object({
    listen_type: v.literal("single"),
    payload: v.tuple([
      v.object({
        listened_at: v.literal(Math.floor(playedAt / 1000)),
        track_metadata: v.object({ track_name: v.literal(title) }),
      }),
    ]),
  });
  await until("the play to reach ListenBrainz", async () => {
    const sent = v.parse(outsideRequests, await getJson(`${local(ports.outside)}/requests`));
    return sent.some(
      (request) =>
        request.host === "api.listenbrainz.org" &&
        request.path === "/1/submit-listens" &&
        v.is(submitted, JSON.parse(request.body)),
    );
  });
});

test.skipIf(!has("koito"))("Koito receives the admin's play", async () => {
  const { title, playedAt } = await play(LOGIN, true, "Airbag");
  const time = Math.floor(playedAt / 1000);
  const listens = v.object({
    items: v.array(v.object({ track: v.object({ title: v.string() }) })),
  });
  await until(
    "the play to reach Koito",
    async () => {
      const response = await getJson(
        `${local(ports.koito)}/apis/web/v1/listens?from=${time - 1}&to=${time + 1}&page=1&limit=10`,
      );
      return v.parse(listens, response).items.some(({ track }) => track.title === title);
    },
    45_000,
  );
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

for (const provider of ["navidrome", "jellyfin"] as const) {
  test.skipIf(!has(provider))(`Aurral imports plays from ${provider}`, async () => {
    const start = Date.now();
    await api.post(`/history-servers/${provider}/sync`);
    const status = await until(`${provider} history sync`, async () => {
      const { servers } = v.parse(
        v.object({
          servers: v.array(
            v.object({
              provider: v.string(),
              plays: v.number(),
              lastSyncedAt: v.nullable(v.number()),
              lastError: v.nullable(v.string()),
            }),
          ),
        }),
        await api.get("/history-servers"),
      );
      const server = servers.find((entry) => entry.provider === provider);
      return server?.lastSyncedAt && server.lastSyncedAt >= start ? server : null;
    });
    assert.equal(status.lastError, null);
    assert.ok(status.plays > 0, `No ${provider} plays were imported`);
  });
}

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
    const { playedAt } = await play(LOGIN);
    const calls = path.join(paths.aurralData, "plugin-data", "eden-fixture", "calls.jsonl");
    await until("the plugin to receive track.played", async () =>
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .some((line) =>
          v.is(
            v.object({ call: v.literal("event:track.played"), playedAt: v.literal(playedAt) }),
            JSON.parse(line),
          ),
        ),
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
  const artist = CATALOGUE_ARTISTS.find(([, name]) => name === "Radiohead");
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

test("a listener's Subsonic star reaches ListenBrainz as recording feedback", async () => {
  const [song] = v.parse(
    songs,
    await subsonic(ports, LISTENER, "search3", [
      ["query", "Idioteque"],
      ["songCount", "1"],
    ]),
  )["subsonic-response"].searchResult3.song;
  assert.ok(song);
  const track = aurralRows(
    "SELECT mbid FROM library_tracks WHERE title=? AND artist_name='Radiohead'",
    song.title,
  )[0];
  assert.ok(track?.mbid);
  await subsonic(ports, LISTENER, "star", [["id", song.id]]);
  try {
    await until("the star to reach ListenBrainz", async () => {
      const sent = v.parse(outsideRequests, await getJson(`${local(ports.outside)}/requests`));
      return sent.some(
        (req) =>
          req.host === "api.listenbrainz.org" &&
          req.path === "/1/feedback/recording-feedback" &&
          v.is(
            v.object({ recording_mbid: v.literal(String(track.mbid)), score: v.literal(1) }),
            JSON.parse(req.body),
          ),
      );
    });
  } finally {
    await subsonic(ports, LISTENER, "unstar", [["id", song.id]]);
  }
});

test("a linked listener exports a private playlist to ListenBrainz", async () => {
  const listener = new AurralApi(ports);
  await listener.login(LISTENER);
  const track = aurralRows(
    "SELECT id AS libraryTrackId, artist_name AS artistName, title AS trackName, mbid AS trackMbid FROM library_tracks WHERE artist_name='Radiohead' AND title='Idioteque'",
  )[0];
  assert.ok(track?.trackMbid);
  const { playlistId } = v.parse(
    v.object({ playlistId: v.string() }),
    await listener.post("/playlists/static-playlists", { name: "Eden export", tracks: [track] }),
  );
  const url = `/playlists/static-playlists/${playlistId}`;
  try {
    await until("the playlist to contain the saved song", async () => {
      const { staticPlaylists } = v.parse(
        v.object({
          staticPlaylists: v.array(v.object({ id: v.string(), trackCount: v.number() })),
        }),
        await listener.get("/playlists/status"),
      );
      return staticPlaylists.some((entry) => entry.id === playlistId && entry.trackCount === 1);
    });
    const result = await listener.post(`${url}/publish-listenbrainz`);
    assert.ok(v.is(v.object({ exportedCount: v.literal(1), skippedCount: v.literal(0) }), result));
    const sent = v.parse(outsideRequests, await getJson(`${local(ports.outside)}/requests`));
    const request = sent.find(
      (req) => req.host === "api.listenbrainz.org" && req.path === "/1/playlist/create",
    );
    assert.ok(request);
    const { playlist } = v.parse(
      v.object({
        playlist: v.object({
          extension: v.object({
            "https://musicbrainz.org/doc/jspf#playlist": v.object({ public: v.boolean() }),
          }),
          track: v.tuple([v.object({ identifier: v.tuple([v.string()]) })]),
        }),
      }),
      JSON.parse(request.body),
    );
    assert.equal(playlist.extension["https://musicbrainz.org/doc/jspf#playlist"].public, false);
    assert.equal(
      playlist.track[0].identifier[0],
      `https://musicbrainz.org/recording/${track.trackMbid}`,
    );
  } finally {
    await listener.request("DELETE", url);
  }
});

test("a public ListenBrainz username adds weekly mixes and a music neighbor without sharing plays", async () => {
  const account = "/users/me/listening-history";
  const shelf = "/discover/playlists/listenbrainz";
  const neighbor = "/discover/music-neighbor";
  const original = v.parse(
    v.object({ listenbrainz: v.nullable(v.string()) }),
    await api.get(account),
  );
  try {
    await api.request("PATCH", account, { listenbrainz: "river" });
    const { playlists } = v.parse(
      v.object({ playlists: v.array(v.object({ id: v.string(), name: v.string() })) }),
      await api.get(shelf),
    );
    assert.deepEqual(
      playlists.map((item) => item.name),
      ["Weekly Exploration", "Weekly Jams"],
    );
    const playlist = playlists[0];
    assert.ok(playlist);
    const { tracks } = v.parse(
      v.object({ tracks: v.array(v.object({ trackName: v.string() })) }),
      await api.get(shelf + "/" + playlist.id),
    );
    assert.equal(tracks.length, 30);
    const data = v.parse(
      v.object({
        neighbor: v.object({
          username: v.literal("juniper"),
          tracks: v.array(v.object({ trackName: v.string() })),
        }),
      }),
      await api.get(neighbor),
    );
    assert.ok(data.neighbor.tracks.length);
    assert.partialDeepStrictEqual(await api.get("/scrobbling/status"), {
      listenbrainz: { connected: false },
    });
  } finally {
    await api.request("PATCH", account, original);
  }
  assert.deepEqual(await api.get(shelf), { playlists: [] });
  assert.deepEqual(await api.get(neighbor), { neighbor: null });
});
