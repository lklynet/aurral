import assert from "node:assert/strict";
import { on, once } from "node:events";
import { WebSocket } from "ws";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as v from "valibot";
import { afterAll, test } from "vite-plus/test";
import { AurralApi } from "../aurral.ts";
import { WORLD_RELEASES, readWorldManifest, worldSongId } from "../library/generate.ts";
import { LIDARR_API_KEY } from "../services/lidarr.ts";
import type { ServiceName } from "../services/index.ts";
import { local } from "../services/service.ts";
import { LISTENER, LOGIN, paths } from "../state.ts";
import {
  api,
  aurralRows,
  getJson,
  has,
  lossyRelease,
  ports,
  until,
  worldAlbum,
  worldRelease,
} from "./eden.ts";

const SETTINGS_SOURCES = ["ytdlp", "slskd", "nzbget", "sabnzbd", "qbittorrent"] as const;
const PLUGIN_SOURCES = ["lidarr", "eden-fixture"] as const;
type Source = (typeof SETTINGS_SOURCES)[number] | (typeof PLUGIN_SOURCES)[number];

const NEEDS: Record<Source, ServiceName[]> = {
  ytdlp: [],
  slskd: ["slskd"],
  nzbget: ["nzbget"],
  sabnzbd: ["sabnzbd"],
  qbittorrent: ["qbittorrent"],
  lidarr: ["lidarr"],
  "eden-fixture": ["plugins"],
};
const available = (source: Source) => has(...NEEDS[source]);

// Leaves one download source on, so a journey proves that source and no other.
async function leaveOn(chosen: (source: Source) => boolean) {
  await api.post("/settings", {
    integrations: Object.fromEntries(
      SETTINGS_SOURCES.filter(available).map((source) => [source, { enabled: chosen(source) }]),
    ),
  });
  for (const plugin of PLUGIN_SOURCES.filter(available)) {
    await api.put(`/plugins/${plugin}`, { enabled: chosen(plugin) });
  }
}

afterAll(() => leaveOn(() => true));

test.skipIf(!has("slskd"))(
  "only admins can request rotation and external slskd keeps its key",
  async () => {
    const route = "/settings/slskd/managed/api-key/rotate";
    const listener = new AurralApi(ports);
    await listener.login(LISTENER);
    await assert.rejects(listener.post(route), /answered 403/);
    await assert.rejects(api.post(route), /answered 400/);
    await api.post("/settings/slskd/test");
  },
);

const FINISHED = ["done", "failed", "blocked", "cancelled"];

const JOURNEYS: { source: Source; recordedAs: string }[] = [
  { source: "ytdlp", recordedAs: "ytdlp" },
  { source: "nzbget", recordedAs: "usenet" },
  { source: "sabnzbd", recordedAs: "usenet" },
  { source: "qbittorrent", recordedAs: "qbittorrent" },
  { source: "slskd", recordedAs: "slskd" },
  { source: "lidarr", recordedAs: "plugin:lidarr" },
  { source: "eden-fixture", recordedAs: "plugin:eden-fixture" },
];

test("a listener can preview and seek with every download source off", async () => {
  await leaveOn(() => false);
  const listener = new AurralApi(ports);
  await listener.login(LISTENER);
  const release = worldRelease(13);
  const [song] = release.files;
  assert.ok(song);
  const query = new URLSearchParams({
    artistName: release.artist,
    trackName: song.title,
    albumName: release.album,
    durationMs: String(song.durationMs),
  });
  assert.ok(listener.token);
  const endpoint = `${api.base}/api/previews`;
  assert.equal((await fetch(`${endpoint}?${query}`)).status, 401);
  const url = `${endpoint}?${query}&token=${listener.token}`;
  const jobs = () => aurralRows("SELECT id FROM download_jobs WHERE track_name = ?", song.title);
  const before = jobs();
  const withoutDuration = new URL(url);
  withoutDuration.searchParams.delete("durationMs");
  withoutDuration.searchParams.set("prepare", "resolve");
  assert.equal((await fetch(withoutDuration)).status, 204);
  assert.equal((await fetch(url + "&prepare=buffer")).status, 204);
  for (const start of [0, 1200000]) {
    const response = await fetch(url, { headers: { range: `bytes=${start}-${start + 15}` } });
    assert.equal(response.status, 206);
    assert.equal((await response.arrayBuffer()).byteLength, 16);
  }
  assert.deepEqual(jobs(), before);
  const owned = new URLSearchParams({
    artistName: "The Beatles",
    trackName: "Come Together",
    albumName: "Abbey Road",
    token: listener.token,
  });
  const localTrack = await fetch(`${endpoint}?${owned}`, { headers: { range: "bytes=0-15" } });
  assert.equal(localTrack.status, 206);
  assert.equal((await localTrack.arrayBuffer()).byteLength, 16);
});

