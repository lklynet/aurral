import { hostedCatalogScenarios, hostedLocationScenario } from "../perf/scenarios.ts";
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vite-plus/test";
import { serveCatalog } from "../../hosted/metadataProvider.ts";

const id = "a74b1b7f-71a5-4011-9441-d0b5e4122711";
const clip = "https://cdnt-preview.dzcdn.net/7.mp3";
const song = {
  id: 7,
  title: "Airbag",
  artist: { name: "Radiohead" },
  duration: 282,
  preview: clip,
};
const hub = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ playlists: [] }));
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
      CATALOG_LIMITER: {
        limit: async ({ key }) => {
          assert.equal(key, "192.0.2.1");
          return { success: allow };
        },
      },
      HUB: { fetch: hub },
    },
  );

afterEach(() => {
  vi.unstubAllGlobals();
  hub.mockClear();
});

test("the hosted catalog rebuilds allowlisted public URLs and drops browser and origin credentials", async () => {
  const seen: string[] = [];
  const upstream = async (input: string, init: RequestInit) => {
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
        data: [song],
      },
      { headers: { "Set-Cookie": "should=not-pass" } },
    );
  };
  vi.stubGlobal("fetch", upstream);
  hub.mockImplementation(upstream);
  for (const { path, origin } of hostedCatalogScenarios) {
    const response = await serve(path);
    assert.equal(response.status, path.startsWith("preview?") ? 302 : 200, path);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.deepEqual(seen.splice(0), [new URL(origin, "https://data.aurral.org/v1/").href], path);
  }
});

test("community playlists reach the Hub through its binding, never the public address", async () => {
  // Cloudflare skips the Hub's route when another Worker in the zone fetches it.
  const fetch = vi.fn(async () => Response.json({}));
  vi.stubGlobal("fetch", fetch);
  for (const path of ["community", "community/" + id])
    assert.equal((await serve(path)).status, 200, path);
  assert.deepEqual(
    hub.mock.calls.map(([url]) => url),
    ["https://aurral.org/v1/playlists", "https://aurral.org/v1/playlists/" + id],
  );
  assert.equal(fetch.mock.calls.length, 0);
  await serve("editorial");
  assert.equal(hub.mock.calls.length, 2);
  assert.equal(fetch.mock.calls.length, 1);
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
      { CATALOG_LIMITER: { limit: async () => ({ success: allowed }) }, HUB: { fetch: hub } },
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

test("guest previews prefer the requested album over another recording with the same title", async () => {
  const live = "https://cdnt-preview.dzcdn.net/live.mp3";
  vi.stubGlobal("fetch", async () =>
    Response.json({
      data: [
        { ...song, album: { title: "Live" }, preview: live },
        { ...song, album: { title: "OK Computer" } },
      ],
    }),
  );
  const path = "preview?artist=Radiohead&track=Airbag";
  assert.equal((await serve(path)).headers.get("Location"), live);
  assert.equal((await serve(path + "&album=OK+Computer")).headers.get("Location"), clip);
});

test("a chart failure stays on AurralBrainz without switching to store rankings", async () => {
  const fetch = vi.fn(async (_url: string) => new Response(null, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  assert.equal((await serve("charts/gb/songs")).status, 502);
  assert.deepEqual(
    fetch.mock.calls.map(([url]) => url),
    ["https://data.aurral.org/v1/charts/gb/songs"],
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
    const res = await serveCatalog(request, {
      CATALOG_LIMITER: { limit: async () => ({ success: true }) },
      HUB: { fetch: hub },
    });
    assert.equal(res.status, 200, zip);
    assert.equal(fetch.mock.lastCall?.[0], "https://api.zippopotam.us/" + expected);
    assert.equal((await res.json()).postalCode, zip);
  }
});

test("guest previews redirect only to matching Deezer audio on its CDN", async () => {
  const preview = "https://cdnt-preview.dzcdn.net/stream.mp3?signature=test";
  const track = { id: 7, artist: { name: "Radiohead" }, title: "Airbag", duration: 282, preview };
  const path = "preview?artist=Radiohead&track=Airbag&durationMs=282100";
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
  assert.equal(result.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(result.body, null);
  fetch.mockResolvedValue(Response.json({ data: invalid }));
  assert.equal((await serve(path)).status, 404);
  assert.equal(fetch.mock.calls.length, 2);
});

test("a Deezer rate limit pauses guest previews for a minute", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const path = "preview?artist=Radiohead&track=Airbag";
    for (const refusal of [
      new Response(null, { status: 429 }),
      Response.json({ error: { code: 4 } }),
    ]) {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(refusal)
        .mockResolvedValueOnce(Response.json({ data: [song] }));
      vi.stubGlobal("fetch", fetch);
      assert.equal((await serve(path)).status, 429);
      assert.equal((await serve(path)).status, 429);
      assert.equal(fetch.mock.calls.length, 1);
      vi.advanceTimersByTime(61000);
      assert.equal((await serve(path)).status, 302);
    }
  } finally {
    vi.useRealTimers();
  }
});
