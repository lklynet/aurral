import {
  genreSlug,
  type PlaylistGenre,
  type PlaylistEdition,
  type PlaylistPool,
} from "../../backend/services/providers/metadataMappers.ts";
import { crc32 } from "node:zlib";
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

function poolEditions(
  key: string,
  artists: PlaylistPool["artists"],
  imageOf: (id: string) => string | null,
) {
  const groups = new Map<PlaylistEdition["kind"], string[]>();
  groups.set(
    "essentials",
    artists.map(({ id }) => id),
  );
  groups.set(
    "deep-cuts",
    artists.filter((a) => a.tracks.length > 2).map(({ id }) => id),
  );
  for (const artist of artists) {
    const decades = artist.tracks.flatMap(({ year }) => (year ? [Math.floor(year / 10) * 10] : []));
    for (const decade of new Set(decades)) {
      const ids = groups.get(decade) ?? [];
      ids.push(artist.id);
      groups.set(decade, ids);
    }
  }
  const used = new Set<string>();
  const editions: PlaylistEdition[] = [];
  for (const [kind, ids] of [...groups].sort(([a], [b]) =>
    typeof a === "number" && typeof b === "number" ? b - a : 0,
  )) {
    if (ids.length < 30) continue;
    const choices = ids
      .flatMap((id) => {
        const image = imageOf(id);
        return image && !used.has(image) ? [{ artistId: id, image }] : [];
      })
      .slice(0, 8);
    const lead = choices.length ? choices[crc32(`${key}:${kind}`) % choices.length] : undefined;
    if (lead) used.add(lead.image);
    editions.push({ kind, artistId: lead?.artistId ?? null, image: lead?.image ?? null });
  }
  return editions;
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
    const editions = poolEditions(key, artists, imageOf);
    pools.set(key, { artists });
    genres.push({
      key,
      name,
      artists: artists.length,
      editions,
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
  return { genres, pools };
}
