import { isVariousArtistsCredit } from "../../../lib/artistCredit.ts";
import { MBID_PATTERN } from "../../../lib/mbid.ts";
import type { TopPlays } from "../friendArt.ts";
import { enrichWrappedPlaysFromLibrary, readLocalWrappedHistory } from "./history.ts";
import { calculateWrapped, wrappedKey, type WrappedPlay } from "./metrics.ts";

const TOP_PLAYS_DAYS = 30;
const TOP_TRACKS = 10;
const DAY_MS = 86_400_000;

const known = (mbid: string | null) => (mbid && MBID_PATTERN.test(mbid) ? mbid : null);

function compilationCandidates(plays: WrappedPlay[]) {
  const groups = new Map<
    string,
    { artists: Set<string>; hasVaAlbum: boolean; hasUnresolved: boolean; plays: WrappedPlay[] }
  >();
  const add = (key: string, play: WrappedPlay) => {
    const group = groups.get(key) ?? {
      artists: new Set<string>(),
      hasVaAlbum: false,
      hasUnresolved: false,
      plays: [],
    };
    group.artists.add(wrappedKey(play.artist));
    if (isVariousArtistsCredit(play.albumArtist)) group.hasVaAlbum = true;
    if (!play.albumArtist) group.hasUnresolved = true;
    group.plays.push(play);
    groups.set(key, group);
  };
  const candidates = new Set<WrappedPlay>();
  for (const play of plays) {
    if (isVariousArtistsCredit(play.artist, play.artistMbid)) candidates.add(play);
    if (play.albumMbid) add(`mbid:${play.albumMbid.toLowerCase()}`, play);
    if (play.album) add(`title:${wrappedKey(play.album)}`, play);
  }
  for (const group of groups.values()) {
    if (group.hasUnresolved && (group.artists.size > 1 || group.hasVaAlbum)) {
      for (const play of group.plays) candidates.add(play);
    }
  }
  return [...candidates];
}

function enrichTopPlayCredits(plays: WrappedPlay[]) {
  const candidates = compilationCandidates(plays);
  if (!candidates.length) return;
  enrichWrappedPlaysFromLibrary(candidates, { includeGenres: false });
}

function topOf(userId: number, now: number) {
  const period = {
    year: new Date(now).getUTCFullYear(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    start: now - TOP_PLAYS_DAYS * DAY_MS,
    end: now,
  };
  return calculateWrapped(readLocalWrappedHistory(userId, period), period, enrichTopPlayCredits);
}

const summaryOf = (top: ReturnType<typeof topOf>): TopPlays => ({
  artists: top.topArtists.map(({ name, plays, mbid }) => ({ name, plays, mbid: known(mbid) })),
  albums: top.topAlbums.map(({ name, artist, plays, mbid }) => ({
    title: name,
    artist,
    plays,
    mbid: known(mbid),
  })),
  tracks: top.topSongs.slice(0, TOP_TRACKS).map(({ name, artist, plays, mbid, albumMbid }) => ({
    title: name,
    artist,
    plays,
    mbid: known(mbid),
    albumMbid: known(albumMbid),
  })),
  stats: {
    plays: top.totalPlays,
    minutes: top.minutes ?? 0,
    artists: top.uniqueArtists,
    hours: top.hours,
  },
});

export const topPlaysOf = (userId: number, now = Date.now()) => summaryOf(topOf(userId, now));

export function sharedTopPlaysOf(userId: number, now = Date.now()) {
  const top = topOf(userId, now);
  return {
    ...summaryOf(top),
    blendTracks: top.topSongs
      .filter(({ name, artist }) => name.trim() && artist.trim())
      .map(({ name, artist }) => ({ title: name, artist })),
  };
}