test("preparation shares one YouTube search and playback gets the requested job’s stream", async (t) => {
  await leaveOn((source) => source === "ytdlp");
  const release = worldRelease(JOURNEYS.length + 2);
  const [track] = v.parse(
    v.array(v.object({ mbid: v.string(), title: v.string() })),
    await api.get(`/artists/release-group/${release.id}/tracks`),
  );
  assert.ok(track);
  const request = {
    artistName: release.artist,
    artistMbid: release.artistId,
    albumName: release.album,
    albumMbid: release.id,
    trackName: track.title,
    trackMbid: track.mbid,
  };
  await api.post("/library/downloads/track/prepare", request);
  const searches = async () => {
    const sent = v.parse(
      v.array(v.object({ host: v.string(), body: v.string() })),
      await getJson(`${local(ports.outside)}/requests`),
    );
    return sent.filter(
      ({ host, body }) =>
        host === "www.youtube.com" &&
        body.includes("WEB_REMIX") &&
        body.includes(JSON.stringify(`${release.artist} ${track.title}`)),
    );
  };
  await until(
    "YouTube Music to receive the preparation",
    async () => (await searches()).length > 0,
  );
  assert.deepEqual(aurralRows("SELECT id FROM download_jobs WHERE track_mbid = ?", track.mbid), []);
  const socket = new WebSocket(
    `${api.base.replace("http:", "ws:")}/ws?token=${encodeURIComponent(api.token ?? "")}`,
  );
  const messages = on(socket, "message", { signal: AbortSignal.timeout(30_000) });
  t.onTestFinished(async () => {
    socket.terminate();
    await messages.return?.();
  });
  const next = async (type: string) => {
    for (;;) {
      const { value, done } = await messages.next();
      assert.ok(!done);
      const message: unknown = JSON.parse(String(value[0]));
      if (v.is(v.object({ type: v.literal(type) }), message)) return message;
    }
  };
  await once(socket, "open");
  socket.send(JSON.stringify({ type: "subscribe", channels: ["library"] }));
  await next("subscribed");
  const { jobId } = v.parse(
    v.object({ jobId: v.string() }),
    await api.post("/library/downloads/track", request),
  );
  const job = await finishedPlaylistJob(track);
  assert.equal(job.status, "done");
  assert.equal(job.download_source, "ytdlp");
  assert.equal((await searches()).length, 1);
  const ready = v.object({ jobId: v.string(), streamPath: v.string(), trackMbid: v.string() });
  let playback;
  while (!playback) {
    const { readyTracks } = v.parse(
      v.object({ readyTracks: v.optional(v.array(ready)) }),
      await next("library_scan_completed"),
    );
    playback = readyTracks?.find((entry) => entry.jobId === jobId);
  }
  assert.equal(playback.trackMbid, track.mbid);
  const streamPath = await until("the saved track to be playable", async () => {
    const { owned } = v.parse(
      v.object({ owned: v.nullable(v.object({ streamPath: v.string() })) }),
      await api.get(`/library/downloads/track?${new URLSearchParams(request)}`),
    );
    return owned?.streamPath;
  });
  assert.equal(playback.streamPath, streamPath);
  const stream = await fetch(`${api.base}/api${playback.streamPath}`, {
    headers: { authorization: `Bearer ${api.token}`, range: "bytes=0-3" },
  });
  assert.equal(stream.status, 206);
  assert.equal(await stream.text(), "fLaC");
});

