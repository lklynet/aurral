import { relatedTracks } from "../../eden/metadata/search.ts";
import { tourFor } from "../../eden/metadata/shows.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import tls from "node:tls";
import { parseBuffer, parseFile } from "music-metadata";
import * as v from "valibot";
import { afterAll, test, vi } from "vite-plus/test";
import {
  deezerArtistSchema,
  deezerPageSchema,
  deezerTrackSchema,
} from "../../backend/services/apiClients/deezer.ts";
import { listenbrainzTopArtistsSchema } from "../../backend/services/apiClients/listenbrainz.ts";
import {
  youtubeFindArtistVideos,
  youtubeFindTopSongVideo,
  youtubeSongSearch,
} from "../../backend/services/apiClients/youtube.ts";
import { implausibleBitrateKbps } from "../../backend/services/trackMatching/candidateNormalizer.ts";
import { loadCatalogue } from "../../eden/catalogue/catalogue.ts";
import { writeFlac } from "../../eden/library/flac.ts";
import {
  LOSSY_LABEL,
  planLibrary,
  planWorld,
  trackFileName,
  worldSongId,
} from "../../eden/library/generate.ts";
import { createAuthority, hostIssuer } from "../../eden/outside/certificates.ts";
import {
  LARGE_PLAYLIST_ID,
  LARGE_PLAYLIST_TRACKS,
  previewClip,
} from "../../eden/outside/deezer.ts";
import { outsideByHost } from "../../eden/outside/index.ts";
import { indexMusic } from "../../eden/outside/music.ts";
import { buildPlaylistPools } from "../../eden/metadata/playlistPools.ts";
import {
  editorialIndexSchema,
  editorialTracksSchema,
  playlistIndexSchema,
  publishedTracksSchema,
  playlistPoolSchema,
  relatedTrackSchema,
} from "../../backend/services/providers/metadataMappers.ts";

const folder = mkdtempSync(path.join(tmpdir(), "aurral-eden-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const catalogue = loadCatalogue();
const music = indexMusic(catalogue);

const ask = (address: string) => {
  const url = new URL(address);
  return outsideByHost.get(url.hostname)?.respond({ url, method: "GET", body: "" }, music);
};

test("a generated track is a FLAC of the exact length that passes the download check", async () => {
  const file = path.join(folder, "track.flac");
  const durationMs = 251_426;
  writeFlac(file, {
    durationMs,
    tags: {
      TITLE: "Everything in Its Right Place",
      ARTIST: "Radiohead",
      GENRE: ["Rock", "Art Rock"],
    },
  });
  const { format, common } = await parseFile(file);
  assert.equal(Math.round((format.duration ?? 0) * 1000), durationMs);
  assert.equal(format.sampleRate, 44_100);
  assert.equal(common.title, "Everything in Its Right Place");
  assert.deepEqual(common.genres, ["Rock", "Art Rock"]);
  assert.equal(
    implausibleBitrateKbps({ path: file, sizeBytes: statSync(file).size, durationMs }),
    null,
  );
});

test("an audible fixture decodes to the tagged length with non-silent samples", () => {
  const file = path.join(folder, "tone.flac");
  writeFlac(file, { durationMs: 1250, frequency: 330, tags: {} });
  const pcm = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-xerror",
    "-i",
    file,
    "-f",
    "s16le",
    "pipe:1",
  ]);
  assert.equal(pcm.length, 44_100 * 1.25 * 2 * 2);
  assert.ok(pcm.some((sample) => sample !== 0));
});

