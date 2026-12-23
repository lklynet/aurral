import {
  genreSlug,
  EDITION_SIZE,
  type PublishedTrack,
  type PlaylistGenre,
  type PlaylistEdition,
  type PlaylistPool,
} from "../../lib/metadataMappers.ts";
import { createHash } from "node:crypto";
import { decadeLabel } from "../../lib/browsePlaylists.ts";
import type { Artist, Music } from "../outside/music.ts";

function poolTracks(albums: Artist["albums"]) {
  const today = new Date().toISOString().slice(0, 10);
  const ranked = albums
    .filter(
      (album) =>
        ["Album", "EP", "Single"].includes(album.type) &&
        album.secondaryTypes.length === 0 &&
        (!album.releaseStatuses.length || album.releaseStatuses.includes("Official")) &&
        album.date <= today,
    )
    .flatMap((album) =>
      album.tracks.filter(
        (track) => track.title && (!track.durationMs || track.durationMs >= 60_000),
      ),
    )
    .sort((a, b) => a.position - b.position || b.album.votes - a.album.votes)
    .slice(0, 20);
  const counts = new Map<string, number>();
  const deeper = ranked
    .slice(2)
    .reverse()
    .map((track, rank) => {
      const decade = track.album.date.slice(0, 3);
      const count = counts.get(decade) ?? 0;
      counts.set(decade, count + 1);
      return { track, rank, count };
    });
  const other = deeper
    .sort((a, b) => a.count - b.count)
    .slice(0, 6)
    .sort((a, b) => b.rank - a.rank);
  return [...ranked.slice(0, 2), ...other.map(({ track }) => track)].map(
    ({ id, title, durationMs, album }) => ({
      recordingId: id,
      title,
      durationMs: durationMs || null,
      albumId: album.id,
      albumTitle: album.title,
      cover: album.cover,
      year: Number(album.date.slice(0, 4)) || null,
    }),
  );
}

export function buildPlaylistPools(music: Music, imageOf: (id: string) => string | null) {
  const pools = new Map<string, PlaylistPool>();
  const genres: PlaylistGenre[] = [];
  for (const name of music.genres) {
    const key = genreSlug(name);
    const members = music.inGenre(name);
    if (!key || pools.has(key) || members.length < 30) continue;
    const artists = members
      .map(({ id, name, genres, albums }) => ({
        id,
        name,
        genres,
        tracks: poolTracks(albums),
      }))
      .filter((artist) => artist.tracks.length);
    if (artists.length < 30) continue;

    pools.set(key, { artists });
    genres.push({
      key,
      name,
      artists: artists.length,
      related: [],
    });
  }
  for (const genre of genres) {
    const members = new Set(pools.get(genre.key)?.artists.map(({ id }) => id));
    genre.related = [...pools]
      .filter(([key]) => key !== genre.key)
      .map(([key, { artists }]) => {
        const count = artists.filter(({ id }) => members.has(id)).length;
        return { key, count, overlap: count / (artists.length + members.size) };
      })
      .filter(({ count }) => count >= 3)
      .sort((a, b) => b.overlap - a.overlap || a.key.localeCompare(b.key))
      .slice(0, 4)
      .map(({ key }) => key);
  }
  return buildEditions(genres, pools, imageOf);
}

const EDITORIAL_COVER_STYLE: Record<string, "essentials" | "era" | "scene"> = {
  essentials: "essentials",
  decade: "era",
};

function buildEditions(
  genres: PlaylistGenre[],
  pools: Map<string, PlaylistPool>,
  imageOf: (id: string) => string | null,
) {
  const playlists: PlaylistEdition[] = [];
  const editions = new Map<string, { version: string; tracks: PublishedTrack[] }>();
  const membership = new Map<string, Record<string, Record<string, string>>>();
  const publish = (
    id: string,
    name: string,
    keys: string[],
    kind: PlaylistEdition["kind"],
    songs: PublishedTrack[],
    decade?: number,
  ) => {
    const tracks = songs.slice(0, EDITION_SIZE);
    if (tracks.length < EDITION_SIZE) return;
    const version =
      "0" + createHash("sha256").update(JSON.stringify(tracks)).digest("hex").slice(0, 16);
    const index = playlists.length % tracks.length;
    const lead = tracks[index];
    const image = lead ? imageOf(lead.artistId) : null;
    playlists.push({ id, name, genres: keys, kind, image, version, decade });
    editions.set(id + "/0", { version, tracks });
    for (const { artistId } of tracks) {
      const prefix = artistId.slice(0, 2);
      const artists = membership.get(prefix) ?? {};
      (artists[artistId] ??= {})[id] = version;
      membership.set(prefix, artists);
    }
  };
  const newestFirst = (a: { year: number | null }, b: { year: number | null }) =>
    (b.year ?? 0) - (a.year ?? 0);
  const latest = new Map<string, PublishedTrack>();
  const blends = new Map<string, PublishedTrack>();
  const keys = ["rock", "pop", "alternative-rock"];
  for (const { key, name } of genres) {
    const artists = pools.get(key)?.artists ?? [];
    const select = (
      pick: (
        tracks: PlaylistPool["artists"][number]["tracks"],
      ) => PlaylistPool["artists"][number]["tracks"][number] | undefined,
    ) =>
      artists.flatMap(({ id, name, genres, tracks }) => {
        const track = pick(tracks);
        return track ? [{ ...track, artistId: id, artistName: name, genres }] : [];
      });
    for (const track of select((songs) => songs.toSorted(newestFirst)[0])) {
      latest.set(track.artistId, track);
    }
    const staples = select((songs) => songs[0]);
    publish("essentials-" + key, name + " Essentials", [key], "essentials", staples);
    publish(
      "deep-cuts-" + key,
      name + " Deep Cuts",
      [key],
      "deep-cuts",
      select((songs) => songs[3] ?? songs[2]),
    );
    for (const decade of new Set(
      artists.flatMap(({ tracks }) =>
        tracks.flatMap(({ year }) => (year ? [Math.floor(year / 10) * 10] : [])),
      ),
    )) {
      publish(
        `${decade}s-${key}`,
        `${decadeLabel(decade)} ${name}`,
        [key],
        "decade",
        select((songs) => songs.find(({ year }) => year && decade <= year && year < decade + 10)),
        decade,
      );
    }
    if (keys.includes(key)) {
      for (const track of staples) {
        if (track.genres.filter((tag) => keys.includes(genreSlug(tag))).length >= 2)
          blends.set(track.artistId, track);
      }
    }
  }
  publish("blend-pop-rock", "Alternative Rock + Pop + Rock", keys, "blend", [...blends.values()]);
  publish("pulse-fresh", "Fresh releases", [], "fresh", [...latest.values()].sort(newestFirst));
  const editorial = {
    version: 2,
    channels: genres.map(({ key, name }) => ({ key, name })),
    moods: [],
    moments: [],
    playlists: playlists.map(({ kind, ...entry }) => ({
      ...entry,
      archetype: kind === "blend" || kind === "era" ? "scene" : kind,
      channels: entry.genres,
      tier: kind === "essentials" ? 1 : 2,
      description: "",
      coverStyle: EDITORIAL_COVER_STYLE[kind] ?? "scene",
      spotlight: kind === "essentials",
      trackCount: EDITION_SIZE,
    })),
  };
  return { genres, pools, playlists, editions, membership, editorial };
}