test("a listener can choose a download while a track is waiting for review", async () => {
  await leaveOn((source) => source === "ytdlp");
  const release = worldRelease(13);
  const track = release.files[9];
  assert.ok(track);
  const { jobId } = v.parse(
    v.object({ jobId: v.string() }),
    await api.post("/library/downloads/track", {
      artistName: release.artist,
      trackName: track.title.replace(/ [^ ]+$/, ""),
      durationMs: track.durationMs + 4600,
    }),
  );
  const status = () =>
    aurralRows("SELECT status FROM download_jobs WHERE id = ?", jobId)[0]?.status;
  await until("a partial title match to reach review", async () => status() === "blocked");
  const route = `/playlists/jobs/${jobId}/manual-search`;
  const { sessionId, results } = v.parse(
    v.object({
      sessionId: v.string(),
      results: v.array(v.object({ id: v.string(), title: v.string() })),
    }),
    await api.post(route, { mode: "review", sourceId: "ytdlp" }),
  );
  const pick = results.find((result) => result.title === track.title);
  assert.ok(pick);
  await api.post(route + "/select", { sessionId, resultId: pick.id });
  await until("the selected file to be imported", async () => status() === "done");
});

test("a user can resolve a missing track via manual search URL, preview, and browser upload", async () => {
  await leaveOn((source) => source === "ytdlp");
  const release = worldRelease(13);
  const sample = release.files[0];
  assert.ok(sample);

  const { jobId } = v.parse(
    v.object({ jobId: v.string() }),
    await api.post("/library/downloads/track", {
      artistName: "Slowdive",
      trackName: "Manual Search URL Test",
    }),
  );
  const statusOf = (id: string) =>
    aurralRows("SELECT status FROM download_jobs WHERE id = ?", id)[0]?.status;
  await until("the missing track to fail", async () => statusOf(jobId) === "failed");

  const sourcesPayload = v.parse(
    v.object({
      sources: v.array(
        v.object({
          id: v.string(),
          defaultQuery: v.string(),
          supportsUrl: v.boolean(),
        }),
      ),
      context: v.object({
        trackName: v.nullable(v.string()),
        canUpload: v.boolean(),
      }),
    }),
    await api.get(`/playlists/jobs/${jobId}/manual-search/sources?mode=missing`),
  );
  const ytdlp = sourcesPayload.sources.find((source) => source.id === "ytdlp");
  assert.ok(ytdlp);
  assert.equal(ytdlp.defaultQuery, "Slowdive Manual Search URL Test");
  assert.equal(ytdlp.supportsUrl, true);
  assert.equal(sourcesPayload.context.trackName, "Manual Search URL Test");
  assert.equal(sourcesPayload.context.canUpload, true);

  const route = `/playlists/jobs/${jobId}/manual-search`;
  const textSearch = v.parse(
    v.object({
      results: v.array(
        v.object({
          id: v.string(),
          title: v.string(),
          previewable: v.boolean(),
          externalUrl: v.nullable(v.string()),
        }),
      ),
    }),
    await api.post(route, {
      mode: "missing",
      sourceId: "ytdlp",
      input: `${release.artist} ${sample.title}`,
    }),
  );
  const matched = textSearch.results.find(
    (entry) => entry.title === sample.title && entry.externalUrl,
  );
  assert.ok(matched?.externalUrl);
  assert.equal(matched.previewable, true);

  const urlSearch = v.parse(
    v.object({
      sessionId: v.string(),
      results: v.array(v.object({ id: v.string(), title: v.string(), previewable: v.boolean() })),
    }),
    await api.post(route, {
      mode: "missing",
      sourceId: "ytdlp",
      input: matched.externalUrl,
    }),
  );
  assert.equal(urlSearch.results.length, 1);
  const directPick = urlSearch.results[0];
  assert.ok(directPick);
  assert.equal(directPick.previewable, true);

  const previewRes = await fetch(
    `${api.base}/api${route}/preview?${new URLSearchParams({
      sessionId: urlSearch.sessionId,
      resultId: directPick.id,
      token: api.token ?? "",
    })}`,
    { headers: { range: "bytes=0-15" } },
  );
  assert.equal(previewRes.status, 206);
  assert.equal((await previewRes.arrayBuffer()).byteLength, 16);

  await api.post(`${route}/select`, {
    sessionId: urlSearch.sessionId,
    resultId: directPick.id,
  });
  await until("the URL-selected file to be imported", async () => statusOf(jobId) === "done");

  const { jobId: uploadJobId } = v.parse(
    v.object({ jobId: v.string() }),
    await api.post("/library/downloads/track", {
      artistName: "Slowdive",
      trackName: "Manual Upload Test",
    }),
  );
  await until("the second missing track to fail", async () => statusOf(uploadJobId) === "failed");

  const librarySearch = v.parse(
    v.object({ files: v.array(v.object({ fileId: v.number() })) }),
    await api.get(`/playlists/jobs/${uploadJobId}/library-files?q=Come%20Together`),
  );
  const libraryFileId = librarySearch.files[0]?.fileId;
  assert.ok(libraryFileId);
  const libraryStreamRes = await fetch(
    `${api.base}/api/playlists/jobs/${uploadJobId}/library-files/${libraryFileId}/stream?${new URLSearchParams({ token: api.token ?? "" })}`,
    { headers: { range: "bytes=0-15" } },
  );
  assert.equal(libraryStreamRes.status, 206);
  assert.equal((await libraryStreamRes.arrayBuffer()).byteLength, 16);

  const flacBytes = await readFile(
    path.join(paths.world, WORLD_RELEASES, release.name, sample.name),
  );
  const uploadRes = await fetch(
    `${api.base}/api/playlists/jobs/${uploadJobId}/upload-file?filename=${encodeURIComponent(sample.name)}&mode=missing`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${api.token ?? ""}`,
        "content-type": "audio/flac",
      },
      body: flacBytes,
    },
  );
  assert.equal(uploadRes.status, 200, await uploadRes.text());
  assert.equal(statusOf(uploadJobId), "done");
});

test("a failed standalone request can stop daily searches from Activity", async () => {
  await leaveOn((source) => source === "ytdlp");
  const { jobId } = v.parse(
    v.object({ jobId: v.string() }),
    await api.post("/library/downloads/track", {
      artistName: "Slowdive",
      trackName: "Beyond Eden",
    }),
  );
  const status = () =>
    aurralRows("SELECT status FROM download_jobs WHERE id = ?", jobId)[0]?.status;
  await until("the track to fail", async () => status() === "failed");
  const { items } = v.parse(
    v.object({
      items: v.array(
        v.object({ jobId: v.nullable(v.string()), canStopWatching: v.optional(v.boolean()) }),
      ),
    }),
    await api.get("/requests/items?view=recent&q=Beyond%20Eden"),
  );
  assert.equal(items.find((item) => item.jobId === jobId)?.canStopWatching, true);
  await api.post(`/playlists/jobs/${jobId}/cancel`);
  assert.equal(status(), "cancelled");
});

async function downloadsThrough(
  source: Source,
  recordedAs: string,
  release: ReturnType<typeof worldRelease>,
) {
  await leaveOn((candidate) => candidate === source);
  assert.deepEqual(aurralRows("SELECT id FROM download_jobs WHERE album_mbid = ?", release.id), []);
  await api.post("/library/albums/request", {
    albumMbid: release.id,
    albumName: release.album,
    artistMbid: release.artistId,
    artistName: release.artist,
  });
  const jobs = await until(
    `${release.name} to finish downloading`,
    async () => {
      const found = aurralRows(
        "SELECT status, download_source, error FROM download_jobs WHERE album_mbid = ?",
        release.id,
      );
      const settled = found.every((job) => FINISHED.includes(String(job.status)));
      return found.length >= release.files.length && settled && found;
    },
    280_000,
  );
  assert.deepEqual(
    jobs.filter((job) => job.status !== "done"),
    [],
  );
  const carriers = jobs.filter((job) => job.download_source);
  assert.ok(carriers.length > 0);
  for (const job of carriers) assert.equal(job.download_source, recordedAs);
}

JOURNEYS.forEach(({ source, recordedAs }, index) => {
  test.skipIf(!available(source))(`a requested album downloads through ${source}`, () =>
    downloadsThrough(source, recordedAs, worldRelease(index)),
  );
});

test.skipIf(!available("lidarr"))("an album titled only in a symbol downloads through lidarr", () =>
  downloadsThrough("lidarr", "plugin:lidarr", worldAlbum("✝")),
);

test.skipIf(!has("lidarr", "slskd"))(
  "a Lidarr miss leaves an exclusive album monitored without falling back to Soulseek",
  async () => {
    await leaveOn((source) => source === "lidarr" || source === "slskd");
    const exclusive = (enabled: boolean) =>
      api.put("/plugins/lidarr", { settings: { "aurral.exclusiveAlbums": enabled } });
    const albumMbid = "6827887f-d53d-3c73-b63f-155379cc005c";
    await exclusive(true);
    try {
      await api.post("/library/albums/request", {
        albumMbid,
        albumName: "Mwandishi",
        artistName: "Herbie Hancock",
        artistMbid: "27613b78-1b9d-4ec3-9db5-fa0743465fdd",
      });
      const jobs = await until(
        "Lidarr to finish searching",
        async () => {
          const rows = aurralRows(
            "SELECT status, error FROM download_jobs WHERE album_mbid = ?",
            albumMbid,
          );
          return (
            rows.length === 3 && rows.every((row) => FINISHED.includes(String(row.status))) && rows
          );
        },
        280_000,
      );
      for (const job of jobs) {
        assert.equal(job.status, "failed");
        assert.match(String(job.error), /Lidarr found nothing/);
      }
      const albums = await getJson(
        `${local(ports.lidarr)}/api/v1/album?foreignAlbumId=${albumMbid}`,
        { headers: { "x-api-key": LIDARR_API_KEY } },
      );
      assert.deepEqual(v.parse(v.array(v.object({ monitored: v.boolean() })), albums), [
        { monitored: true },
      ]);
    } finally {
      await exclusive(false);
    }
  },
);

async function requestPlaylistTrack(
  release: ReturnType<typeof worldRelease>,
  albumName: string,
  index = 0,
) {
  const tracks = v.parse(
    v.array(v.object({ mbid: v.string(), title: v.string() })),
    await api.get(`/artists/release-group/${release.id}/tracks`),
  );
  const track = tracks[index];
  assert.ok(track);
  await api.post("/playlists/static-playlists", {
    name: track.title,
    tracks: [
      {
        artistName: release.artist,
        artistMbid: release.artistId,
        trackName: track.title,
        trackMbid: track.mbid,
        albumName,
        albumMbid: release.id,
      },
    ],
  });
  return track;
}

test("a playlist track lands on the album that lists its recording when the source names another", async () => {
  const release = worldRelease(JOURNEYS.length);
  await leaveOn((source) => source === "ytdlp");
  const track = await requestPlaylistTrack(release, "A sampler nobody pressed");
  const jobs = await until(
    `${track.title} to finish downloading`,
    async () => {
      const found = aurralRows(
        "SELECT status, album_name, album_mbid, track_mbid FROM download_jobs WHERE track_name = ? AND artist_name = ?",
        track.title,
        release.artist,
      );
      const settled = found.every((job) => FINISHED.includes(String(job.status)));
      return found.length > 0 && settled && found;
    },
    280_000,
  );
  for (const job of jobs) {
    assert.deepEqual(job, {
      status: "done",
      album_name: release.album,
      album_mbid: release.id,
      track_mbid: track.mbid,
    });
  }
});

async function finishedPlaylistJob(track: Awaited<ReturnType<typeof requestPlaylistTrack>>) {
  return until(
    `${track.title} to finish downloading`,
    async () => {
      const [found] = aurralRows(
        "SELECT status, download_source FROM download_jobs WHERE track_mbid = ?",
        track.mbid,
      );
      return found && FINISHED.includes(String(found.status)) && found;
    },
    280_000,
  );
}

const sourceVideoIdFor = (release: ReturnType<typeof worldRelease>, track = 0) => {
  const index = readWorldManifest(paths.world).findIndex(({ id }) => id === release.id);
  assert.ok(index >= 0);
  return worldSongId(index, track);
};

const playlistSourceJob = (trackName: string) =>
  until(
    `${trackName} to finish downloading`,
    async () => {
      const [found] = aurralRows(
        "SELECT status, download_source, source_video_id, final_path FROM download_jobs WHERE track_name = ?",
        trackName,
      );
      return found && FINISHED.includes(String(found.status)) && found;
    },
    280_000,
  );

test("a playlist track with a source video ID downloads that exact video", async () => {
  await leaveOn((source) => source === "ytdlp");
  const release = worldRelease(10);
  const sample = release.files[0];
  assert.ok(sample);
  const sourceVideoId = sourceVideoIdFor(release);
  const trackName = "Wrong Title For Exact Video Lookup";
  await api.post("/playlists/static-playlists", {
    name: trackName,
    tracks: [
      {
        artistName: release.artist,
        trackName,
        albumName: "Wrong Album",
        durationMs: sample.durationMs,
        sourceVideoId,
      },
    ],
  });
  const job = await playlistSourceJob(trackName);
  assert.equal(job.status, "done");
  assert.equal(job.download_source, "ytdlp");
  assert.equal(job.source_video_id, sourceVideoId);
  assert.ok(job.final_path);
});

test("a playlist track falls back to a text search when its source video is gone", async () => {
  await leaveOn((source) => source === "ytdlp");
  const release = worldRelease(11);
  const sample = release.files[0];
  assert.ok(sample);
  const missingVideoId = "missing0000";
  await api.post("/playlists/static-playlists", {
    name: "Missing source video fallback",
    tracks: [
      {
        artistName: release.artist,
        trackName: sample.title,
        albumName: release.album,
        durationMs: sample.durationMs,
        sourceVideoId: missingVideoId,
      },
    ],
  });
  const job = await playlistSourceJob(sample.title);
  assert.equal(job.status, "done");
  assert.equal(job.download_source, "ytdlp");
  assert.equal(job.source_video_id, missingVideoId);
  assert.ok(job.final_path);
});

test.skipIf(!available("slskd"))(
  "a playlist track imports the renamed slskd download and leaves the same-sized original alone",
  async () => {
    const release = worldRelease(JOURNEYS.length + 1);
    const [file] = release.files;
    assert.ok(file);
    const folder = path.join(paths.downloads, "slskd", "complete", release.name);
    const original = path.join(folder, file.name);
    const decoy = Buffer.alloc(file.size);
    await mkdir(folder, { recursive: true });
    await writeFile(original, decoy, { flag: "wx" });
    await leaveOn((source) => source === "slskd");
    const track = await requestPlaylistTrack(release, release.album);
    assert.equal(track.title, file.title);
    const job = await finishedPlaylistJob(track);
    assert.deepEqual(job, { status: "done", download_source: "slskd" });
    assert.deepEqual(await readdir(folder), [file.name]);
    assert.deepEqual(await readFile(original), decoy);
  },
);

test.skipIf(!available("qbittorrent"))(
  "each playlist track downloads only its file from the same scene release",
  async () => {
    const release = worldAlbum("Get Ready");
    await leaveOn((source) => source === "qbittorrent");
    const downloaded = async () =>
      (await readdir(path.join(paths.downloads, "qbittorrent", release.name)))
        .filter((file) => file.endsWith(".flac"))
        .sort();
    const kept: string[] = [];
    for (const index of [5, 1]) {
      const track = await requestPlaylistTrack(release, release.album, index);
      const job = await finishedPlaylistJob(track);
      assert.deepEqual(job, { status: "done", download_source: "qbittorrent" });
      const name = release.files[index]?.name;
      assert.ok(name);
      kept.push(name);
      assert.deepEqual(await downloaded(), kept.toSorted());
    }

    const base = local(ports.qbittorrent);
    const login = await fetch(`${base}/api/v2/auth/login`, {
      method: "POST",
      headers: { referer: base },
      body: new URLSearchParams(LOGIN),
    });
    const torrents = v.parse(
      v.array(v.object({ name: v.string(), seeding_time_limit: v.number() })),
      await getJson(`${base}/api/v2/torrents/info`, {
        headers: {
          cookie: login.headers.getSetCookie()[0]?.split(";")[0] ?? "",
        },
      }),
    );
    assert.equal(
      torrents.find((torrent) => torrent.name === release.name)?.seeding_time_limit,
      600,
      "the torrent carries the seed time Prowlarr has for its indexer",
    );
  },
);

test.skipIf(!available("qbittorrent"))(
  "a release labelled MP3 is never grabbed for a profile without MP3",
  async () => {
    const release = lossyRelease();
    const { qualityProfile } = v.parse(
      v.object({ qualityProfile: v.unknown() }),
      await api.get("/settings"),
    );
    await api.post("/settings", {
      qualityProfile: { enabled: ["flac-hires", "flac-standard"], cutoff: "flac-standard" },
    });
    try {
      await leaveOn((source) => source === "qbittorrent");
      await api.post("/library/albums/request", {
        albumMbid: release.id,
        albumName: release.album,
        artistMbid: release.artistId,
        artistName: release.artist,
      });
      const jobs = await until(
        `${release.name} to be given up on`,
        async () => {
          const found = aurralRows(
            "SELECT status FROM download_jobs WHERE album_name = ? AND artist_name = ?",
            release.album,
            release.artist,
          );
          const settled = found.every((job) => FINISHED.includes(String(job.status)));
          return found.length >= release.files.length && settled && found;
        },
        280_000,
      );
      assert.deepEqual(
        jobs.filter((job) => job.status !== "failed"),
        [],
      );
    } finally {
      await api.post("/settings", { qualityProfile: qualityProfile ?? null });
    }
  },
);

test.skipIf(!has("webhooks", "gotify"))(
  "the webhook and Gotify hear a request made and filled",
  async () => {
    const release = worldAlbum("Rumours");
    const { album, artist } = release;
    await downloadsThrough("ytdlp", "ytdlp", release);
    const notices = [
      `Album requested: ${album} by ${artist}`,
      `Album available: ${album} by ${artist}`,
    ];
    await until("the webhook to hear both", async () => {
      const received = v.parse(
        v.array(v.looseObject({ body: v.string() })),
        await getJson(`${local(ports.webhookSink)}/requests`),
      );
      return notices.every((notice) => received.some(({ body }) => body.includes(notice)));
    });
    await until("Gotify to show both", async () => {
      const { messages } = v.parse(
        v.object({ messages: v.array(v.looseObject({ message: v.string() })) }),
        await getJson(`${local(ports.gotify)}/message?limit=200`, {
          headers: {
            authorization: `Basic ${Buffer.from(`${LOGIN.username}:${LOGIN.password}`).toString("base64")}`,
          },
        }),
      );
      return notices.every((notice) => messages.some(({ message }) => message.includes(notice)));
    });
  },
);

test("a browser finds a song, downloads it, plays it and records history", async () => {
  await leaveOn((source) => source === "ytdlp");
  const { playFromSearch } = await import("./browser.ts");
  await playFromSearch();
});