test("the world offers only albums the Library lacks, the same ones on every run", () => {
  const owned = new Set(planLibrary(catalogue).map((tracks) => tracks[0]?.album.id));
  const world = planWorld(catalogue);
  assert.ok(owned.size > 100);
  assert.ok(world.length > 300);
  assert.deepEqual(
    world.filter((release) => owned.has(release.id)),
    [],
  );
  assert.equal(new Set(world.map((release) => release.name)).size, world.length);
  assert.deepEqual(
    planWorld(catalogue).map((release) => release.name),
    world.map((release) => release.name),
  );
  const scene = world.find((release) => release.tracks[0]?.album.title === "Get Ready");
  const song = scene?.tracks.find(({ track }) => track.trackname === "Slow Jam");
  assert.ok(song);
  assert.equal(trackFileName(song, "flac"), "06-new_order-slow_jam.flac");
  const lossy = world.filter((release) => release.name.endsWith(LOSSY_LABEL));
  assert.equal(lossy.length, 1);
  assert.equal(world.at(-1), lossy[0]);
  assert.equal(world.filter((release) => release.id === lossy[0]?.id).length, 1);
});

test("the certificate authority issues a certificate for the host a client asks for", () => {
  const authority = createAuthority();
  const signer = new X509Certificate(authority.certificate);
  const issue = hostIssuer(authority);
  const issued = new X509Certificate(issue("api.deezer.com").cert);
  assert.equal(signer.ca, true);
  assert.equal(issued.checkIssued(signer), true);
  assert.equal(issued.verify(signer.publicKey), true);
  assert.equal(issued.checkHost("api.deezer.com"), "api.deezer.com");
  assert.equal(issued.checkHost("api.listenbrainz.org"), undefined);
  for (const host of outsideByHost.keys()) tls.createSecureContext(issue(host));
});

test("the outside stand-ins answer in the shapes Aurral's clients read", async () => {
  const artist = music.popular.find((entry) => entry.name === "Radiohead");
  assert.ok(artist);
  assert.ok(
    tourFor(artist).some((show) => show.city === "Portland" && show.artists[0]?.mbid === artist.id),
  );
  const retired = music.popular.find((entry) => entry.name === "The Beatles");
  assert.ok(retired);
  assert.deepEqual(tourFor(retired), []);
  assert.ok(artist.image);
  assert.ok(tourFor(artist).every((show) => show.image === artist.image));
  assert.partialDeepStrictEqual(ask("https://api.zippopotam.us/us/94103"), {
    places: [{ "place name": "San Francisco", "state abbreviation": "CA" }],
  });
  const documents = buildPlaylistPools(music, () => null);
  const { pools, editions, membership } = documents;
  const editorial = v.parse(editorialIndexSchema, documents.editorial);
  assert.ok(editorial.forArchetype("fresh").length);
  assert.ok(editorial.channels.some(({ key }) => editorial.forChannel(key).length));
  for (const { id, version, trackCount } of editorial.playlists) {
    const edition = v.parse(editorialTracksSchema(version), editions.get(id + "/" + version[0]));
    assert.equal(edition.tracks.length, trackCount);
  }
  const index = v.parse(playlistIndexSchema, documents);
  assert.ok(index.playlists.some(({ decade }) => decade));
  for (const { id, version, decade } of index.playlists) {
    const doc = v.parse(publishedTracksSchema(version), editions.get(id + "/" + version[0]));
    for (const { artistId, year } of doc.tracks) {
      assert.equal(membership.get(artistId.slice(0, 2))?.[artistId]?.[id], version);
      if (decade) assert.ok(year && year >= decade && year < decade + 10);
    }
  }
  for (const { key, artists } of index.genres) {
    const pool = v.parse(playlistPoolSchema, pools.get(key));
    assert.equal(pool.artists.length, artists);
    assert.ok(
      pool.artists.every(({ tracks }) =>
        tracks.every(({ albumId }) => !catalogue.albums.get(albumId)?.secondarytypes?.length),
      ),
    );
  }

  const artists = v.parse(
    v.object({ data: v.array(deezerArtistSchema) }),
    ask("https://api.deezer.com/search/artist?q=radiohead"),
  ).data;
  assert.equal(artists[0]?.name, "Radiohead");
  assert.equal(artists[0]?.id, 399);
  const top = v.parse(
    v.object({ data: v.array(deezerTrackSchema) }),
    ask(`https://api.deezer.com/artist/${artists[0]?.id}/top?limit=6`),
  ).data;
  assert.equal(top.length, 6);
  assert.ok(top.every((track) => track.artist?.name === "Radiohead" && (track.duration ?? 0) > 0));
  assert.ok(top.every((track) => track.preview?.endsWith(`/deezer/preview/${track.id}.mp3`)));
  const { format } = await parseBuffer(previewClip, "audio/mpeg");
  assert.equal(Math.round(format.duration ?? 0), 30);

  const [fresh] = music.fresh;
  assert.ok(fresh);
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
  assert.deepEqual(
    ask(`https://api.listenbrainz.org/1/metadata/release_group?release_group_mbids=${fresh.id}`),
    { [fresh.id]: { release_group: { name: fresh.title, date: twoDaysAgo, type: fresh.type } } },
  );

  const trending = v.parse(
    listenbrainzTopArtistsSchema,
    ask("https://api.listenbrainz.org/1/stats/sitewide/artists?count=5&range=week"),
  );
  assert.equal(trending.payload?.artists?.length, 5);
  assert.deepEqual(ask("https://api.deezer.com/artist/999999"), {
    error: { type: "DataException", message: "no data", code: 800 },
  });
  assert.equal(ask("https://lrclib.net/api/get?artist_name=Nobody&track_name=Nothing"), undefined);
});

