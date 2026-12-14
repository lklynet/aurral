import assert from "node:assert/strict";
import { testClient } from "hono/testing";
import { test } from "vite-plus/test";

import details from "../backend/routes/artists/handlers/details.ts";
import { json, stubFetch } from "./helpers/stubFetch.ts";

const detailsClient = testClient(details);

test("artist details return release listener counts and dates from the v1 artist file without calling ListenBrainz", async (t) => {
  const mbid = "7e54d133-2525-4bc0-ae94-000000000001";
  let listenBrainzCalls = 0;
  stubFetch(t, (url) => {
    if (url.hostname === "api.listenbrainz.org") {
      listenBrainzCalls += 1;
      return json({});
    }
    if (url.pathname === `/v1/artist/${mbid}`) {
      return json({
        id: mbid,
        name: "Plaid",
        sortName: "Plaid",
        listeners: 300000,
        genres: ["Electronic"],
        images: [{ kind: "poster", url: "https://images.example/plaid.jpg" }],
        similar: [
          {
            id: "7e54d133-2525-4bc0-ae94-000000000002",
            name: "Autechre",
            score: 1.5,
            image: "https://images.example/autechre.jpg",
          },
        ],
        topTracks: [
          {
            recordingId: "rec-eeyen",
            title: "Eyen",
            albumId: "11000000-0000-4000-8000-000000000000",
            durationMs: 251_000,
            listeners: 1200,
          },
        ],
        appearsOn: [
          {
            id: "41000000-0000-4000-8000-000000000000",
            title: "Warp10+3",
            type: "Album",
            artistName: "Various Artists",
          },
          {
            id: "51000000-0000-4000-8000-000000000000",
            title: "Artificial Intelligence",
            type: "Album",
            artistName: "Various Artists",
          },
        ],
        albums: [
          {
            id: "11000000-0000-4000-8000-000000000000",
            title: "Double Figure",
            type: "Album",
            firstReleaseDate: "2001-05-28",
            cover: "https://coverartarchive.org/release/11/front-500.jpg",
            listeners: 4906,
          },
          {
            id: "21000000-0000-4000-8000-000000000000",
            title: "Not for Threes",
            type: "Album",
            firstReleaseDate: "1997-10-27",
            listeners: 2077,
          },
          {
            id: "31000000-0000-4000-8000-000000000000",
            title: "Double Figure",
            type: "Single",
            listeners: 0,
          },
        ],
      });
    }
    return json({}, 404);
  });

  const response = await detailsClient.artists[":mbid"].$get({
    param: { mbid },
    query: { appearsOnLimit: "1" },
  });
  const artist = await response.json();
  assert.ok("release-groups" in artist);
  assert.equal(listenBrainzCalls, 0);
  assert.deepEqual(
    artist["release-groups"].map((rg) => ({
      title: rg.title,
      type: rg["primary-type"],
      date: rg["first-release-date"],
      listenerCount: rg.listenerCount,
    })),
    [
      { title: "Double Figure", type: "Album", date: "2001-05-28", listenerCount: 4906 },
      { title: "Not for Threes", type: "Album", date: "1997-10-27", listenerCount: 2077 },
      { title: "Double Figure", type: "Single", date: null, listenerCount: null },
    ],
  );
  assert.equal(artist.listeners, 300000);
  assert.equal(artist.images.length, 1);
  assert.equal(artist.similar[0]?.name, "Autechre");
  assert.equal(artist.topTracks[0]?.title, "Eyen");
  assert.equal(artist.topTracks[0]?.album, "Double Figure");
  assert.equal(artist.topTracks[0]?.albumMbid, "11000000-0000-4000-8000-000000000000");
  assert.equal(artist.topTracks[0]?.trackMbid, "rec-eeyen");
  assert.ok(artist.topTracks[0]?.preview_url?.startsWith("/api/deezer/preview?"));
  assert.equal(artist["appears-on-release-groups"].length, 1);
  assert.equal(artist["appears-on-has-more"], true);
});

