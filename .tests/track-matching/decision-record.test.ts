import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  selectPartialAlbumFolder,
  selectSoulseekAlbumFolder,
} from "../../backend/services/albumReleaseSearch.ts";
import {
  buildDeemixAlbumSearchQueries,
  buildDeemixSearchQueries,
} from "../../backend/services/downloadJobs/deemixSearch.ts";
import {
  buildAlbumSearchTiers,
  buildTrackSearchTiers,
} from "../../backend/services/downloadJobs/trackSearchQueries.ts";
import {
  buildUsenetSearchQueries,
  rankUsenetReleases,
} from "../../backend/services/downloadJobs/usenetReleaseSearch.ts";
import {
  buildSourceCandidates,
  usableEvaluationEntries,
} from "../../backend/services/trackMatching/index.ts";
import { verifyDownloadedRecording } from "../../backend/services/trackMatching/nativeMatcher.ts";
import { loadFixtureSet, type Fixture, type FixtureFile } from "./fixture-corpus.ts";

// What Aurral searches for and which results it takes, in which order, for every recorded
// set of candidates. The corpus says whether a decision is right. This says that it is the
// same one as before. RECORD_DECISIONS=1 records them again after an intended change.
const RECORD = new URL("./fixtures/decisions.jsonl", import.meta.url);

type SourceRelease = {
  release_mbid: string;
  title: string;
  artist_credit: string;
  secondary_types: string[];
  tracks: {
    recording_mbid: string;
    title: string;
    artist_credit: string;
    artist_aliases?: string[];
    duration_ms: number;
    position: number;
    disc: number;
  }[];
};
const releases = new Map(
  readFileSync(new URL("./fixtures/source-releases.jsonl", import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line): SourceRelease => JSON.parse(line))
    .map((release) => [release.release_mbid, release]),
);

const releaseWith = new Map(
  [...releases.values()].flatMap((release) =>
    release.tracks.map((track) => [track.recording_mbid, release] as const),
  ),
);

const manifestOf = (release: SourceRelease) => ({
  releaseMbid: release.release_mbid,
  releaseGroupMbid: null,
  compilation: false,
  title: release.title,
  artistNames: [release.artist_credit],
  secondaryTypes: release.secondary_types,
  tracks: release.tracks.map((track) => ({
    title: track.title,
    artists: [track.artist_credit || release.artist_credit],
    artistAliases: track.artist_aliases ?? [],
    durationMs: track.duration_ms || null,
    trackNumber: track.position,
    discNumber: track.disc || 1,
    recordingMbid: track.recording_mbid,
    recordingMbidAliases: [],
    pressingDurationsMs: [],
  })),
});

function requestOf({ input }: Fixture, release: SourceRelease | undefined) {
  const wanted = input.expected?.metadata;
  const track =
    release?.tracks.find((entry) => entry.recording_mbid === input.target_recording_mbid) ??
    release?.tracks[0];
  return {
    trackName: wanted?.title ?? track?.title ?? "",
    artistName: wanted?.artist ?? (track?.artist_credit || release?.artist_credit || ""),
    artistAliases: track?.artist_aliases ?? [],
    albumName: release?.title ?? null,
    durationMs: wanted?.duration_ms ?? track?.duration_ms ?? null,
    trackMbid: wanted?.recording_mbid ?? track?.recording_mbid ?? null,
  };
}

const listing = (user: string, { path, duration_ms }: FixtureFile) => ({
  user,
  file: path.replaceAll("/", "\\"),
  size: 30_000_000,
  length: Math.round(duration_ms / 1000),
  slots: 1,
  speed: 1_000_000,
});

async function ranked(source: string, results: Record<string, unknown>[], request: object) {
  const evaluation = await buildSourceCandidates({ source, results, request });
  const order = usableEvaluationEntries(evaluation).map(({ candidateIndex }) => candidateIndex);
  const all = evaluation.evaluations.map(({ candidate, decision, reason }) => [
    decision,
    reason,
    candidate.raw.id ?? `${String(candidate.raw.user)}/${String(candidate.raw.file)}`,
  ]);
  return { order, all };
}