test("Aurral finds the artist's own video and songs it can download in the YouTube stand-in", async () => {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const answer = outsideByHost
      .get(url.hostname)
      ?.respond({ url, method: request.method, body: await request.text() }, music);
    return Response.json(answer ?? {}, { status: answer === undefined ? 404 : 200 });
  });
  try {
    const video = await youtubeFindTopSongVideo("Radiohead", "Creep");
    assert.match(video?.videoId ?? "", /^[0-9a-z]{11}$/);
    assert.equal(await youtubeFindTopSongVideo("Radiohead", "Not a Radiohead Song"), null);
    const artistVideos = await youtubeFindArtistVideos("Radiohead", { trackTitle: "Creep" });
    assert.ok(artistVideos.length > 1);
    assert.equal(artistVideos[0]?.videoId, video?.videoId);
    const [release] = planWorld(catalogue);
    const planned = release?.tracks[0];
    assert.ok(planned);
    const found = await youtubeSongSearch.search(
      `${planned.album.title} ${planned.track.trackname}`,
    );
    const song = found.find(({ id }) => id === worldSongId(0, 0));
    assert.equal(song?.title, planned.track.trackname);
    assert.equal(song?.album, planned.album.title);
    assert.equal(song?.durationSec, Math.round(planned.durationMs / 1000));
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Eden serves a paginated Deezer playlist larger than 5,000 tracks", () => {
  const start = `https://api.deezer.com/playlist/${LARGE_PLAYLIST_ID}/tracks?limit=500`;
  const first = v.parse(deezerPageSchema, ask(start));
  assert.equal(first.data.length, 500);
  assert.equal(first.total, LARGE_PLAYLIST_TRACKS);
  assert.equal(first.next, `${start}&index=500`);

  const last = v.parse(deezerPageSchema, ask(`${start}&index=5000`));
  assert.equal(last.data.length, 1);
  assert.equal(last.next, undefined);
});

test("related recordings include album neighbors and other artists in the metadata format", () => {
  const seed = music.hits[0]!;
  const tracks = v.parse(v.array(relatedTrackSchema), relatedTracks(music, seed.id));
  assert.ok(tracks.some((track) => track.albumId === seed.album.id));
  assert.ok(tracks.some((track) => track.artistId !== seed.artist.id));
  assert.ok(tracks.every((track) => track.recordingId !== seed.id));
  assert.deepEqual(relatedTracks(music, "missing"), []);
});
