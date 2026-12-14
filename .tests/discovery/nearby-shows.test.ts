import { test, vi } from "vite-plus/test";
import { testClient } from "hono/testing";
import assert from "node:assert/strict";
import { http, HttpError } from "../../lib/http.ts";

import showsApp from "../../backend/routes/discovery/handlers/shows.ts";
import { dbOps } from "../../backend/db/helpers/index.ts";
import { reloadDiscoveryPersistedCache } from "../../backend/services/discovery/persistence.ts";
import { signedInAs } from "../helpers/honoApp.ts";
import { testUser } from "../helpers/userFixtures.ts";
import {
  getArtistShows,
  getNearbyShows,
  resolveLocation,
} from "../../backend/services/nearbyShowsService.ts";

const mbid = "11111111-1111-4111-8111-111111111111";
const concert = (id: string, name: string, latitude = 30.1, longitude = -97.1) => ({
  id,
  eventName: name,
  image: null,
  url: `https://www.ticketmaster.com/event/${id}`,
  date: "2099-10-30",
  dateTime: null,
  time: null,
  latitude,
  longitude,
  venueName: "Hall",
  city: "Austin",
  region: "TX",
  artists: [{ name, mbid }],
});

test("matches by artist ID, falls back to names for untagged artists and filters the shared region locally", async () => {
  const calls: string[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    calls.push(url);
    if (url.includes("zippopotam"))
      return ok({ places: [{ "place name": "Austin", latitude: "30.15", longitude: "-97.12" }] });
    assert.ok(url.endsWith("/v1/shows"));
    assert.deepEqual(options?.query, { lat: 30, lon: -97 });
    return ok({
      shows: [
        {
          ...concert("shared", "Stage name"),
          providerOnly: "upstream metadata",
          artists: [
            { name: "Stage name", mbid },
            { name: "Bjork", mbid: "other" },
          ],
        },
        concert("far", "Stage name", 35),
        { ...concert("past", "Stage name"), date: "2020-01-01" },
      ],
    });
  });
  const origin = await resolveLocation({ zip: "78702" });
  const shows = await getNearbyShows(
    origin,
    [{ name: "Library artist", mbid }],
    [{ name: "Björk" }],
    [{ name: "Stage name", id: "wrong" }],
  );
  assert.ok(shows[0]);
  assert.equal("providerOnly" in shows[0], false);
  assert.deepEqual(
    shows.map(({ id, artistNames, sourceTypes }) => ({ id, artistNames, sourceTypes })),
    [
      {
        id: "shared",
        artistNames: ["Library artist", "Björk"],
        sourceTypes: ["library", "recommended"],
      },
    ],
  );
  assert.deepEqual(
    await getNearbyShows(origin, [{ name: "Stage name", mbid: "wrong" }], [], []),
    [],
  );
  assert.equal(calls.length, 2);
});

test("artist dates need no location and only pin a nearby show for the account that chose it", async () => {
  const client = testClient(signedInAs(testUser(7)).route("/", showsApp))["nearby-shows"];
  const calls: string[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url, options) => {
    calls.push(url);
    if (url.includes("zippopotam"))
      return ok({ places: [{ "place name": "Austin", latitude: "30.1", longitude: "-97.1" }] });
    assert.ok(url.endsWith("/v1/shows"));
    assert.deepEqual(options?.query, { artist: mbid });
    return ok({
      shows: [concert("near", "Act"), { ...concert("first", "Act", 40), date: "2099-10-01" }],
    });
  });
  const response = await client.$get({ query: {} });
  assert.deepEqual(await response.json(), { configured: true, location: null, shows: [] });
  assert.equal(calls.length, 0);
  const dates = (user: number) =>
    getArtistShows(user, mbid).then((shows) => shows.map(({ id, near }) => [id, near]));
  const unpinned = [
    ["first", false],
    ["near", false],
  ];
  assert.deepEqual(await dates(7), unpinned);
  assert.equal((await client.location.$put({ json: { mode: "zip", zip: "78703" } })).status, 200);
  assert.deepEqual(await dates(7), [
    ["near", true],
    ["first", false],
  ]);
  assert.deepEqual(await dates(8), unpinned);
  assert.equal((await client.location.$put({ json: { mode: "none" } })).status, 200);
  assert.deepEqual(await dates(7), unpinned);
  assert.equal(calls.length, 2);
});

test("looks up the server location for private, invalid, or spoofed client addresses", async () => {
  const lookups: string[] = [];
  vi.spyOn(http, "get").mockImplementation(async (url) => {
    lookups.push(url);
    return {
      status: 200,
      statusText: "OK",
      headers: {},
      data: { city: "Somewhere", latitude: 40.2, longitude: -74.2 },
    };
  });

  const spoofedRequest = { headers: { "x-forwarded-for": "203.0.113.9" }, ip: "192.168.1.20" };
  await resolveLocation(spoofedRequest);
  await resolveLocation({ ip: "10.0.0.5" });
  await resolveLocation({ ip: "../../json" });
  await resolveLocation({ ip: "fe90::1" });
  await resolveLocation({ ip: "100.101.102.103" });
  await resolveLocation({ ip: "::ffff:198.51.100.7" });

  assert.deepEqual(lookups, ["https://ipapi.co/json/", "https://ipapi.co/198.51.100.7/json/"]);
});

