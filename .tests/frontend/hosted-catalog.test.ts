import { hostedCatalogScenarios, hostedLocationScenario } from "../perf/scenarios.ts";
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { serveCatalog } from "../../hosted/metadataProvider.ts";

const id = "a74b1b7f-71a5-4011-9441-d0b5e4122711";
const clip = "https://audio-ssl.itunes.apple.com/itunes-assets/airbag.m4a";
const song = {
  artistName: "Radiohead",
  trackName: "Airbag",
  trackTimeMillis: 282000,
  previewUrl: clip,
};
const serve = (path: string, method = "GET", allow = true) =>
  serveCatalog(
    new Request("https://music.aurral.org/catalog/" + path, {
      method,
      headers: {
        "CF-Connecting-IP": "192.0.2.1",
        Cookie: "aurral_channel=nightly",
        Authorization: "Bearer private",
      },
    }),
    {
      limit: async ({ key }) => {
        assert.equal(key, "192.0.2.1");
        return { success: allow };
      },
    },
  );

afterEach(() => vi.unstubAllGlobals());

test("the hosted catalog rebuilds allowlisted public URLs and drops browser and origin credentials", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    assert.equal(headers.has("cookie"), false);
    assert.equal(headers.has("authorization"), false);
    if (new URL(input).hostname === "api.deezer.com")
      assert.equal(headers.has("user-agent"), false);
    else assert.match(headers.get("user-agent") ?? "", /^Aurral\/\d+\.\d+\.\d+/);
    assert.equal(init.redirect, "manual");
    seen.push(input);
    return Response.json(
      {
        results: [song],
        data: [
          {
            id: 7,
            title: "Airbag",
            artist: { name: "Radiohead" },
            preview: "https://cdnt-preview.dzcdn.net/7.mp3",
          },
        ],
      },
      { headers: { "Set-Cookie": "should=not-pass" } },
    );
  });
  for (const { path, origin } of hostedCatalogScenarios) {
    const response = await serve(path);
    assert.equal(response.status, path.startsWith("preview?") ? 302 : 200, path);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.deepEqual(seen.splice(0), [new URL(origin, "https://data.aurral.org/v1/").href], path);
  }
});

test("the catalog rejects redirects from upstream services", async () => {
  const fetch = vi.fn(async () => Response.redirect("https://example.com/"));
  vi.stubGlobal("fetch", fetch);
  for (const path of ["editorial", "preview?artist=Radiohead&track=Airbag"]) {
    const response = await serve(path);
    assert.equal(response.status, 502);
    assert.equal(response.headers.get("location"), null);
  }
  assert.equal(fetch.mock.calls.length, 2);
});

test("the catalog never forwards writes, unknown paths, invalid editions or throttled requests", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  for (const path of [
    "artist/mine",
    "editorial/rock/1?v=0123456789abcdef0",
    "community/private",
    "library",
    "search?q=",
    "genre/rock%2fextra",
    "charts/zz/songs",
    "charts/gb/artists",
    "chart-ids?keys=deezer-artist:1",
    "chart-ids?keys=" + Array(52).fill("apple-artist:1").join(","),
    "shows?artist=not-an-id",
    "shows?lat=30.1&lon=-97",
    "shows?lat=40",
    "shows?lat=&lon=0",
    "shows?lat=0&lon=181",
    "preview?artist=x",
    "preview?artist=x&track=y&durationMs=-1",
    "preview?artist=x&track=y&durationMs=bad",
    "https://example.com",
    `album/${id}/file`,
  ]) {
    assert.equal((await serve(path)).status, 404, path);
  }
  assert.equal((await serve("playlists", "POST")).status, 405);
  assert.equal((await serve("playlists", "GET", false)).status, 429);
  assert.equal(fetch.mock.calls.length, 0);
});

