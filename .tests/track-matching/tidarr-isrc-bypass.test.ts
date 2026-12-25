import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { IAudioMetadata, ICommonTagsResult } from "music-metadata";
import { beforeEach, test, vi } from "vite-plus/test";
import { audioMetadata } from "../download/fixtures.ts";
import { assignDownloadedAlbumFiles } from "../../backend/services/albumReleaseAssignment.ts";
import { lookupIds } from "../../backend/services/providers/metadataProvider.ts";
import type { ReleaseManifest } from "../../backend/services/releaseManifest.ts";
import { checkAudioIntegrity } from "../../backend/services/trackMatching/audioIntegrity.ts";
import {
  POST_DOWNLOAD_DECISIONS,
  selectVerifiedDownloadedFile,
  validateDownloadedTrackFile,
} from "../../backend/services/trackMatching/postDownloadValidator.ts";
import { judgeRelease } from "../../backend/services/trackMatching/releaseJudge.ts";

vi.mock("../../backend/services/providers/metadataProvider.ts", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../backend/services/providers/metadataProvider.ts")
  >()),
  lookupIds: vi.fn(),
}));

vi.mock("../../backend/services/trackMatching/audioIntegrity.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../backend/services/trackMatching/audioIntegrity.ts")>();
  return {
    ...actual,
    checkAudioIntegrity: vi.fn(actual.checkAudioIntegrity),
  };
});

vi.mock("../../backend/services/trackMatching/releaseJudge.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../backend/services/trackMatching/releaseJudge.ts")>();
  return {
    ...actual,
    judgeRelease: vi.fn(actual.judgeRelease),
  };
});

const FIRST_MBID = "11111111-1111-4111-8111-111111111111";
const SECOND_MBID = "22222222-2222-4222-8222-222222222222";
const OTHER_MBID = "33333333-3333-4333-8333-333333333333";

const execFileAsync = promisify(execFile);

const stubAudioFile = async (filePath: string) => {
  await writeFile(filePath, "");
  await truncate(filePath, 40_000_000);
};

const makeRealFlac = async (
  filePath: string,
  tags: { title: string; artist: string; album: string; track: number; isrc?: string },
  durationSec: number,
) => {
  const metadataArgs = [
    "-metadata",
    `title=${tags.title}`,
    "-metadata",
    `artist=${tags.artist}`,
    "-metadata",
    `album=${tags.album}`,
    "-metadata",
    `track=${tags.track}`,
    ...(tags.isrc ? ["-metadata", `ISRC=${tags.isrc}`] : []),
  ];
  await execFileAsync("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=f=440",
    "-t",
    String(durationSec),
    "-c:a",
    "flac",
    ...metadataArgs,
    filePath,
  ]);
};

const makeTags = (
  title: string,
  trackNumber: number,
  durationSec: number,
  extra: Partial<ICommonTagsResult> = {},
): IAudioMetadata =>
  audioMetadata({
    common: {
      title,
      artist: "The Band",
      album: "Album",
      trackNumber,
      ...extra,
    },
    format: {
      tagTypes: [],
      trackInfo: [],
      duration: durationSec,
      lossless: true,
      sampleRate: 44100,
      bitsPerSample: 16,
      container: "FLAC",
    },
  });

