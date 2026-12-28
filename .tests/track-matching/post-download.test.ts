// The critical invariant: validation reads the ORIGINAL embedded tags, never
// the metadata Aurral is about to write. Real-file cases use ffmpeg to
// generate tagged audio; unit cases inject a parse function.

import type { IAudioMetadata, ICommonTagsResult } from "music-metadata";
import { audioMetadata } from "../download/fixtures.ts";
import { test, afterAll, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateDownloadedTrackFile,
  selectVerifiedDownloadedFile,
  POST_DOWNLOAD_DECISIONS,
} from "../../backend/services/trackMatching/index.ts";
import {
  getAlbumByMbid,
  getRecordingReleases,
  lookupIds,
} from "../../backend/services/providers/metadataProvider.ts";

vi.mock("../../backend/services/providers/metadataProvider.ts", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../backend/services/providers/metadataProvider.ts")
  >()),
  getAlbumByMbid: vi.fn(async () => {
    throw new Error("album not in test catalogue");
  }),
  getRecordingReleases: vi.fn(async () => null),
  lookupIds: vi.fn(),
}));

type ValidationInput = NonNullable<Parameters<typeof validateDownloadedTrackFile>[0]>;
type Tags = Partial<
  Omit<ICommonTagsResult, "trackNumber" | "discNumber" | "title" | "artist" | "album">
> & {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  track?: number;
  disc?: number;
  mbid?: string;
  isrc?: string[];
};

const hasFfmpeg = (() => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const GET_LUCKY = {
  artistName: "Daft Punk",
  trackName: "Get Lucky",
  albumName: "Random Access Memories",
  releaseYear: 2013,
  trackNumber: 8,
  durationMs: 248000,
};

function stubParsed(
  tags: Tags = {},
  durationSec: number = 248,
  format: Partial<IAudioMetadata["format"]> = {},
): IAudioMetadata {
  return audioMetadata({
    common: {
      title: tags.title ?? undefined,
      artist: tags.artist ?? undefined,
      artists: tags.artists,
      album: tags.album ?? undefined,
      year: tags.year,
      trackNumber: tags.track ?? undefined,
      discNumber: tags.disc ?? undefined,
      mbRecordingId: tags.mbid,
      mbReleaseTrackId: tags.mbReleaseTrackId,
      mbReleaseGroupId: tags.mbReleaseGroupId,
      isrcs: tags.isrc,
    },
    format: {
      trackInfo: [],
      tagTypes: [],
      duration: durationSec,
      lossless: format.lossless ?? true,
      sampleRate: format.sampleRate ?? 44100,
      bitsPerSample: format.bitsPerSample ?? 16,
      bitrate: format.bitrate ?? 900000,
      container: format.container,
      codec: format.codec,
    },
  });
}

function stubParseFile(parsed: IAudioMetadata) {
  return async () => parsed;
}

test("original album and folder version evidence blocks an unrequested recording", async () => {
  for (const [album, filePath, variant] of [
    ["Random Access Memories (Acoustic)", "/staging/08 Get Lucky.flac", "acoustic"],
    ["Random Access Memories (Live)", "/staging/08 Get Lucky.flac", "live"],
    ["Random Access Memories (Remixes)", "/staging/08 Get Lucky.flac", "remix"],
    [
      "Random Access Memories",
      "/staging/Daft Punk/Random Access Memories (Karaoke)/08 Get Lucky.flac",
      "karaoke",
    ],
  ] satisfies [unknown, unknown, unknown][]) {
    const result = await validateDownloadedTrackFile({
      request: GET_LUCKY,
      filePath,
      source: "soulseek",
      options: {
        parseFile: stubParseFile(stubParsed({ title: "Get Lucky", artist: "Daft Punk", album })),
      },
    });
    assert.equal(result.valid, false, `${album}/${filePath}`);
    assert.equal(result.blocked, false);
    assert.ok(result.contradictions?.includes(variant), JSON.stringify(result.contradictions));
  }
});

test("an explicitly requested album version and a manual selection keep their identity", async () => {
  const parsed = stubParsed({
    title: "Get Lucky",
    artist: "Daft Punk",
    album: "Random Access Memories (Acoustic)",
  });
  for (const [request, manualSelection] of [
    [{ ...GET_LUCKY, albumName: "Random Access Memories (Acoustic)" }, false],
    [GET_LUCKY, true],
  ] satisfies [unknown, unknown][]) {
    const result = await validateDownloadedTrackFile({
      request,
      filePath: "/staging/Daft Punk/Random Access Memories (Acoustic)/08 Get Lucky.flac",
      source: "soulseek",
      options: { parseFile: stubParseFile(parsed), manualSelection },
    });
    assert.equal(result.valid, true, JSON.stringify(result));
  }
});

test("an exact playlist source ignores title and artist wording", async () => {
  const parsed = stubParsed({ title: "Official Video", artist: "Official Channel" }, 248, {
    lossless: false,
    bitrate: 128000,
    container: "MPEG",
    codec: "MPEG 1 Layer 3",
  });
  const result = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/aaaaaaaaaaa.mp3",
    source: "ytdlp",
    options: { parseFile: stubParseFile(parsed), exactSource: true },
  });
  assert.equal(result.valid, true, JSON.stringify(result));
  assert.equal(result.blocked, false);
  assert.equal(result.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal(result.reason, null);
});

test("an exact playlist source still conflicts on a length gap", async () => {
  const parsed = stubParsed({ title: "Official Video", artist: "Official Channel" }, 60, {
    lossless: false,
    bitrate: 128000,
    container: "MPEG",
    codec: "MPEG 1 Layer 3",
  });
  const result = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/aaaaaaaaaaa.mp3",
    source: "ytdlp",
    options: { parseFile: stubParseFile(parsed), exactSource: true },
  });
  assert.equal(result.valid, false, JSON.stringify(result));
  assert.equal(result.blocked, false);
  assert.equal(result.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(result.contradictions?.includes("duration"));
  assert.match(result.reason ?? "", /shorter than the requested track/);
});

test("release verification keeps the pinned duration even when the original tags match", async () => {
  const result = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/08 Get Lucky.flac",
    source: "soulseek",
    options: {
      release: {
        releaseMbid: "",
        releaseGroupMbid: null,
        title: "Random Access Memories",
        artistNames: ["Daft Punk"],
        compilation: false,
        secondaryTypes: [],
        tracks: [],
      },
      parseFile: stubParseFile(
        stubParsed(
          { title: "Get Lucky", artist: "Daft Punk", album: "Random Access Memories" },
          253,
        ),
      ),
    },
  });
  assert.equal(result.valid, false);
  assert.ok(result.contradictions?.includes("duration"));
});

test("original non-Latin tag contradictions block import even with matching filenames", async () => {
  for (const [trackName, title] of [
    ["Мой", "Мои"],
    ["かみ", "がみ"],
    ["時", "詩"],
    ["愛", "哀"],
    ["Мой любимый город", "Мои любимый город"],
  ] satisfies [unknown, unknown][]) {
    const outcome = await validateDownloadedTrackFile({
      request: { artistName: "X", trackName, durationMs: 200000 },
      filePath: `/staging/${trackName}.flac`,
      source: "plugin:tapes",
      options: { parseFile: stubParseFile(stubParsed({ title, artist: "X" }, 200)) },
    });
    assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED, `${trackName}/${title}`);
    assert.equal(outcome.valid, false);
  }
});

test("only slskd's duplicate suffix is ignored when checking the downloaded title", async () => {
  const validate = (title: string, source = "soulseek") =>
    validateDownloadedTrackFile({
      request: GET_LUCKY,
      filePath: `/staging/08 - ${title}_639329640416149399.flac`,
      source,
      options: {
        parseFile: stubParseFile(stubParsed({ title: "Get Lucky", artist: "Daft Punk" }, 248)),
      },
    });
  assert.equal((await validate("Get Lucky")).valid, true);
  assert.ok((await validate("Lose Yourself to Dance")).contradictions?.includes("filename-title"));
  assert.ok(
    (await validate("Get Lucky", "plugin:tapes")).contradictions?.includes("filename-title"),
  );
});

test("a non-Latin filename contradiction blocks matching original tags", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: { artistName: "X", trackName: "Мой любимый город", durationMs: 200000 },
    filePath: "/staging/01 - Мои любимый город.flac",
    source: "soulseek",
    options: {
      parseFile: stubParseFile(stubParsed({ title: "Мой любимый город", artist: "X" }, 200)),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
});

