import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { selectAlbumRelease } from "../../backend/services/providers/metadataRanking.ts";
import type { NormalizedRelease } from "../../backend/services/providers/metadataMappers.ts";

const TRACK_TITLES = ["Not 4tw", "This2shallpass", "React", "AOK"];
const TRACK_RECORDINGS = ["rec-1", "rec-2", "rec-3", "rec-4"];
const AGREEING_LENGTHS = [169000, 55000, 169000, 202000];
const BANDCAMP_LENGTHS = [115000, 94000, 102000, 202000];
const CD_LENGTHS = [169000, 56000, 169000, 202000];

function fixtureRelease(params: {
  id: string;
  format: string;
  discs: number;
  lengths: number[];
}): NormalizedRelease {
  const perDisc = Math.ceil(params.lengths.length / params.discs);
  return {
    id: params.id,
    title: "POMPEII // UTILITY",
    status: "Official",
    country: [],
    label: [],
    labels: [],
    media: Array.from({ length: params.discs }, () => ({
      format: params.format,
      name: "",
      position: null,
    })),
    trackCount: null,
    tracks: params.lengths.map((durationMs, index) => ({
      id: `${params.id}-track-${index + 1}`,
      recordingId: TRACK_RECORDINGS[index] ?? "",
      oldRecordingIds: [],
      title: TRACK_TITLES[index] ?? "",
      trackNumber: (index % perDisc) + 1,
      trackPosition: (index % perDisc) + 1,
      mediumNumber: Math.floor(index / perDisc) + 1,
      durationMs,
      artistId: null,
    })),
    releaseDate: "2023-11-17",
    disambiguation: params.id === "bandcamp" ? "Bandcamp release" : "",
  };
}

const bandcamp = () =>
  fixtureRelease({ id: "bandcamp", format: "Digital Media", discs: 1, lengths: BANDCAMP_LENGTHS });
const digital = () =>
  fixtureRelease({ id: "digital", format: "Digital Media", discs: 2, lengths: AGREEING_LENGTHS });
const cd = () => fixtureRelease({ id: "cd", format: "CD", discs: 2, lengths: CD_LENGTHS });

test("an album pins the release whose track lengths agree with its other pressings", () => {
  // The Bandcamp release is the only single-disc one, which used to decide the
  // choice on its own even though 3 of its 4 lengths disagree with both others.
  assert.equal(selectAlbumRelease({ releases: [bandcamp(), digital(), cd()] })?.id, "digital");
  assert.equal(selectAlbumRelease({ releases: [cd(), bandcamp(), digital()] })?.id, "digital");
});

test("an album whose pressings agree keeps the same release as before", () => {
  const oneDisc = fixtureRelease({
    id: "one-disc",
    format: "Digital Media",
    discs: 1,
    lengths: AGREEING_LENGTHS,
  });
  const twoDisc = fixtureRelease({
    id: "two-disc",
    format: "Digital Media",
    discs: 2,
    lengths: AGREEING_LENGTHS,
  });
  // Nothing contradicts anything, so the single disc still wins.
  assert.equal(selectAlbumRelease({ releases: [twoDisc, oneDisc] })?.id, "one-disc");
});

test("a release group with one release still picks it", () => {
  assert.equal(selectAlbumRelease({ releases: [bandcamp()] })?.id, "bandcamp");
});

test("two pressings that disagree on every length keep the existing tie-break", () => {
  const singleDisc = fixtureRelease({
    id: "single-disc",
    format: "Digital Media",
    discs: 1,
    lengths: BANDCAMP_LENGTHS,
  });
  const twoDisc = fixtureRelease({
    id: "two-disc",
    format: "CD",
    discs: 2,
    lengths: AGREEING_LENGTHS,
  });
  // Each looks wrong to the other, so neither gains here and disc count decides.
  assert.equal(selectAlbumRelease({ releases: [twoDisc, singleDisc] })?.id, "single-disc");
});

test("a release that lists no length for a track is not counted against it", () => {
  const withGap = fixtureRelease({
    id: "with-gap",
    format: "Digital Media",
    discs: 1,
    lengths: [0, ...AGREEING_LENGTHS.slice(1)],
  });
  const twoDisc = fixtureRelease({
    id: "two-disc",
    format: "Digital Media",
    discs: 2,
    lengths: AGREEING_LENGTHS,
  });
  // The missing length is filled from the pressings, so it is no contradiction.
  assert.equal(selectAlbumRelease({ releases: [twoDisc, withGap] })?.id, "with-gap");
});

test("translated editions with a local bonus song do not outvote the album's own title", () => {
  const release = (id: string, title: string, trackCount: number) => ({
    ...fixtureRelease({
      id,
      format: "Digital Media",
      discs: 1,
      lengths: AGREEING_LENGTHS.slice(0, trackCount),
    }),
    title,
  });
  const title = "Turning Red: Original Motion Picture Soundtrack";
  const releases = [
    release("chinese", "青春養成記", 4),
    release("japanese-hires", "私ときどきレッサーパンダ", 4),
    release("japanese", "私ときどきレッサーパンダ", 4),
    release("original-hires", title, 3),
    release("original", title, 3),
  ];
  assert.equal(selectAlbumRelease({ title, releases })?.title, title);
  assert.equal(selectAlbumRelease({ title: "Another title", releases })?.tracks.length, 4);
});

test("translated editions do not outvote the original when the album shows its English title", () => {
  const edition = (id: string, title: string, nativeTitle: string, tracks: number) => ({
    ...fixtureRelease({
      id,
      format: "CD",
      discs: 1,
      lengths: Array.from({ length: tracks }, () => 180000),
    }),
    title,
    nativeTitle,
  });
  const album = {
    title: "First Love",
    nativeTitle: "初恋",
    releases: [
      edition("original", "First Love", "初恋", 3),
      edition("korean", "First Love", "첫사랑", 4),
      edition("korean-reissue", "First Love", "첫사랑", 4),
    ],
  };
  assert.equal(selectAlbumRelease(album)?.id, "original");
});