test("location lookups stay private and use the edge location only on request", async () => {
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    assert.equal(input, hostedLocationScenario.origin);
    assert.equal(new Headers(init.headers).has("cookie"), false);
    return Response.json({
      places: [{ "place name": "Austin", latitude: "30.15", longitude: "-97.12" }],
    });
  });
  vi.stubGlobal("fetch", fetch);
  const lookup = (body: unknown, allowed = true) =>
    serveCatalog(
      Object.assign(
        new Request("https://music.aurral.org/catalog/" + hostedLocationScenario.path, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: "secret=value" },
          body: JSON.stringify(body),
        }),
        { cf: { city: "Seattle", country: "US", latitude: "47.61", longitude: "-122.33" } },
      ),
      { limit: async () => ({ success: allowed }) },
    );
  assert.equal((await lookup(hostedLocationScenario.json, false)).status, 429);
  assert.equal((await lookup({ mode: "zip", zip: "../bad" })).status, 400);
  const automatic = await lookup({ mode: "ip", ip: "192.0.2.1" });
  assert.equal(automatic.headers.get("Cache-Control"), "no-store");
  assert.equal((await automatic.json()).city, "Seattle");
  assert.equal(fetch.mock.calls.length, 0);
  const postal = await lookup(hostedLocationScenario.json);
  assert.equal(postal.headers.get("Cache-Control"), "no-store");
  assert.equal((await postal.json()).city, "Austin");
  assert.equal(fetch.mock.calls.length, 1);
});

test("guest previews redirect the native player to the matching audio clip", async () => {
  vi.stubGlobal("fetch", async (url: string) => {
    assert.equal(new URL(url).origin, "https://itunes.apple.com");
    return Response.json({
      results: [
        {
          ...song,
          artistName: "Someone Else",
          previewUrl: "https://audio-ssl.itunes.apple.com/other.m4a",
        },
        {
          ...song,
          trackTimeMillis: 2000,
          previewUrl: "https://audio-ssl.itunes.apple.com/short.m4a",
        },
        { ...song, previewUrl: "https://audio-ssl.itunes.apple.com.example.org/track.m4a" },
        song,
      ],
    });
  });
  const response = await serve("preview?artist=radiohead&track=Airbag&durationMs=282100");
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), clip);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(response.body, null);
  assert.equal((await serve("preview?artist=Radiohead&track=Let+Down")).status, 404);
});

test("guest previews prefer the requested album over another recording with the same title", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({
      results: [
        {
          ...song,
          collectionName: "Live",
          previewUrl: "https://audio-ssl.itunes.apple.com/live.m4a",
        },
        { ...song, collectionName: "OK Computer" },
      ],
    }),
  );
  const response = await serve("preview?artist=Radiohead&track=Airbag&album=OK+Computer");
  assert.equal(response.headers.get("Location"), clip);
});

test("guest previews never redirect to untrusted or malformed clip URLs", async () => {
  for (const previewUrl of [
    "http://audio-ssl.itunes.apple.com/song.m4a",
    "https://example.org/audio.m4a",
    "https://user:pass@audio-ssl.itunes.apple.com/song.m4a",
    "not a URL",
    null,
  ]) {
    vi.stubGlobal("fetch", async () => Response.json({ results: [{ ...song, previewUrl }] }));
    const response = await serve("preview?artist=Radiohead&track=Airbag");
    assert.equal(response.status, 404);
    assert.equal(response.headers.has("Location"), false);
  }
});

test("when Apple Music declines the worker, the same country's iTunes chart still provides real rankings", async () => {
  const entry = {
    "im:name": { label: "Airbag" },
    "im:artist": {
      label: "Radiohead",
      attributes: { href: "https://music.apple.com/gb/artist/radiohead/77?uo=2" },
    },
    id: { attributes: { "im:id": "42" } },
    "im:image": [{ label: "https://is1-ssl.mzstatic.com/image/170x170bb.png" }],
    "im:releaseDate": { label: "1997-05-21T00:00:00-07:00" },
    category: { attributes: { label: "Rock" } },
  };
  const fetch = vi.fn(async (url: string) => {
    if (url.startsWith("https://rss.marketingtools.apple.com/"))
      return new Response(null, { status: 403 });
    return new Response(JSON.stringify({ feed: { entry: [{}, entry] } }), {
      headers: { "Content-Type": "text/javascript; charset=UTF-8" },
    });
  });
  vi.stubGlobal("fetch", fetch);
  const chart = await serve("charts/gb/songs");
  assert.equal(chart.status, 200);
  assert.equal(chart.headers.get("Content-Type"), "application/json");
  assert.deepEqual((await chart.json()).feed.results, [
    {
      id: "42",
      name: "Airbag",
      artistName: "Radiohead",
      artistId: "77",
      artworkUrl100: entry["im:image"][0]?.label,
      releaseDate: "1997-05-21",
      genres: [{ name: "Rock" }],
    },
  ]);
  assert.equal(fetch.mock.calls[1]?.[0], "https://itunes.apple.com/gb/rss/topsongs/limit=100/json");
  assert.equal((await serve("charts/gb/albums")).status, 200);
  assert.equal(
    fetch.mock.calls[3]?.[0],
    "https://itunes.apple.com/gb/rss/topalbums/limit=100/json",
  );
});