test("downloaded version suffixes retain the original title and filename evidence", async () => {
  for (const [artistName, trackName, title, filename] of [
    [
      "Queen",
      "Bohemian Rhapsody",
      "Bohemian Rhapsody - Remastered 2011",
      "Queen - Bohemian Rhapsody - Remastered 2011.flac",
    ],
    [
      "Artist Name",
      "Wide Awake Tonight - Radio Edit",
      "Wide Awake Tonight - Radio Edit",
      "11 - Artist Name - Wide Awake Tonight - Radio Edit.flac",
    ],
    ["X", "がみ - Radio Edit", "か\u3099み - Radio Edit", "X - がみ - Radio Edit.flac"],
    ["Beyonce", "Halo", "Halo", "Beyoncé - Halo.flac"],
    ["Beyonce", "Halo", "Halo - Remastered 2011", "Beyoncé - Halo - Remastered 2011.flac"],
  ] satisfies [unknown, unknown, unknown, unknown][]) {
    const outcome = await validateDownloadedTrackFile({
      request: { artistName, trackName, durationMs: 200000 },
      filePath: `/staging/${filename}`,
      source: "soulseek",
      options: { parseFile: stubParseFile(stubParsed({ title, artist: artistName }, 200)) },
    });
    assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, filename);
  }
});

test("release selection keeps distinct non-Latin siblings separate", async () => {
  const parsed = new Map([
    ["/staging/01 कि.flac", stubParsed({ title: "कि", artist: "X", track: 1 }, 200)],
    ["/staging/02 की.flac", stubParsed({ title: "की", artist: "X", track: 2 }, 200)],
  ]);
  const outcome = await selectVerifiedDownloadedFile({
    request: {
      artistName: "X",
      trackName: "की",
      durationMs: 200000,
      trackNumber: 2,
      albumTrackTitles: ["कि", "की"],
    },
    filePaths: [...parsed.keys()],
    source: "soulseek",
    options: {
      parseFile: async (filePath) => {
        const metadata = parsed.get(filePath);
        assert.ok(metadata);
        return metadata;
      },
    },
  });
  assert.equal(outcome.filePath, "/staging/02 की.flac");
  assert.equal(outcome.validation?.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});

test("a file named only by its track number verifies from its tags", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/Daft Punk - Random Access Memories/08.flac",
    source: "qbittorrent",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          album: "Random Access Memories",
          track: 8,
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal(outcome.valid, true);
});

test("strong original tags and matching duration verify", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/Get Lucky.flac",
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          album: "Random Access Memories",
          track: 8,
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal(outcome.valid, true);
  assert.equal(outcome.blocked, false);
  assert.equal(outcome.parsedTags?.title, "Get Lucky");
  assert.ok(outcome.native?.evidence.includes("artist"));
  assert.ok(outcome.native?.evidence.includes("duration"));
});

test("recording IDs differing only in case verify", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, recordingMbid: "A1234567-0000-4000-8000-000000000000" },
    filePath: "/staging/Get Lucky.flac",
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          mbid: "a1234567-0000-4000-8000-000000000000",
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});

test("a downloaded file tagged as a different album sibling is conflicted", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, trackNumber: 2, albumTrackTitles: ["Other Song", "Get Lucky"] },
    filePath: "/staging/Get Lucky.flac",
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          album: "Random Access Memories",
          track: 1,
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(outcome.contradictions?.includes("sibling-track-index"));

  const secondDisc = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, trackNumber: 2, albumTrackTitles: ["Other Song", "Get Lucky"] },
    filePath: "/staging/Get Lucky.flac",
    source: "soulseek",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          album: "Random Access Memories",
          track: 1,
          disc: 2,
        }),
      ),
    },
  });
  assert.equal(secondDisc.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});

test("a copy from a single or compilation verifies under its own track number", async () => {
  const request = {
    ...GET_LUCKY,
    trackNumber: 8,
    albumTrackTitles: [
      "Give Life Back to Music",
      "The Game of Love",
      "Giorgio by Moroder",
      "Within",
      "Instant Crush",
      "Lose Yourself to Dance",
      "Touch",
      "Get Lucky",
    ],
  };
  for (const [album, track] of [
    ["Get Lucky", 1],
    ["Now That's What I Call Music! 85", 4],
  ] satisfies [unknown, unknown][]) {
    const outcome = await validateDownloadedTrackFile({
      request,
      filePath: "/staging/Get Lucky.flac",
      source: "soulseek",
      options: {
        parseFile: stubParseFile(
          stubParsed({
            title: "Get Lucky",
            artist: "Daft Punk",
            album,
            track,
          }),
        ),
      },
    });
    assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, album);
  }
});

test("filename variants reject a tagged original before import", async () => {
  for (const variant of ["Cover", "Nightcore"]) {
    const outcome = await validateDownloadedTrackFile({
      request: GET_LUCKY,
      filePath: `/staging/Get Lucky (${variant}).flac`,
      source: "soulseek",
      options: {
        parseFile: stubParseFile(
          stubParsed({
            title: "Get Lucky",
            artist: "Daft Punk",
            album: "Random Access Memories",
          }),
        ),
      },
    });
    assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED, variant);
    assert.equal(outcome.valid, false, variant);
  }
});

test("karaoke tags are auto-rejected, never routed to review", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/Get Lucky (Karaoke Version).mp3",
    source: "ytdlp",
    options: {
      parseFile: stubParseFile(
        stubParsed({ title: "Get Lucky (Karaoke Version)", artist: "Daft Punk" }, 248, {
          lossless: false,
          bitrate: 128000,
          container: "MPEG",
          codec: "MPEG 1 Layer 3",
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(outcome.valid, false);
  assert.equal(outcome.blocked, false);
  assert.ok(outcome.contradictions?.includes("karaoke"));
});

test("conflicting embedded recording MBID is a hard conflict", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, recordingMbid: "861f126e-c469-4513-8f7e-9f2d74e7cf36" },
    filePath: "/staging/Get Lucky.flac",
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          mbid: "9ee3918a-06c2-47f1-887f-c4adebe929c9",
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(outcome.contradictions?.includes("recording-mbid-conflict"));
});

test("trackMbid from a resolved download request is checked as recording identity", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, trackMbid: "861f126e-c469-4513-8f7e-9f2d74e7cf36" },
    filePath: "/staging/Get Lucky.flac",
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          mbid: "9ee3918a-06c2-47f1-887f-c4adebe929c9",
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(outcome.contradictions?.includes("recording-mbid-conflict"));
});

test("matching embedded recording MBID verifies even with odd tags", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, recordingMbid: "1a12c321-71cf-4451-8be7-fd68837b1aeb" },
    filePath: "/staging/daft_punk_gl.mp3",
    source: "soulseek",
    options: {
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "Get Lucky 2013",
            artist: "Daft Punk",
            mbid: "1a12c321-71cf-4451-8be7-fd68837b1aeb",
          },
          248,
          { lossless: false, bitrate: 128000, container: "MPEG", codec: "MPEG 1 Layer 3" },
        ),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});