test("the compact artist view leaves archive releases in searchable, ordered pages", async (t) => {
  const mbid = "7e54d133-2525-4bc0-ae94-000000000003";
  const makeRelease = (index: number, title: string, secondaryTypes: string[]) => ({
    id: `80000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    type: "Album",
    title,
    secondaryTypes,
    firstReleaseDate: `${2000 + index}-01-01`,
  });
  const studio = makeRelease(0, "Studio", []);
  const keyboard = makeRelease(27, "Keyboard Sessions", ["Remix"]);
  const soundtrack = makeRelease(28, "Film", ["Soundtrack"]);
  const archive = Array.from({ length: 26 }, (_, index) =>
    makeRelease(
      index + 1,
      index === 22 ? "Québec City" : `Concert ${index + 1}`,
      index === 22 ? ["Live", "Compilation"] : ["Live"],
    ),
  );
  let metadataCalls = 0;
  stubFetch(t, (url) => {
    if (url.pathname !== `/v1/artist/${mbid}`) return json({}, 404);
    metadataCalls += 1;
    return json({
      id: mbid,
      name: "Archive Artist",
      albums: [studio, ...archive, keyboard, soundtrack],
    });
  });

  const compact = await detailsClient.artists[":mbid"].$get({
    param: { mbid },
    query: { mode: "discography" },
  });
  const compactData = await compact.json();
  assert.ok("release-groups" in compactData);
  assert.deepEqual(
    compactData["release-groups"].map(({ id }) => id),
    [studio.id],
  );
  assert.equal("hasArchive" in compactData && compactData.hasArchive, true);

  const first = await detailsClient.artists[":mbid"].archive.$get({
    param: { mbid },
    query: {},
  });
  assert.equal(first.status, 200);
  const pageOne = await first.json();
  assert.ok("items" in pageOne);
  assert.equal(pageOne.pageCount, 2);
  assert.equal(pageOne.total, 28);
  assert.deepEqual(
    pageOne.items.map(({ id }) => id),
    [...archive, keyboard, soundtrack]
      .slice(4)
      .reverse()
      .map(({ id }) => id),
  );

  const second = await detailsClient.artists[":mbid"].archive.$get({
    param: { mbid },
    query: { page: "2" },
  });
  const pageTwo = await second.json();
  assert.ok("items" in pageTwo);
  assert.deepEqual(
    pageTwo.items.map(({ id }) => id),
    archive
      .slice(0, 4)
      .reverse()
      .map(({ id }) => id),
  );

  const larger = await detailsClient.artists[":mbid"].archive.$get({
    param: { mbid },
    query: { page: "2", size: "10" },
  });
  const largerData = await larger.json();
  assert.ok("items" in largerData);
  assert.equal(largerData.pageCount, 3);
  assert.deepEqual(
    largerData.items.map(({ id }) => id),
    [...archive, keyboard, soundtrack]
      .reverse()
      .slice(10, 20)
      .map(({ id }) => id),
  );

  const search = await detailsClient.artists[":mbid"].archive.$get({
    param: { mbid },
    query: { q: "quebec 2023" },
  });
  const searchData = await search.json();
  assert.ok("items" in searchData);
  assert.deepEqual(
    searchData.items.map(({ title }) => title),
    ["Québec City"],
  );

  const sorted = await detailsClient.artists[":mbid"].archive.$get({
    param: { mbid },
    query: { sort: "name", dir: "desc" },
  });
  const sortedData = await sorted.json();
  assert.ok("items" in sortedData);
  assert.deepEqual(
    sortedData.items.slice(0, 3).map(({ title }) => title),
    ["Québec City", "Keyboard Sessions", "Film"],
  );

  const legacy = await detailsClient.artists[":mbid"].$get({ param: { mbid }, query: {} });
  const legacyData = await legacy.json();
  assert.ok("release-groups" in legacyData);
  assert.equal(legacyData["release-groups"].length, 29);
  assert.equal("hasArchive" in legacyData, false);
  assert.equal(metadataCalls, 1);
});