test("postal lookups use the supported district and respect the country for ambiguous codes", async () => {
  const fetch = vi.fn(async (_input: string) =>
    Response.json({ places: [{ "place name": "City", latitude: 51.5, longitude: -0.1 }] }),
  );
  vi.stubGlobal("fetch", fetch);
  for (const [zip, country, expected] of [
    ["SW1A 1AA", "", "gb/SW1A"],
    ["m5v3a8", "CA", "ca/M5V"],
    ["75001", "fr", "fr/75001"],
    ["78702-1234", "", "us/78702"],
  ] as const) {
    const request = new Request("https://music.aurral.org/catalog/location", {
      method: "POST",
      body: JSON.stringify({ mode: "zip", zip, country }),
      headers: { "Content-Type": "application/json" },
    });
    const res = await serveCatalog(request, { limit: async () => ({ success: true }) });
    assert.equal(res.status, 200, zip);
    assert.equal(fetch.mock.lastCall?.[0], "https://api.zippopotam.us/" + expected);
    assert.equal((await res.json()).postalCode, zip);
  }
});

test("the guest fallback redirects only to matching Deezer audio on its CDN", async () => {
  const preview = "https://cdnt-preview.dzcdn.net/stream.mp3?signature=test";
  const track = { id: 7, artist: { name: "Radiohead" }, title: "Airbag", duration: 282, preview };
  const path = "preview?artist=Radiohead&track=Airbag&durationMs=282100&provider=deezer";
  const invalid = [
    { ...track, duration: 350 },
    { ...track, artist: { name: "Cover band" } },
    { ...track, preview: "https://cdnt-preview.dzcdn.net.example.org/audio" },
    { ...track, preview: "https://user@cdnt-preview.dzcdn.net/audio" },
    { ...track, preview: "http://cdnt-preview.dzcdn.net/audio" },
  ];
  const fetch = vi.fn(async () => Response.json({ data: [...invalid, track] }));
  vi.stubGlobal("fetch", fetch);
  const result = await serve(path);
  assert.equal(result.status, 302);
  assert.equal(result.headers.get("Location"), preview);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.equal(result.body, null);
  fetch.mockResolvedValue(Response.json({ data: invalid }));
  assert.equal((await serve(path)).status, 404);
  assert.equal((await serve(path.replace("deezer", "unknown"))).status, 404);
  assert.equal(fetch.mock.calls.length, 2);
});

test("rate limits pause just the affected preview provider for a minute", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const path = "preview?artist=Radiohead&track=Airbag";
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 4 } }))
      .mockResolvedValueOnce(Response.json({ results: [song] }));
    vi.stubGlobal("fetch", fetch);
    assert.equal((await serve(path)).status, 429);
    assert.equal((await serve(path)).status, 429);
    assert.equal(fetch.mock.calls.length, 1);
    assert.equal((await serve(path + "&provider=deezer")).status, 429);
    assert.equal((await serve(path + "&provider=deezer")).status, 429);
    assert.equal(fetch.mock.calls.length, 2);
    vi.advanceTimersByTime(61000);
    assert.equal((await serve(path)).status, 302);
  } finally {
    vi.useRealTimers();
  }
});