test("strong tags with a near duration go to review, a far one is another recording", async () => {
  const validate = (durationSec: number) =>
    validateDownloadedTrackFile({
      request: GET_LUCKY,
      filePath: "/staging/Get Lucky.flac",
      source: "plugin:tapes",
      options: {
        parseFile: stubParseFile(
          stubParsed(
            { title: "Get Lucky", artist: "Daft Punk", album: "Random Access Memories" },
            durationSec,
          ),
        ),
      },
    });
  const near = await validate(268);
  assert.equal(near.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(near.blocked, true);
  assert.equal(near.reason, "downloaded file is 20.0s longer than the requested track");
  const far = await validate(610);
  assert.equal(far.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(far.blocked, false);
  assert.ok(far.contradictions?.includes("duration"));
});

test("without a requested length, the requested album and track position verify", async () => {
  const validate = (request: ValidationInput["request"], tags: Tags) =>
    validateDownloadedTrackFile({
      request,
      filePath: "/staging/Get Lucky.flac",
      source: "soulseek",
      options: {
        parseFile: stubParseFile(stubParsed({ title: "Get Lucky", artist: "Daft Punk", ...tags })),
      },
    });
  const lengthless = { ...GET_LUCKY, durationMs: null };
  const sameAlbum = { album: "Random Access Memories", track: 8 };

  assert.equal((await validate(lengthless, sameAlbum)).decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  for (const [request, tags] of [
    [lengthless, { ...sameAlbum, disc: 2 }],
    [lengthless, { ...sameAlbum, track: 3 }],
    [lengthless, { ...sameAlbum, album: "Get Lucky" }],
    [{ ...lengthless, trackNumber: null }, sameAlbum],
  ] satisfies [ValidationInput["request"], Tags][]) {
    const outcome = await validate(request, tags);
    assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS, JSON.stringify(tags));
    assert.equal(outcome.reason, "downloaded file has no comparable length");
  }
});

test("an exact title and artist allow another edition's length, a partial title does not", async () => {
  const validate = (
    tags: { title: string; artist: string } | { artist: string; album: string },
    durationSec: number,
    strict: boolean,
  ) =>
    validateDownloadedTrackFile({
      request: GET_LUCKY,
      filePath: "/staging/Get Lucky.flac",
      source: "plugin:tapes",
      options: { parseFile: stubParseFile(stubParsed(tags, durationSec)), strict },
    });
  const strongTags = { title: "Get Lucky", artist: "Daft Punk", album: "Random Access Memories" };
  const partialTitle = { title: "Get Luck", artist: "Daft Punk" };
  const artistOnly = { artist: "Daft Punk", album: "Random Access Memories" };

  assert.equal(
    (await validate(strongTags, 254.2, true)).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  const otherRecording = await validate(strongTags, 258.5, true);
  assert.equal(otherRecording.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(otherRecording.reason, "downloaded file is 10.5s longer than the requested track");

  assert.equal(
    (await validate(partialTitle, 249.5, true)).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  const partialBeyondWindow = await validate(partialTitle, 250.5, true);
  assert.equal(partialBeyondWindow.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(
    partialBeyondWindow.reason,
    "downloaded file is 2.5s longer than the requested track",
  );

  assert.equal(
    (await validate(artistOnly, 249.5, false)).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  const filenameTitle = await validate(artistOnly, 249.5, true);
  assert.equal(filenameTitle.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(filenameTitle.reason, "downloaded file is 1.5s longer than the requested track");
});

test("a YouTube file gets another edition's length only as the artist's own audio upload", async () => {
  const validate = (rawTitle: string, channel: string) =>
    validateDownloadedTrackFile({
      request: GET_LUCKY,
      candidate: {
        provider: { id: "abc123DEF45", uploader: channel },
        raw: { title: rawTitle, channel },
      },
      filePath: "/staging/abc123DEF45.m4a",
      source: "ytdlp",
      options: {
        strict: true,
        parseFile: stubParseFile(
          stubParsed({ title: "Get Lucky", artist: "Daft Punk" }, 252, {
            lossless: false,
            bitrate: 128000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });
  assert.equal(
    (await validate("Get Lucky", "Daft Punk - Topic")).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal(
    (await validate("Daft Punk - Get Lucky (Audio)", "DaftPunkVEVO")).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal(
    (await validate("Daft Punk - Get Lucky (Official Lyric Video)", "Daft Punk")).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal(
    (await validate("Daft Punk - Get Lucky (Official Music Video)", "Daft Punk")).decision,
    POST_DOWNLOAD_DECISIONS.AMBIGUOUS,
  );
  assert.equal(
    (await validate("Daft Punk - Get Lucky (Lyrics)", "Lyrics Channel")).decision,
    POST_DOWNLOAD_DECISIONS.AMBIGUOUS,
  );
});

test("a YouTube title with extra uploader words goes to review instead of importing", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: {
      artistName: "Taylor Swift",
      trackName: "I Know Places (Taylor’s Version)",
      durationMs: 195000,
    },
    candidate: { provider: { id: "abc123DEF45", uploader: "Fan Edits" } },
    filePath: "/staging/abc123DEF45.m4a",
    source: "ytdlp",
    options: {
      parseFile: stubParseFile(
        stubParsed(
          { title: "I Know Places (Taylor's Version Concept)", artist: "Taylor Swift" },
          195,
          { lossless: false, bitrate: 128000, container: "MPEG-4", codec: "AAC" },
        ),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(
    outcome.reason,
    "downloaded file has a title that only partly matches the requested track",
  );
});

test("a version name may repeat the requested release year", async () => {
  const validate = (fileTitle: string) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Culture Club",
        trackName: "Do You Really Want to Hurt Me (dub version)",
        albumName: "Kissing to Be Clever",
        releaseYear: 1982,
        durationMs: 218000,
      },
      candidate: {
        provider: { id: "b7Rv5ZlvkCU", uploader: "Culture Club - Topic" },
        raw: { title: fileTitle, channel: "Culture Club - Topic" },
      },
      filePath: `/staging/${fileTitle.replaceAll(" ", "_")}.m4a`,
      source: "ytdlp",
      options: {
        parseFile: stubParseFile(
          stubParsed({}, 219.823, {
            lossless: false,
            bitrate: 128000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });
  const requestedYear = await validate(
    "Culture Club - Do you really want to hurt me (1982 Dub version)",
  );
  assert.equal(
    requestedYear.decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
    JSON.stringify(requestedYear),
  );
  const anotherYear = await validate(
    "Culture Club - Do you really want to hurt me (1983 Dub version)",
  );
  assert.notEqual(
    anotherYear.decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
    JSON.stringify(anotherYear),
  );
});

test("a known same-recording pressing rescues length alone during single-track verification", async () => {
  const recording = "a1234567-0000-4000-8000-000000000000";
  const otherRecording = "b1234567-0000-4000-8000-000000000000";
  const request = {
    ...GET_LUCKY,
    trackMbid: recording,
    albumMbid: "group",
    releaseMbid: "edition",
  };
  const manifest = {
    releaseMbid: "edition",
    releaseGroupMbid: "group",
    title: "Random Access Memories",
    artistNames: ["Daft Punk"],
    compilation: false,
    secondaryTypes: [],
    tracks: [
      {
        title: "Get Lucky",
        artists: ["Daft Punk"],
        artistAliases: [],
        durationMs: 248000,
        pressingDurationsMs: [254000],
        trackNumber: 8,
        discNumber: 1,
        recordingMbid: recording,
        recordingMbidAliases: [],
      },
    ],
  };
  const validate = (
    tags: Tags,
    source: string,
    options: ValidationInput["options"],
    duration = 254,
  ) =>
    validateDownloadedTrackFile({
      request,
      candidate: { provider: { id: "abc123DEF45" } },
      filePath: "/staging/abc123DEF45.m4a",
      source,
      options: {
        ...options,
        parseFile: stubParseFile(
          stubParsed(tags, duration, {
            lossless: false,
            bitrate: 128000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });
  const tags = { title: "Get Lucky", artist: "Daft Punk" };
  const loadPressingRelease = vi.fn(async () => manifest);
  assert.equal((await validate(tags, "ytdlp", {})).decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(
    (await validate(tags, "ytdlp", { loadPressingRelease })).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal(
    (await validate(tags, "usenet", { release: manifest })).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal((await validate(tags, "ytdlp", { loadPressingRelease }, 256.1)).valid, false);
  assert.equal(
    (
      await validate({ ...tags, mbReleaseGroupId: "different-album" }, "usenet", {
        release: manifest,
      })
    ).valid,
    false,
  );
  assert.equal(
    (
      await validate(tags, "ytdlp", {
        loadPressingRelease: async () => {
          throw new Error("metadata unavailable");
        },
      })
    ).decision,
    POST_DOWNLOAD_DECISIONS.AMBIGUOUS,
  );
  assert.equal(
    (
      await validate(tags, "ytdlp", {
        loadPressingRelease: async () => ({
          ...manifest,
          tracks: manifest.tracks.map((track) => ({ ...track, recordingMbid: otherRecording })),
        }),
      })
    ).valid,
    false,
  );
  loadPressingRelease.mockClear();
  for (const different of [
    { ...tags, title: "Get Lucky (Radio Edit)" },
    { ...tags, title: "Get Lucky (Remix)" },
    { ...tags, mbid: otherRecording },
    { ...tags, artist: "Cover Band" },
  ]) {
    assert.equal((await validate(different, "ytdlp", { loadPressingRelease })).valid, false);
  }
  assert.equal(loadPressingRelease.mock.calls.length, 0);
});

test("a YouTube file's artist comes from the video title when yt-dlp tagged the uploader", async () => {
  const validate = (
    request: { artistName: string; trackName: string; durationMs: number },
    { videoTitle, channel, tags }: { videoTitle: string; channel: string; tags: Tags },
  ) =>
    validateDownloadedTrackFile({
      request,
      candidate: {
        provider: { id: "abc123DEF45", uploader: channel },
        raw: { title: videoTitle, channel },
      },
      filePath: "/staging/abc123DEF45.m4a",
      source: "ytdlp",
      options: {
        parseFile: stubParseFile(
          stubParsed(tags, request.durationMs / 1000, {
            lossless: false,
            bitrate: 128000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });
  const quoted = await validate(
    { artistName: "YOASOBI", trackName: "群青", durationMs: 249000 },
    {
      videoTitle: "YOASOBI「群青」(Gunjou) Lyrics",
      channel: "Lyric Fan",
      tags: { title: "YOASOBI「群青」(Gunjou) Lyrics", artist: "Lyric Fan" },
    },
  );
  assert.equal(quoted.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, quoted.reason ?? "");
  const reversed = await validate(
    { artistName: "Nirvana", trackName: "Come as You Are", durationMs: 219000 },
    {
      videoTitle: "Come as You Are - Nirvana",
      channel: "RockSongs",
      tags: { title: "Nirvana", artist: "Come as You Are" },
    },
  );
  assert.equal(reversed.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, reversed.reason ?? "");
  const relabeled = await validate(
    { artistName: "Nirvana", trackName: "Breed", durationMs: 184000 },
    {
      videoTitle: "Nirvana - Breed (Lyrics)",
      channel: "Lyric Fan",
      tags: { title: "Polly", artist: "Nirvana" },
    },
  );
  assert.notEqual(relabeled.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  const creditedCover = await validate(
    { artistName: "AC/DC", trackName: "Let Me Put My Love Into You", durationMs: 256000 },
    {
      videoTitle: "Six Feet Under - Let Me Put My Love Into You - AC/DC",
      channel: "Metal Uploads",
      tags: { title: "Let Me Put My Love Into You - AC/DC", artist: "Six Feet Under" },
    },
  );
  assert.equal(creditedCover.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  const remix = await validate(
    { artistName: "Slowdance", trackName: "Commies - Avalon Remix", durationMs: 200000 },
    {
      videoTitle: "Commies - Avalon Remix",
      channel: "Slowdance",
      tags: { title: "Commies - Avalon Remix", artist: "Slowdance" },
    },
  );
  assert.equal(remix.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, remix.reason ?? "");
});

test("a recording ID tag only counts as a MusicBrainz ID, including one merged into the requested recording", async () => {
  const requested = "0cf9f95f-70e7-4f2e-8075-5d8ba38dd4a3";
  const merged = "b4f0642e-05c5-4bc4-bf0c-95e67bfb3e99";
  const validate = (mbid: string, request: ValidationInput["request"] = {}) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Nirvana",
        trackName: "Breed",
        durationMs: 183933,
        recordingMbid: requested,
        ...request,
      },
      filePath: "/staging/04 Breed.flac",
      source: "soulseek",
      options: {
        parseFile: stubParseFile(stubParsed({ title: "Breed", artist: "Nirvana", mbid }, 184)),
      },
    });
  assert.equal(
    (await validate("30HCB1FoE77IfGRyNv4eFq")).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal((await validate(merged)).decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(
    (await validate(merged, { recordingMbidAliases: [merged] })).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
});

test("a YouTube Music song can use the recording's known length on its tagged album", async () => {
  const recordingMbid = "f2fbbc03-7dbd-4bca-8019-500b8d954eb6";
  const placement = {
    releaseMbid: "release",
    releaseGroupMbid: "group",
    releaseTitle: "Bridge Over Troubled Water",
    releaseGroupTitle: "Bridge Over Troubled Water",
    status: "Official",
    releaseDate: null,
    firstReleaseDate: null,
    secondaryTypes: [],
    tracks: [{ id: "track", trackNumber: 3, discNumber: 1, durationMs: 175000 }],
  };
  vi.mocked(getRecordingReleases).mockResolvedValue({ placements: [placement], complete: false });
  const validate = (
    album: string,
    duration: number,
    raw: Record<string, unknown> | null = { song: true },
    group?: string,
    title = "Cecilia",
  ) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Simon & Garfunkel",
        trackName: "Cecilia",
        albumName: "The Best Of Simon & Garfunkel",
        durationMs: 176933,
        recordingMbid,
      },
      candidate: raw ? { raw } : null,
      filePath: "/staging/abc123DEF45.m4a",
      source: "ytdlp",
      options: {
        strict: true,
        parseFile: stubParseFile(
          stubParsed(
            { title, artist: "Simon & Garfunkel", album, mbReleaseGroupId: group },
            duration,
            { lossless: false, bitrate: 128000, container: "MPEG-4", codec: "AAC" },
          ),
        ),
      },
    });
  try {
    const matched = await validate("Bridge Over Troubled Water", 174.869);
    assert.equal(matched.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
    assert.equal(matched.actualDurationMs, 174869);
    assert.equal(matched.native?.durationGapMs, 131);
    assert.equal(vi.mocked(getRecordingReleases).mock.calls[0]?.[0], recordingMbid);
    const held = await validate("Bridge Over Troubled Water", 174.869, null);
    assert.equal(held.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
    assert.equal(held.native?.durationGapMs, 131);
    for (const result of [
      await validate("A Different Album", 174.869),
      await validate("A Different Album", 174.869, null),
      await validate("Bridge Over Troubled Water (Live)", 174.869),
      await validate("Bridge Over Troubled Water", 170),
      await validate("Bridge Over Troubled Water", 174.869, { song: false }),
      await validate("Bridge Over Troubled Water", 174.869, { title: "Cecilia (Official Video)" }),
      await validate("Bridge Over Troubled Water", 174.869, null, undefined, "Cecilia (Lyrics)"),
      await validate("Bridge Over Troubled Water", 174.869, null, "different-group"),
    ]) {
      assert.equal(result.valid, false);
    }
  } finally {
    vi.mocked(getRecordingReleases).mockReset();
  }
});

test("tagged Usenet audio can use corroborated official durations when the requested length is an outlier", async () => {
  const placement = (group: string, title: string) => ({
    releaseMbid: `release-${group}`,
    releaseGroupMbid: group,
    releaseTitle: title,
    releaseGroupTitle: title,
    status: "Official",
    releaseDate: null,
    firstReleaseDate: null,
    secondaryTypes: [],
    tracks: [{ id: "track", trackNumber: 2, discNumber: 1, durationMs: 177000 }],
  });
  const recordings = vi.mocked(getRecordingReleases);
  const validate = (album: string, group?: string) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Pink Floyd",
        trackName: "Double O Bo",
        albumName: "1965: Their First Recordings",
        durationMs: 205000,
        recordingMbid: "5f249203-10fb-49c8-814b-d99c08614e74",
      },
      filePath: "/staging/02 Double O Bo.flac",
      source: "usenet",
      options: {
        strict: true,
        parseFile: stubParseFile(
          stubParsed(
            { title: "Double O Bo", artist: "Pink Floyd", album, mbReleaseGroupId: group },
            176.813,
          ),
        ),
      },
    });

  const box = placement("box", "The Early Years: 1965–1972");
  const volume = placement("volume", "Cambridge St/ation");
  try {
    recordings.mockResolvedValue({ complete: true, placements: [box, volume] });
    const result = await validate("The Early Years 1965-1972");
    assert.equal(result.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, result.reason ?? "");
    assert.equal(result.native?.durationGapMs, 187);
    assert.equal((await validate("Unrelated pressing")).valid, false);
    assert.equal((await validate("The Early Years 1965-1972", "another-group")).valid, false);

    recordings.mockResolvedValue({
      complete: true,
      placements: [box, { ...box, releaseMbid: "other" }],
    });
    assert.equal((await validate("The Early Years 1965-1972")).valid, false);
  } finally {
    recordings.mockReset();
  }
});

test("albumless YouTube audio can use corroborated official durations for the same recording", async () => {
  const recordingMbid = "dffc0f9f-ba8a-477b-b684-c766eb3c0759";
  const trackName = "Great Expectation";
  const placement = (group: string, title: string) => ({
    releaseMbid: `release-${group}`,
    releaseGroupMbid: group,
    releaseTitle: title,
    releaseGroupTitle: title,
    status: "Official",
    releaseDate: null,
    firstReleaseDate: null,
    secondaryTypes: [],
    tracks: [{ id: "track", trackNumber: 1, discNumber: 1, durationMs: 173000 }],
  });
  const recordings = vi.mocked(getRecordingReleases);
  const validate = (tagTitle = trackName, tagArtist = "SIENNA SPIRO", videoTitle?: string) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Various Artists",
        artistAliases: ["Sienna Spiro"],
        trackName,
        albumName: "Now That's What I Call Music! 125",
        recordingMbid,
        durationMs: 176266,
      },
      filePath: "/staging/song.m4a",
      source: "ytdlp",
      candidate: videoTitle ? { raw: { title: videoTitle } } : null,
      options: {
        strict: true,
        parseFile: stubParseFile(
          stubParsed({ title: tagTitle, artist: tagArtist }, 174.126, {
            lossless: false,
            bitrate: 128000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });

  try {
    recordings.mockResolvedValue({
      complete: true,
      placements: [placement("single", trackName), placement("album", "Visitor")],
    });
    const result = await validate();
    assert.equal(result.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, result.reason ?? "");
    assert.equal(result.native?.durationGapMs, 1126);
    assert.equal((await validate(trackName, "Another Artist")).valid, false);
    assert.equal((await validate(`${trackName} (Live)`)).valid, false);
    assert.equal(
      (await validate(trackName, "Sienna Spiro", `${trackName} (Official HD Video)`)).valid,
      false,
    );

    recordings.mockResolvedValue({
      complete: true,
      placements: [
        placement("single", trackName),
        placement("live", `${trackName} (Live from the VMAs)`),
      ],
    });
    assert.equal((await validate()).valid, false);
  } finally {
    recordings.mockReset();
  }
});

test("missing runtimes can use two official placements of the requested recording", async () => {
  const albumMbid = "f343df8e-a06d-4341-aa88-89a7f01e5bf8";
  const releaseMbid = "7a663ade-ba88-4e04-8a68-ec31583f9570";
  const recordingMbid = "f184de94-be01-46e9-bbd6-37320d676b35";
  const trackName = "I Saw Mommy Kissing Santa Claus";
  const track = {
    recordingId: recordingMbid,
    title: trackName,
    durationMs: null,
    trackPosition: 1,
    mediumNumber: 1,
    credits: [{ name: "Michael Jackson" }, { name: "The Jackson 5" }],
  };
  const release = { id: releaseMbid, status: "Official", tracks: [track] };
  const placement = (group: string, durationMs: number, status = "Official") => ({
    releaseMbid: `release-${group}`,
    releaseGroupMbid: group,
    releaseTitle: null,
    releaseGroupTitle: null,
    status,
    releaseDate: null,
    firstReleaseDate: null,
    secondaryTypes: [],
    tracks: [{ id: "track", trackNumber: 1, discNumber: 1, durationMs }],
  });
  const album = vi.mocked(getAlbumByMbid);
  const recordings = vi.mocked(getRecordingReleases);
  const setRelease = (value: typeof release) =>
    album.mockResolvedValue({
      releases: [value],
    } as Awaited<ReturnType<typeof getAlbumByMbid>>);
  const validate = (
    tagTitle = trackName,
    artist = "Jackson 5",
    actual = 179.026,
    requested?: number,
  ) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Michael Jackson",
        trackName,
        albumMbid,
        releaseMbid,
        recordingMbid,
        durationMs: requested,
        trackNumber: 1,
      },
      filePath: "/staging/song.m4a",
      source: "ytdlp",
      options: {
        strict: true,
        parseFile: stubParseFile(
          stubParsed({ title: tagTitle, artist }, actual, {
            lossless: false,
            bitrate: 128000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });

  try {
    setRelease(release);
    recordings.mockResolvedValue({
      complete: true,
      placements: [placement("group-a", 179666), placement("group-b", 177400)],
    });
    const result = await validate(`${trackName} (Official Video)`);
    assert.equal(result.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, result.reason ?? "");
    assert.equal(result.native?.durationGapMs, 640);
    assert.equal((await validate(trackName, "Another Artist")).valid, false);
    assert.equal((await validate(`${trackName} (Live)`)).valid, false);
    assert.equal((await validate(trackName, "Jackson 5", 188)).valid, false);
    assert.equal((await validate(trackName, "Jackson 5", 179.026, 188000)).valid, false);

    recordings.mockResolvedValue({
      complete: true,
      placements: [
        placement("group-a", 179666),
        { ...placement("group-a", 179800), releaseMbid: "another-edition" },
        placement("group-b", 179800, "Bootleg"),
      ],
    });
    assert.equal((await validate()).valid, false);

    setRelease({ ...release, tracks: [{ ...track, recordingId: "another-recording" }] });
    assert.equal((await validate()).valid, false);
  } finally {
    album.mockReset();
    recordings.mockReset();
  }
});

test("a file name that puts the artist and album before the title is read by its title", async () => {
  const validate = (fileName: string) =>
    validateDownloadedTrackFile({
      request: { artistName: "Nirvana", trackName: "Drain You", durationMs: 223733 },
      filePath: `/staging/${fileName}`,
      source: "soulseek",
      options: {
        parseFile: stubParseFile(stubParsed({ title: "Drain You", artist: "Nirvana" }, 224)),
      },
    });
  assert.equal(
    (await validate("Nirvana [Nevermind] 08 - Drain You.flac")).decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
  );
  assert.equal(
    (await validate("Nirvana [Nevermind] 05 - Lithium.flac")).decision,
    POST_DOWNLOAD_DECISIONS.CONFLICTED,
  );
});

test("each artist in a multi-artist credit is artist evidence, with or without a leading The", async () => {
  const validate = (artist: string, source: string) =>
    validateDownloadedTrackFile({
      request: { artistName: "Kendrick Lamar", trackName: "Poetic Justice", durationMs: 300000 },
      candidate: {
        provider: { id: "abc123DEF45", uploader: "Kendrick Lamar" },
        raw: { title: "Poetic Justice" },
      },
      filePath: "/staging/abc123DEF45.m4a",
      source,
      options: {
        parseFile: stubParseFile(
          stubParsed({ title: "Poetic Justice", artist }, 300, {
            lossless: false,
            bitrate: 256000,
            container: "MPEG-4",
            codec: "AAC",
          }),
        ),
      },
    });
  for (const credit of [
    "Kendrick Lamar, Drake",
    "Drake & Kendrick Lamar",
    "Kendrick Lamar (ft. Drake)",
    "The Kendrick Lamar",
  ]) {
    assert.equal(
      (await validate(credit, "ytdlp")).decision,
      POST_DOWNLOAD_DECISIONS.VERIFIED,
      credit,
    );
    assert.equal(
      (await validate(credit, "soulseek")).decision,
      POST_DOWNLOAD_DECISIONS.VERIFIED,
      credit,
    );
  }
  assert.equal(
    (await validate("Drake, Rick Ross", "soulseek")).decision,
    POST_DOWNLOAD_DECISIONS.CONFLICTED,
  );
});

test("review reasons name every missing piece of recording evidence", async () => {
  const validate = (artist: string) =>
    validateDownloadedTrackFile({
      request: GET_LUCKY,
      filePath: "/staging/abc123.mp3",
      source: "ytdlp",
      options: {
        parseFile: stubParseFile(
          stubParsed({ title: "Get Lucky", artist }, 244, {
            lossless: false,
            bitrate: 320000,
            container: "MPEG",
            codec: "MPEG 1 Layer 3",
          }),
        ),
      },
    });
  const outcome = await validate("Daft Pank");
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
  assert.equal(
    outcome.reason,
    "downloaded file is 4.0s shorter than the requested track and has an artist tag that only partly matches the requested artist",
  );
  // A tribute act is another recording, not a partial artist match to review.
  const tribute = await validate("Daft Punk Tribute");
  assert.equal(tribute.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(tribute.contradictions?.includes("cover"), JSON.stringify(tribute.contradictions));
});

test("weak identity tags are conflicted regardless of duration", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/unknown rip.mp3",
    source: "soulseek",
    options: {
      parseFile: stubParseFile(
        stubParsed({ title: "Track 8", artist: "Unknown Artist" }, 248, {
          lossless: false,
          bitrate: 128000,
          container: "MPEG",
          codec: "MPEG 1 Layer 3",
        }),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
});

test("unreadable files fail", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/corrupt.flac",
    source: "plugin:tapes",
    options: {
      parseFile: async () => {
        throw new Error("EACCES");
      },
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.FAILED);
  assert.equal(outcome.valid, false);
});

test("native validation verifies original tags without a Python runtime", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: GET_LUCKY,
    filePath: "/staging/Get Lucky.flac",
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(stubParsed({ title: "Get Lucky", artist: "Daft Punk" })),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal(outcome.valid, true);
});

test("recording MBID conflict on a sibling edition in the same release group is classified as edition-mismatch (#2460)", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: {
      artistName: "J. Cole",
      trackName: "No Role Modelz",
      albumName: "2014 Forest Hills Drive",
      albumMbid: "5995738d-4b6f-4db6-847b-310a9dc67085",
      trackMbid: "0e18916e-9e1d-435f-925f-512589f9233b",
      durationMs: 292000,
    },
    filePath: "/tmp/09 - No Role Modelz.flac",
    source: "soulseek",
    options: {
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "No Role Modelz",
            artist: "J. Cole",
            album: "2014 Forest Hills Drive",
            mbid: "2b872eb4-dfd4-4a05-b81c-090e452b8115",
            mbReleaseGroupId: "5995738d-4b6f-4db6-847b-310a9dc67085",
          },
          292,
        ),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(outcome.valid, false);
  assert.deepEqual(outcome.contradictions, ["edition-mismatch"]);
  assert.match(String(outcome.reason), /^edition-mismatch:/);
});

const ffmpegFixtureDir = hasFfmpeg ? mkdtempSync(join(tmpdir(), "aurral-postdownload-")) : null;
afterAll(() => {
  if (ffmpegFixtureDir) rmSync(ffmpegFixtureDir, { recursive: true, force: true });
});

function generateTaggedAudio(
  fileName: string,
  {
    title,
    artist,
    durationSec = 4,
    signal = "anullsrc=r=44100:cl=stereo",
  }: { title: string; artist: string; durationSec?: number; signal?: string },
) {
  assert.ok(ffmpegFixtureDir);
  const filePath = join(ffmpegFixtureDir, fileName);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-f",
      "lavfi",
      "-i",
      signal,
      "-t",
      String(durationSec),
      "-metadata",
      `title=${title}`,
      "-metadata",
      `artist=${artist}`,
      "-b:a",
      "192k",
      filePath,
    ],
    { stdio: "ignore" },
  );
  return filePath;
}

test("real tagged audio: correct recording verifies end to end", { skip: !hasFfmpeg }, async () => {
  const filePath = generateTaggedAudio("good.mp3", {
    title: "Get Lucky",
    artist: "Daft Punk",
  });
  const outcome = await validateDownloadedTrackFile({
    request: { ...GET_LUCKY, durationMs: 4000 },
    filePath,
    source: "plugin:tapes",
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  assert.equal((outcome.actualDurationMs ?? 0) > 3000, true);
  assert.deepEqual(outcome.parsedTags?.artists, ["Daft Punk"]);
});

for (const [source, ext] of [
  ["soulseek", "flac"],
  ["ytdlp", "m4a"],
] as const) {
  test(
    `a ${source} download whose frame data is damaged fails before its tags are trusted`,
    { skip: !hasFfmpeg },
    async () => {
      const filePath = generateTaggedAudio(`damaged.${ext}`, {
        title: "Get Lucky",
        artist: "Daft Punk",
        signal: "anoisesrc=d=4:c=pink:r=44100:seed=234",
      });
      const bytes = readFileSync(filePath);
      const start = Math.floor(bytes.length / 2);
      for (let index = start; index < start + 1024 && index < bytes.length; index += 1) {
        bytes[index] = (bytes[index] ?? 0) ^ 0xff;
      }
      writeFileSync(filePath, bytes);

      const outcome = await validateDownloadedTrackFile({
        request: { ...GET_LUCKY, durationMs: 4000 },
        filePath,
        source,
      });

      assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.FAILED);
      assert.match(String(outcome.reason), /does not decode cleanly/);
    },
  );
}

test(
  "boundary padding can explain a short overrun without discounting an interior pause",
  { skip: !hasFfmpeg },
  async () => {
    const check = (name: string, signal: string, title = "Yes Sir, I Can Boogie (Lyrics)") =>
      validateDownloadedTrackFile({
        filePath: generateTaggedAudio(name, { title, artist: "Baccara", durationSec: 33, signal }),
        request: { artistName: "Baccara", trackName: "Yes Sir, I Can Boogie", durationMs: 30000 },
        source: "ytdlp",
        options: { strict: true },
      });

    const padded = await check("edge-padding.mp3", "anoisesrc=d=30:c=pink:r=44100,apad=pad_dur=3");
    assert.equal(padded.valid, true);
    assert.ok(padded.native?.evidence.includes("boundary-silence"));
    assert.ok((padded.actualDurationMs ?? 0) > 32000);
    const interior = await check(
      "interior-pause.mp3",
      "anoisesrc=d=33:c=pink:r=44100,volume=volume=0:enable='between(t,10,13)'",
    );
    assert.equal(interior.decision, POST_DOWNLOAD_DECISIONS.AMBIGUOUS);
    const live = await check(
      "live-with-padding.mp3",
      "anoisesrc=d=30:c=pink:r=44100,apad=pad_dur=3",
      "Yes Sir, I Can Boogie (Live)",
    );
    assert.equal(live.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  },
);

test(
  "wrong-identity files reject before audio decoding while manual and reviewable files still decode",
  { skip: !hasFfmpeg },
  async () => {
    const damageMiddle = (filePath: string) => {
      const bytes = readFileSync(filePath);
      const start = Math.floor(bytes.length / 2);
      for (let index = start; index < start + 1024 && index < bytes.length; index += 1) {
        bytes[index] = (bytes[index] ?? 0) ^ 0xff;
      }
      writeFileSync(filePath, bytes);
    };

    const wrongTrack = generateTaggedAudio("damaged-wrong-track.m4a", {
      title: "Completely Different Song",
      artist: "Another Artist",
      signal: "anoisesrc=d=4:c=pink:r=44100:seed=234",
    });
    damageMiddle(wrongTrack);

    const conflicted = await validateDownloadedTrackFile({
      request: { ...GET_LUCKY, durationMs: 4000 },
      filePath: wrongTrack,
      source: "ytdlp",
    });
    assert.equal(conflicted.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);

    const manual = await validateDownloadedTrackFile({
      request: { ...GET_LUCKY, durationMs: 4000 },
      filePath: wrongTrack,
      source: "ytdlp",
      options: { manualSelection: true },
    });
    assert.equal(manual.decision, POST_DOWNLOAD_DECISIONS.FAILED);
    assert.match(String(manual.reason), /does not decode cleanly/);

    const ambiguousTrack = generateTaggedAudio("damaged-ambiguous.m4a", {
      title: "Get Lucky",
      artist: "Daft Punk",
      signal: "anoisesrc=d=4:c=pink:r=44100:seed=234",
    });
    damageMiddle(ambiguousTrack);

    const ambiguous = await validateDownloadedTrackFile({
      request: { ...GET_LUCKY, durationMs: 20_000 },
      filePath: ambiguousTrack,
      source: "soulseek",
    });
    assert.equal(ambiguous.decision, POST_DOWNLOAD_DECISIONS.FAILED);
    assert.match(String(ambiguous.reason), /does not decode cleanly/);
  },
);

test(
  "a caller that read the file itself is not second-guessed by the decoder",
  { skip: !hasFfmpeg },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "aurral-substituted-parser-"));
    try {
      const filePath = join(dir, "08 Get Lucky.flac");
      // No audio at all: the parser below is what says this is Get Lucky. An
      // album import that validated its own bytes reaches the validator this
      // way, and decoding the path behind the parser would reject its file.
      writeFileSync(filePath, Buffer.alloc(4 * 1024 * 1024));
      const result = await validateDownloadedTrackFile({
        request: GET_LUCKY,
        filePath,
        source: "soulseek",
        options: {
          parseFile: stubParseFile(stubParsed({ title: "Get Lucky", artist: "Daft Punk" })),
        },
      });
      assert.equal(result.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(result));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "a silent FLAC too small for its length fails before identity, and real audio of that length verifies",
  { skip: !hasFfmpeg },
  async () => {
    const request = {
      artistName: "The Used",
      trackName: "Let It Bleed",
      albumName: "In Love and Death",
      durationMs: 190693,
    };
    const tags = { title: "Let It Bleed", artist: "The Used", durationSec: 190.693 };
    const silent = await validateDownloadedTrackFile({
      request,
      filePath: generateTaggedAudio("silent.flac", tags),
      source: "soulseek",
    });
    assert.equal(silent.decision, POST_DOWNLOAD_DECISIONS.FAILED);
    assert.match(String(silent.reason), /kbit\/s/);
    const tone = await validateDownloadedTrackFile({
      request,
      filePath: generateTaggedAudio("tone.flac", { ...tags, signal: "sine=f=440" }),
      source: "soulseek",
    });
    assert.equal(tone.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
    const pregap = await validateDownloadedTrackFile({
      request: { ...request, trackName: "[silence]" },
      source: "soulseek",
      filePath: generateTaggedAudio("pregap.flac", { ...tags, title: "[silence]" }),
    });
    assert.equal(pregap.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  },
);

test(
  "real audio without tags falls back to secondary evidence and stays conflicted",
  { skip: !hasFfmpeg },
  async () => {
    const filePath = generateTaggedAudio("untagged.mp3", { title: "", artist: "" });
    for (const source of ["soulseek", "ytdlp"]) {
      const outcome = await validateDownloadedTrackFile({
        request: { ...GET_LUCKY, durationMs: 4000 },
        candidate: { raw: { title: "Get Lucky", artists: ["Daft Punk"] } },
        filePath,
        source,
      });
      assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED, source);
    }
  },
);

test(
  "release selection: the file assigned to the requested track is the verified one",
  { skip: !hasFfmpeg },
  async () => {
    const files = [
      generateTaggedAudio("01 - Give Life Back to Music.mp3", {
        title: "Give Life Back to Music",
        artist: "Daft Punk",
      }),
      generateTaggedAudio("02 - The Game of Love.mp3", {
        title: "The Game of Love",
        artist: "Daft Punk",
      }),
      generateTaggedAudio("03 - Get Lucky.mp3", { title: "Get Lucky", artist: "Daft Punk" }),
    ];
    const selection = await selectVerifiedDownloadedFile({
      request: {
        ...GET_LUCKY,
        durationMs: 4000,
        albumTrackTitles: ["Give Life Back to Music", "The Game of Love", "Get Lucky"],
        albumTrackCount: 3,
      },
      filePaths: files,
      source: "usenet",
    });
    assert.match(String(selection.filePath), /03 - Get Lucky\.mp3$/);
    assert.equal(selection.validation?.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
  },
);

test("release selection without a usable file reports no path", { skip: !hasFfmpeg }, async () => {
  const filePath = generateTaggedAudio("wrong - Other Artist.mp3", {
    title: "Something Else Completely",
    artist: "Other Artist",
  });
  const selection = await selectVerifiedDownloadedFile({
    request: { ...GET_LUCKY, durationMs: 4000 },
    filePaths: [filePath],
    source: "usenet",
  });
  // Conflicted files are never handed back as import candidates.
  assert.equal(selection.filePath, null);
  assert.equal(selection.validation?.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.match(String(selection.validation?.reason), /contradicts/i);
});

test("release selection preserves identity diagnostics when no file is usable", async () => {
  const selection = await selectVerifiedDownloadedFile({
    request: { ...GET_LUCKY, recordingMbid: "aa8bf4d6-ee95-4407-8f7b-2efb65240a23" },
    filePaths: ["/staging/Get Lucky.flac"],
    source: "plugin:tapes",
    options: {
      parseFile: stubParseFile(
        stubParsed({
          title: "Get Lucky",
          artist: "Daft Punk",
          mbid: "a4b48a81-cdab-4e1a-8dd3-7907d6c85ca1",
        }),
      ),
    },
  });
  assert.equal(selection.filePath, null);
  assert.equal(selection.validation?.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(selection.validation);
  assert.ok("contradictions" in selection.validation);
  assert.ok(selection.validation.contradictions?.includes("recording-mbid-conflict"));
});

test(
  "release selection with an unreadable file set returns nothing usable",
  { skip: !hasFfmpeg },
  async () => {
    const selection = await selectVerifiedDownloadedFile({
      request: { ...GET_LUCKY, durationMs: 4000 },
      filePaths: [join(ffmpegFixtureDir ?? "", "missing-file.mp3")],
      source: "usenet",
    });
    assert.equal(selection.filePath, null);
    assert.equal(selection.validation, null);
  },
);

test("a release without the requested song holds none of the artist's other songs", async () => {
  const parsed = new Map([
    [
      "/staging/01 Kiss Me.flac",
      stubParsed({ title: "Kiss Me", artist: "A New Found Glory", track: 1 }, 174),
    ],
    [
      "/staging/02 The Glory of Love.flac",
      stubParsed({ title: "The Glory of Love", artist: "A New Found Glory", track: 2 }, 165),
    ],
    [
      "/staging/03 My Heart Will Go On.flac",
      stubParsed({ title: "My Heart Will Go On", artist: "A New Found Glory", track: 3 }, 170),
    ],
  ]);
  const outcome = await selectVerifiedDownloadedFile({
    request: {
      artistName: "New Found Glory",
      artistAliases: ["A New Found Glory"],
      trackName: "Better Off Dead",
      albumName: "New Found Glory",
      durationMs: 168461,
    },
    filePaths: [...parsed.keys()],
    source: "usenet",
    options: {
      parseFile: async (filePath) => {
        const metadata = parsed.get(filePath);
        assert.ok(metadata);
        return metadata;
      },
    },
  });
  assert.equal(outcome.filePath, null);
  assert.equal(outcome.validation?.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(outcome.validation.blocked, false);
});

test("a bonus-track note on the requested title does not make the album copy another song", async () => {
  const outcome = await validateDownloadedTrackFile({
    request: {
      artistName: "Girls",
      trackName: "Life In San Francisco (Australian Bonus Track)",
      durationMs: 139050,
    },
    filePath: "/staging/14 Life in San Francisco.flac",
    source: "usenet",
    options: {
      parseFile: stubParseFile(
        stubParsed({ title: "Life in San Francisco", artist: "Girls" }, 136),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, outcome.reason ?? "");
});

const stubRelease = (
  tracks: { title: string; recordingMbid: string; trackNumber?: number }[],
  { title = "Album", artist = "The Band" } = {},
) => ({
  releaseMbid: "release",
  releaseGroupMbid: null,
  title,
  artistNames: [artist],
  compilation: false,
  secondaryTypes: [],
  tracks: tracks.map((track, index) => ({
    title: track.title,
    artists: [artist],
    artistAliases: [],
    durationMs: 200000,
    trackNumber: track.trackNumber ?? index + 1,
    discNumber: 1,
    recordingMbid: track.recordingMbid,
    recordingMbidAliases: [],
    pressingDurationsMs: [],
  })),
});

test("a file whose ISRC names the requested recording verifies despite a different title", async () => {
  const recording = "11111111-1111-4111-8111-111111111111";
  vi.mocked(lookupIds).mockResolvedValue(
    new Map([["isrc:XXABC2600001", { trackMbid: recording, albumMbid: null, artistMbid: null }]]),
  );
  const release = stubRelease([{ title: "First Song", recordingMbid: recording }]);
  const request = {
    artistName: "The Band",
    trackName: "First Song",
    albumName: "Album",
    durationMs: 200000,
    trackNumber: 1,
    recordingMbid: recording,
  };
  const filePath = "/staging/01 A Completely Different Title.flac";
  const withoutIsrc = await validateDownloadedTrackFile({
    request,
    filePath,
    source: "soulseek",
    options: {
      release,
      parseFile: stubParseFile(
        stubParsed(
          { title: "A Completely Different Title", artist: "The Band", album: "Album" },
          201,
        ),
      ),
    },
  });
  assert.equal(withoutIsrc.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  const outcome = await validateDownloadedTrackFile({
    request,
    filePath,
    source: "soulseek",
    options: {
      release,
      isrcRecordingMbid: recording,
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "A Completely Different Title",
            artist: "The Band",
            album: "Album",
            isrc: ["XXABC2600001"],
          },
          201,
        ),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(outcome));
});

test("an ISRC settles a non-Latin title contradiction on the requested recording", async () => {
  const recording = "22222222-2222-4222-8222-222222222222";
  vi.mocked(lookupIds).mockResolvedValue(
    new Map([["isrc:XXABC2600002", { trackMbid: recording, albumMbid: null, artistMbid: null }]]),
  );
  const release = stubRelease([{ title: "テスト曲その一", recordingMbid: recording }]);
  const request = {
    artistName: "The Band",
    trackName: "テスト曲その一",
    albumName: "Album",
    durationMs: 200000,
    trackNumber: 1,
    recordingMbid: recording,
  };
  const filePath = "/staging/01 別のテスト曲名.flac";
  const withoutIsrc = await validateDownloadedTrackFile({
    request,
    filePath,
    source: "soulseek",
    options: {
      release,
      parseFile: stubParseFile(
        stubParsed({ title: "別のテスト曲名", artist: "The Band", album: "Album" }, 200),
      ),
    },
  });
  assert.equal(withoutIsrc.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.ok(withoutIsrc.contradictions?.includes("title"));
  const outcome = await validateDownloadedTrackFile({
    request,
    filePath,
    source: "soulseek",
    options: {
      release,
      isrcRecordingMbid: recording,
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "別のテスト曲名",
            artist: "The Band",
            album: "Album",
            isrc: ["XXABC2600002"],
          },
          200,
        ),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(outcome));
  // The caller passes the folder's resolved recording to the import check.
  const imported = await validateDownloadedTrackFile({
    request,
    filePath,
    source: "plugin:tidarr",
    options: {
      isrcRecordingMbid: recording,
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "別のテスト曲名",
            artist: "The Band",
            album: "Album",
            isrc: ["XXABC2600002"],
          },
          200,
        ),
      ),
    },
  });
  assert.equal(imported.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(imported));
});

test("an unambiguous ISRC uses the full duration window, and an unresolved ISRC does not", async () => {
  const recording = "33333333-3333-4333-8333-333333333333";
  const release = stubRelease([{ title: "First Song", recordingMbid: recording }]);
  const validate = (durationSec: number, isrcRecordingMbid: string | null = recording) =>
    validateDownloadedTrackFile({
      request: {
        artistName: "The Band",
        trackName: "First Song",
        albumName: "Album",
        durationMs: 200000,
        trackNumber: 1,
        recordingMbid: recording,
      },
      filePath: "/staging/01 First Song.flac",
      source: "plugin:tidarr",
      options: {
        release,
        isrcRecordingMbid,
        parseFile: stubParseFile(
          stubParsed(
            {
              title: "First Song",
              artist: "The Band",
              album: "Album",
              track: 1,
              isrc: ["XXABC2600012"],
            },
            durationSec,
          ),
        ),
      },
    });
  const accepted = await validate(204.5);
  assert.equal(accepted.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(accepted));
  for (const outcome of [await validate(204.5, null), await validate(211)]) {
    assert.notEqual(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(outcome));
    assert.ok(outcome.contradictions?.includes("duration"), JSON.stringify(outcome));
  }
});

test("an ISRC that names another recording contradicts the requested one", async () => {
  const requested = "55555555-5555-4555-8555-555555555555";
  const other = "66666666-6666-4666-8666-666666666666";
  const outcome = await validateDownloadedTrackFile({
    request: {
      artistName: "The Band",
      trackName: "First Song",
      albumName: "Album",
      durationMs: 200000,
      trackNumber: 1,
      recordingMbid: requested,
    },
    filePath: "/staging/01 First Song.flac",
    source: "soulseek",
    options: {
      isrcRecordingMbid: other,
      parseFile: stubParseFile(
        stubParsed({ title: "First Song", artist: "The Band", album: "Album", track: 1 }, 200),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED, JSON.stringify(outcome));
  assert.ok(outcome.contradictions?.includes("isrc-recording-mbid"));
});

test("an ISRC matches a request whose recording ID is uppercase", async () => {
  const recording = "77777777-7777-4777-8777-777777777777";
  const outcome = await validateDownloadedTrackFile({
    request: {
      artistName: "The Band",
      trackName: "First Song",
      albumName: "Album",
      durationMs: 200000,
      trackNumber: 2,
      recordingMbidAliases: [recording.toUpperCase()],
      albumTrackTitles: ["Other Song", "First Song"],
    },
    filePath: "/staging/01 First Song.flac",
    source: "soulseek",
    options: {
      isrcRecordingMbid: recording,
      parseFile: stubParseFile(
        stubParsed({ title: "First Song", artist: "The Band", album: "Album", track: 1 }, 200),
      ),
    },
  });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(outcome));
});

test("a release that does not place the request keeps the exact-identity duration window", async () => {
  const other = "44444444-4444-4444-8444-444444444444";
  const release = stubRelease([{ title: "Other Song", recordingMbid: other }], {
    title: "Random Access Memories",
    artist: "Daft Punk",
  });
  const filePath = "/staging/Get Lucky.flac";
  const selection = await selectVerifiedDownloadedFile({
    request: { ...GET_LUCKY },
    filePaths: [filePath],
    source: "soulseek",
    options: {
      release,
      parseFile: stubParseFile(stubParsed({ title: "Get Lucky", artist: "Daft Punk" }, 253)),
    },
  });
  assert.equal(
    selection.validation?.decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
    JSON.stringify(selection.validation),
  );
});

// An album import: a two-track release, and a file numbered as the second track
// that carries the first track's recording ISRC. Its folder holds one file per track.
const ISRC_FIRST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ISRC_SECOND = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const twoTrackRelease = stubRelease([
  { title: "First Song", recordingMbid: ISRC_FIRST },
  { title: "Second Song", recordingMbid: ISRC_SECOND },
]);

async function verifyMisplacedFirstSong({
  fileIsrc,
  tagIsrc,
}: {
  fileIsrc: string | null;
  tagIsrc?: string[];
}) {
  return validateDownloadedTrackFile({
    request: {
      artistName: "The Band",
      trackName: "First Song",
      albumName: "Album",
      durationMs: 200000,
      trackNumber: 1,
      recordingMbid: ISRC_FIRST,
      albumTrackTitles: ["First Song", "Second Song"],
    },
    filePath: "/staging/02 First Song.flac",
    source: "soulseek",
    options: {
      albumImport: true,
      release: twoTrackRelease,
      isrcRecordingMbid: fileIsrc,
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "First Song",
            artist: "The Band",
            album: "Album",
            track: 2,
            isrc: tagIsrc ?? ["XXABC2600010"],
          },
          200,
        ),
      ),
    },
  });
}

test("a file numbered at another place verifies when its ISRC is unambiguous", async () => {
  const outcome = await verifyMisplacedFirstSong({ fileIsrc: ISRC_FIRST });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(outcome));
});

test("the same misplaced file without an ISRC stays conflicted by its sibling place", async () => {
  const outcome = await verifyMisplacedFirstSong({ fileIsrc: null, tagIsrc: [] });
  assert.equal(outcome.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED, JSON.stringify(outcome));
  assert.ok(outcome.contradictions?.includes("sibling-track-index"));
});

test("an ISRC that names another recording does not clear the sibling place", async () => {
  const outcome = await verifyMisplacedFirstSong({ fileIsrc: ISRC_SECOND });
  assert.notEqual(outcome.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(outcome));
  assert.ok(outcome.contradictions?.includes("sibling-track-index"));
});

test("one track of an album verifies from its ISRC without a whole-album import", async () => {
  vi.mocked(lookupIds).mockResolvedValue(
    new Map([["isrc:XXABC2600011", { trackMbid: ISRC_SECOND, albumMbid: null, artistMbid: null }]]),
  );
  const filePath = "/staging/01 Second Song.flac";
  const selection = await selectVerifiedDownloadedFile({
    request: {
      artistName: "The Band",
      trackName: "Second Song",
      albumName: "Album",
      durationMs: 200000,
      trackNumber: 2,
      discNumber: 1,
      recordingMbid: ISRC_SECOND,
      albumTrackTitles: ["First Song", "Second Song"],
      albumTrackCount: 2,
    },
    filePaths: [filePath],
    source: "plugin:tidarr",
    options: {
      release: twoTrackRelease,
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "Second Song",
            artist: "Guest Singer",
            album: "Album",
            track: 1,
            isrc: ["XXABC2600011"],
          },
          200,
        ),
      ),
    },
  });
  assert.equal(selection.filePath, filePath);
  assert.equal(
    selection.validation?.decision,
    POST_DOWNLOAD_DECISIONS.VERIFIED,
    JSON.stringify(selection.validation),
  );
  const imported = await validateDownloadedTrackFile({
    request: {
      artistName: "The Band",
      trackName: "Second Song",
      albumName: "Album",
      durationMs: 200000,
      trackNumber: 2,
      discNumber: 1,
      recordingMbid: ISRC_SECOND,
    },
    filePath,
    source: "plugin:tidarr",
    options: {
      isrcRecordingMbid: selection.isrcRecordingMbid,
      parseFile: stubParseFile(
        stubParsed(
          {
            title: "Second Song",
            artist: "Guest Singer",
            album: "Album",
            track: 1,
            isrc: ["XXABC2600011"],
          },
          200,
        ),
      ),
    },
  });
  assert.equal(imported.decision, POST_DOWNLOAD_DECISIONS.VERIFIED, JSON.stringify(imported));
});

test("a romanized artist's reversed credit needs a native alias and cannot override a recording conflict", async () => {
  const validate = (artistAliases: string[], mbid?: string, album = "Harbor") =>
    validateDownloadedTrackFile({
      request: {
        artistName: "Minato Yui",
        artistAliases,
        albumName: "Harbor",
        trackName: "Lantern",
        durationMs: 284040,
        trackNumber: 2,
        recordingMbid: ISRC_FIRST,
      },
      filePath: "/staging/02 Lantern.flac",
      source: "soulseek",
      options: {
        parseFile: stubParseFile(
          stubParsed({ title: "Lantern", artist: "Yui Minato", album, track: 2, mbid }, 283.867),
        ),
      },
    });
  assert.equal((await validate([])).decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
  assert.equal(
    (await validate(["湊結衣"], ISRC_SECOND)).decision,
    POST_DOWNLOAD_DECISIONS.CONFLICTED,
  );
  assert.equal(
    (await validate(["湊結衣"], undefined, "Other")).decision,
    POST_DOWNLOAD_DECISIONS.CONFLICTED,
  );
  assert.equal((await validate(["湊結衣"])).decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});

test("two tracks with the same title on one album each take the file at their own place (#2635)", async () => {
  const filePaths = ["/staging/02 Interlude.flac", "/staging/04 Interlude.flac"];
  for (const [trackNumber, filePath] of [
    [2, filePaths[0]],
    [4, filePaths[1]],
  ] as const) {
    const selection = await selectVerifiedDownloadedFile({
      request: {
        artistName: "The Band",
        trackName: "Interlude",
        albumName: "Album",
        durationMs: 200000,
        trackNumber,
        albumTrackTitles: ["Opener", "Interlude", "Middle", "Interlude"],
      },
      filePaths,
      source: "soulseek",
      options: {
        parseFile: async (path: string) =>
          stubParsed(
            {
              title: "Interlude",
              artist: "The Band",
              album: "Album",
              track: path.includes("/02 ") ? 2 : 4,
            },
            200,
          ),
      },
    });
    assert.equal(selection.filePath, filePath);
  }
});

test("titles made only of punctuation each take their own tagged file (#2635)", async () => {
  const titles = ["/", "\\", "…", "Song"];
  const filePaths = titles.map((_, index) => `/staging/0${index + 1} - _.flac`).toReversed();
  const parseFile = async (path: string) => {
    const track = Number(path.slice(9, 11));
    return stubParsed(
      { title: titles[track - 1], artist: "YAYAYI", album: "YAYAYI", track },
      200 + track,
    );
  };
  const requestFor = (index: number) => ({
    artistName: "YAYAYI",
    trackName: titles[index],
    albumName: "YAYAYI",
    durationMs: 201000 + index * 1000,
    trackNumber: index + 1,
    albumTrackTitles: titles,
  });
  for (const index of titles.keys()) {
    const selection = await selectVerifiedDownloadedFile({
      request: requestFor(index),
      filePaths,
      source: "soulseek",
      options: { parseFile },
    });
    assert.equal(selection.filePath, `/staging/0${index + 1} - _.flac`, titles[index]);
  }
  const other = await validateDownloadedTrackFile({
    request: { ...requestFor(0), albumName: null, trackNumber: null },
    filePath: "/staging/02 - _.flac",
    source: "soulseek",
    options: { parseFile },
  });
  assert.equal(other.decision, POST_DOWNLOAD_DECISIONS.CONFLICTED);
});

test("a MusicBrainz release track ID is not read as a conflicting recording ID (#2635)", async () => {
  const validated = await validateDownloadedTrackFile({
    request: {
      artistName: "The Band",
      trackName: "Song",
      durationMs: 200000,
      recordingMbid: ISRC_FIRST,
    },
    filePath: "/staging/01 Song.flac",
    source: "soulseek",
    options: {
      parseFile: stubParseFile(
        stubParsed({ title: "Song", artist: "The Band", mbReleaseTrackId: ISRC_SECOND }, 200),
      ),
    },
  });
  assert.equal(validated.decision, POST_DOWNLOAD_DECISIONS.VERIFIED);
});