async function decisionsFor(item: Fixture) {
  const {
    release_mbids: [releaseId = ""] = [],
    target_recording_mbid: target,
    observed,
  } = item.input;
  const release = releases.get(releaseId) ?? releaseWith.get(target ?? "");
  const request = requestOf(item, release);
  if (!request.trackName) return null;
  const files = (item.input.folders ?? []).flatMap((folder) =>
    folder.files.map((file) =>
      listing(folder.key, {
        ...file,
        path: `Music/${request.artistName} - ${request.albumName}/${file.path}`,
      }),
    ),
  );
  const offered = (item.input.candidates ?? []).flatMap((candidate) =>
    "metadata" in candidate ? [candidate] : [],
  );
  for (const candidate of item.input.candidates ?? [])
    if ("path" in candidate) files.push(listing(candidate.key, candidate));
  const songs = offered.map(({ key, metadata }) => ({
    id: key,
    title: metadata.title,
    artist: metadata.artist,
    durationMs: metadata.duration_ms,
  }));
  const names = [
    ...songs.map(({ artist, title }) => `${artist} - ${title} FLAC`),
    `${request.artistName} - ${request.trackName} FLAC`,
    `${request.artistName} - Greatest Hits FLAC`,
    `${request.artistName} - ${request.albumName} (2001) [FLAC]`,
  ];
  const manifest = release ? manifestOf(release) : null;
  const jobs = manifest?.tracks.map((track, index) => ({
    id: `job-${index}`,
    trackName: track.title,
    artistName: request.artistName,
    trackNumber: track.trackNumber,
    discNumber: track.discNumber,
    trackMbid: track.recordingMbid,
  }));
  const folders = selectSoulseekAlbumFolder(files, jobs, { manifest });
  return {
    queries: [
      buildTrackSearchTiers(request),
      buildAlbumSearchTiers(request),
      buildUsenetSearchQueries(request, { musicSearch: true }),
      buildUsenetSearchQueries(request, { albumGrab: true }),
      buildDeemixSearchQueries(request),
      buildDeemixAlbumSearchQueries(request),
    ],
    songs: await ranked("ytdlp", songs, request),
    files: await ranked("soulseek", files, request),
    folders: folders.candidates.map((folder) =>
      folder.files.map(({ jobId, file }) => [jobId, file]),
    ),
    downloaded:
      observed &&
      verifyDownloadedRecording(
        {
          title: request.trackName,
          artists: [request.artistName],
          durationMs: request.durationMs,
          recordingMbid: request.trackMbid,
        },
        { ...observed, durationMs: observed.duration_ms, recordingMbid: observed.recording_mbid },
      ).decision,
    partial: selectPartialAlbumFolder(files, jobs, { manifest })?.files.map(({ file }) => file),
    usenet: rankUsenetReleases(
      names.map((title) => ({
        guid: title,
        title,
        size: 300_000_000,
        protocol: "usenet",
        downloadUrl: "http://nzb",
      })),
      request,
    ).map(({ raw, releaseAdmissible, score }) => [raw.guid, releaseAdmissible, score]),
  };
}

const digest = (value: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex")
    .slice(0, 10);

test("every recorded search and match decision stays the same", async () => {
  const decisions: string[] = [];
  let taken = 0;
  for (const item of [...loadFixtureSet("development"), ...loadFixtureSet("acceptance")]) {
    const decided = await decisionsFor(item);
    if (!decided) continue;
    if (decided.songs.order.length + decided.files.order.length + decided.folders.length > 0)
      taken += 1;
    const digests = Object.entries(decided).map(([kind, value]) => [kind, digest(value)]);
    decisions.push(JSON.stringify({ id: item.id, ...Object.fromEntries(digests) }));
  }
  assert.ok(taken > 500, `only ${taken} fixtures have anything to take`);
  if (process.env.RECORD_DECISIONS) writeFileSync(RECORD, `${decisions.join("\n")}\n`);
  const recorded = readFileSync(RECORD, "utf8").trim().split("\n");
  assert.deepEqual(
    decisions.filter((line, index) => line !== recorded[index]),
    [],
  );
  assert.equal(decisions.length, recorded.length);
});