const twoTrackManifest = (): ReleaseManifest => ({
  releaseMbid: "release-1",
  releaseGroupMbid: "group-1",
  title: "Album",
  artistNames: ["The Band"],
  compilation: false,
  secondaryTypes: [],
  tracks: [
    {
      title: "First Song",
      artists: ["The Band"],
      artistAliases: [],
      durationMs: 20_000,
      pressingDurationsMs: [],
      trackNumber: 1,
      discNumber: 1,
      recordingMbid: FIRST_MBID,
      recordingMbidAliases: [],
    },
    {
      title: "Second Song",
      artists: ["The Band"],
      artistAliases: [],
      durationMs: 20_000,
      pressingDurationsMs: [],
      trackNumber: 2,
      discNumber: 1,
      recordingMbid: SECOND_MBID,
      recordingMbidAliases: [],
    },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
});

test("Tidarr album downloads with matching ISRCs skip releaseJudge and ffmpeg integrity decode", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-tidarr-isrc-album-"));
  try {
    const firstPath = join(root, "09 Completely Different Name (Live).flac");
    const secondPath = join(root, "04 Another Title.flac");
    await makeRealFlac(
      firstPath,
      {
        title: "Completely Different Name (Live)",
        artist: "Someone Else",
        album: "Remastered Edition",
        track: 9,
        isrc: "XXTID2600001",
      },
      5,
    );
    await makeRealFlac(
      secondPath,
      {
        title: "Another Title",
        artist: "Someone Else",
        album: "Remastered Edition",
        track: 4,
        isrc: "XXTID2600002",
      },
      5,
    );
    vi.mocked(lookupIds).mockResolvedValue(
      new Map([
        ["isrc:XXTID2600001", { trackMbid: FIRST_MBID, albumMbid: null, artistMbid: null }],
        ["isrc:XXTID2600002", { trackMbid: SECOND_MBID, albumMbid: null, artistMbid: null }],
      ]),
    );

    const manifest = twoTrackManifest();
    const jobs = [
      {
        id: "job-1",
        trackName: "First Song",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 20_000,
        trackNumber: 1,
        discNumber: 1,
        trackMbid: FIRST_MBID,
      },
      {
        id: "job-2",
        trackName: "Second Song",
        artistName: "The Band",
        albumName: "Album",
        durationMs: 20_000,
        trackNumber: 2,
        discNumber: 1,
        trackMbid: SECOND_MBID,
      },
    ];

    const result = await assignDownloadedAlbumFiles({
      jobs,
      filePaths: [firstPath, secondPath],
      source: "tidarr",
      manifest,
    });

    assert.deepEqual(
      result.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [
        ["job-1", firstPath],
        ["job-2", secondPath],
      ],
    );
    assert.deepEqual(result.rejected, []);
    assert.equal(vi.mocked(judgeRelease).mock.calls.length, 0);
    assert.equal(vi.mocked(checkAudioIntegrity).mock.calls.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Tidarr hybrid album pairs ISRC-matched tracks directly while judging tracks without ISRC", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-tidarr-hybrid-"));
  try {
    const firstPath = join(root, "01 First Song (Remaster).flac");
    const secondPath = join(root, "02 Second Song.flac");
    await stubAudioFile(firstPath);
    await stubAudioFile(secondPath);
    const parsed = new Map([
      // 45s duration gap would normally fail the release judge, but its ISRC matches.
      [firstPath, makeTags("First Song (Live Remaster)", 1, 65, { isrcs: ["XXTID2600011"] })],
      [secondPath, makeTags("Second Song", 2, 20)],
    ]);
    vi.mocked(lookupIds).mockResolvedValue(
      new Map([
        ["isrc:XXTID2600011", { trackMbid: FIRST_MBID, albumMbid: null, artistMbid: null }],
      ]),
    );

    const result = await assignDownloadedAlbumFiles({
      jobs: [
        {
          id: "job-1",
          trackName: "First Song",
          artistName: "The Band",
          albumName: "Album",
          durationMs: 20_000,
          trackNumber: 1,
          discNumber: 1,
          trackMbid: FIRST_MBID,
        },
        {
          id: "job-2",
          trackName: "Second Song",
          artistName: "The Band",
          albumName: "Album",
          durationMs: 20_000,
          trackNumber: 2,
          discNumber: 1,
          trackMbid: SECOND_MBID,
        },
      ],
      filePaths: [firstPath, secondPath],
      source: "tidarr",
      manifest: twoTrackManifest(),
      parseAudio: async (filePath) => {
        const entry = parsed.get(filePath);
        assert.ok(entry);
        return entry;
      },
    });

    assert.deepEqual(
      result.accepted.map(({ jobId, filePath }) => [jobId, filePath]),
      [
        ["job-1", firstPath],
        ["job-2", secondPath],
      ],
    );
    assert.deepEqual(result.rejected, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Tidarr single-track selection skips releaseJudge and ffmpeg when ISRC matches, with or without release manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-tidarr-single-"));
  try {
    const firstPath = join(root, "01 Other.flac");
    const secondPath = join(root, "07 Different Title.flac");
    await makeRealFlac(
      firstPath,
      { title: "Other", artist: "The Band", album: "Album", track: 1, isrc: "XXTID2600021" },
      5,
    );
    await makeRealFlac(
      secondPath,
      {
        title: "Different Title (Live)",
        artist: "Guest",
        album: "Album",
        track: 7,
        isrc: "XXTID2600022",
      },
      5,
    );
    vi.mocked(lookupIds).mockResolvedValue(
      new Map([
        ["isrc:XXTID2600021", { trackMbid: FIRST_MBID, albumMbid: null, artistMbid: null }],
        ["isrc:XXTID2600022", { trackMbid: SECOND_MBID, albumMbid: null, artistMbid: null }],
      ]),
    );

    const request = {
      artistName: "The Band",
      trackName: "Second Song",
      albumName: "Album",
      durationMs: 20_000,
      trackNumber: 2,
      discNumber: 1,
      recordingMbid: SECOND_MBID,
    };

    for (const release of [twoTrackManifest(), null]) {
      vi.mocked(judgeRelease).mockClear();
      vi.mocked(checkAudioIntegrity).mockClear();
      const selection = await selectVerifiedDownloadedFile({
        request,
        filePaths: [firstPath, secondPath],
        source: "tidarr",
        options: { release },
      });
      assert.equal(selection.filePath, secondPath);
      assert.equal(selection.isrcRecordingMbid, SECOND_MBID);
      assert.equal(selection.validation?.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
      assert.equal(vi.mocked(judgeRelease).mock.calls.length, 0);
      assert.equal(vi.mocked(checkAudioIntegrity).mock.calls.length, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("non-Tidarr sources and mismatched ISRCs still go through the normal judge and ffmpeg decode", async () => {
  const root = await mkdtemp(join(tmpdir(), "aurral-tidarr-guard-"));
  try {
    const flacPath = join(root, "01 First Song.flac");
    await makeRealFlac(
      flacPath,
      { title: "First Song", artist: "The Band", album: "Album", track: 1, isrc: "XXTID2600031" },
      5,
    );

    // Soulseek with matching ISRC still runs full validation + ffmpeg decode.
    const soulseekResult = await validateDownloadedTrackFile({
      request: {
        artistName: "The Band",
        trackName: "First Song",
        albumName: "Album",
        durationMs: 5_000,
        trackNumber: 1,
        recordingMbid: FIRST_MBID,
      },
      filePath: flacPath,
      source: "soulseek",
      options: { isrcRecordingMbid: FIRST_MBID },
    });
    assert.equal(soulseekResult.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
    assert.equal(vi.mocked(checkAudioIntegrity).mock.calls.length, 1);

    // Tidarr with a mismatched ISRC is rejected (never bypassed).
    vi.mocked(checkAudioIntegrity).mockClear();
    const mismatchResult = await validateDownloadedTrackFile({
      request: {
        artistName: "The Band",
        trackName: "First Song",
        albumName: "Album",
        durationMs: 5_000,
        trackNumber: 1,
        recordingMbid: FIRST_MBID,
      },
      filePath: flacPath,
      source: "tidarr",
      options: { isrcRecordingMbid: OTHER_MBID },
    });
    assert.equal(mismatchResult.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
    assert.equal(mismatchResult.valid, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