test("marks an unresolved postal code instead of returning a normal empty location", async () => {
  vi.spyOn(http, "get").mockImplementation(async (url) => {
    assert.equal(url, "https://nominatim.openstreetmap.org/search");
    return { status: 200, statusText: "OK", headers: {}, data: [] };
  });

  const result = await resolveLocation({ zip: "M5V" });

  assert.equal(result.resolved, false);
});

test("uses an explicit country when resolving an ambiguous postal code", async () => {
  let nominatimParams: Record<string, string | number | boolean | null | undefined> | undefined;
  vi.spyOn(http, "get").mockImplementation(async (url, options = {}) => {
    if (url.includes("zippopotam"))
      return { status: 200, statusText: "OK", headers: {}, data: { places: [] } };
    if (url === "https://nominatim.openstreetmap.org/search") {
      nominatimParams = options.query;
      return {
        status: 200,
        statusText: "OK",
        headers: {},
        data: [
          {
            address: { city: "Paris", country_code: "fr" },
            lat: "48.8566",
            lon: "2.3522",
          },
        ],
      };
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const result = await resolveLocation({ zip: "75001", country: "FR" });

  assert.ok(nominatimParams != null);
  assert.equal(nominatimParams.postalcode, "75001");
  assert.ok(nominatimParams != null);
  assert.equal(nominatimParams.countrycodes, "fr");
  assert.equal(result.city, "Paris");
  assert.equal(result.countryCode, "FR");
});

const ok = (data: unknown) => ({ status: 200, statusText: "OK", headers: {}, data });

test("matches shows for every recommended and trending artist, not just the top of the list", async () => {
  const recommended = Array.from({ length: 30 }, (_, index) => `Recommended ${index + 1}`);
  const trending = Array.from({ length: 20 }, (_, index) => `Trending ${index + 1}`);
  dbOps.updateDiscoveryCache({
    recommendations: recommended.map((name) => ({ name })),
    globalTop: trending.map((name) => ({ name })),
  });
  reloadDiscoveryPersistedCache();
  vi.spyOn(http, "get").mockImplementation(async (url) => {
    if (url.includes("zippopotam")) {
      return ok({ places: [{ "place name": "Chicago", latitude: "41.88", longitude: "-87.62" }] });
    }
    if (url.endsWith("/v1/shows")) {
      return ok({
        shows: [...recommended, ...trending].map((name) => concert(name, name, 41.88, -87.62)),
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const response = await testClient(signedInAs(testUser(31)).route("/", showsApp))[
    "nearby-shows"
  ].$get({ query: { zip: "60601", country: "US" } });
  const body = await response.json();
  assert.ok("shows" in body);

  assert.deepEqual(
    body.shows.flatMap(({ artistNames }) => artistNames).sort(),
    [...recommended, ...trending].sort(),
  );
});

test("falls back to ipwho.is, backs off for an hour after 429, and caches IP locations for 24h", async () => {
  const lookups: string[] = [];
  let now = Date.now() - 25 * 60 * 60 * 1000;
  let rateLimited = true;
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    vi.spyOn(http, "get").mockImplementation(async (url) => {
      lookups.push(url);
      if (url.startsWith("https://ipapi.co/")) {
        if (rateLimited) {
          throw new HttpError(
            "Request to ipapi.co failed with status code 429",
            { method: "GET", url },
            {
              response: { status: 429, statusText: "Too Many Requests", headers: {}, data: null },
            },
          );
        }
        return ok({
          city: "Denver",
          region: "Colorado",
          region_code: "CO",
          country_code: "US",
          postal: "80202",
          latitude: 39.7392,
          longitude: -104.9903,
        });
      }
      if (url === "https://ipwho.is/198.51.100.30") {
        return ok({
          success: true,
          city: "Austin",
          region: "Texas",
          region_code: "TX",
          country_code: "US",
          postal: "78701",
          latitude: 30.2672,
          longitude: -97.7431,
        });
      }
      if (url === "https://ipwho.is/198.51.100.31") {
        return ok({
          success: true,
          city: "Seattle",
          region: "Washington",
          region_code: "WA",
          country_code: "US",
          postal: "98101",
          latitude: 47.6062,
          longitude: -122.3321,
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const first = await resolveLocation({ ip: "198.51.100.30" });
    const second = await resolveLocation({ ip: "198.51.100.31" });

    now += 61 * 60 * 1000;
    rateLimited = false;
    const cachedFirst = await resolveLocation({ ip: "198.51.100.30" });
    const afterCooldown = await resolveLocation({ ip: "198.51.100.32" });

    assert.equal(first.city, "Austin");
    assert.equal(first.countryCode, "US");
    assert.equal(second.city, "Seattle");
    assert.equal(cachedFirst.city, "Austin");
    assert.equal(afterCooldown.city, "Denver");
    assert.deepEqual(lookups, [
      "https://ipapi.co/198.51.100.30/json/",
      "https://ipwho.is/198.51.100.30",
      "https://ipwho.is/198.51.100.31",
      "https://ipapi.co/198.51.100.32/json/",
    ]);
  } finally {
    nowSpy.mockRestore();
  }
});
