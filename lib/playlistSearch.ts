import type { BrowseProvider } from "./browsePlaylists.ts";
import {
  MATCH,
  matchQuality,
  searchDocument,
  type MatchQuality,
  type SearchQuery,
} from "./searchText.ts";

export const CATALOG_PLAYLIST_LIMIT = 12;

export type PlaylistSearchResult = {
  type: "playlist";
  source: "library" | BrowseProvider;
  curator?: string | null;
  id: string;
  key: string;
  name: string;
  trackCount: number | null;
  sourceFlowId: string | null;
  coverUrl: string | null;
  trackMatch: { title: string; count: number } | null;
};

type StaticPlaylist = {
  id: string;
  name: string;
  tracks: { artistName: string; trackName: string }[];
};

const playlistTrackKeys = new WeakMap<StaticPlaylist, string[]>();

function findTrackMatch(query: SearchQuery, playlist: StaticPlaylist) {
  let keys = playlistTrackKeys.get(playlist);
  if (!keys) {
    keys = playlist.tracks.map((track) => searchDocument(track.artistName, track.trackName));
    playlistTrackKeys.set(playlist, keys);
  }
  let title: string | null = null;
  let count = 0;
  for (const [index, key] of keys.entries()) {
    if (!query.terms.every((term) => key.includes(term))) continue;
    title ??= playlist.tracks[index]?.trackName ?? null;
    count += 1;
  }
  return title ? { title, count } : null;
}

export function searchLocalPlaylists(
  query: SearchQuery,
  limit: number,
  playlists: StaticPlaylist[],
  flows: { id: string; name: string }[] = [],
): PlaylistSearchResult[] {
  const minimum = query.key.length < 3 ? MATCH.prefix : MATCH.words;
  const hits: { quality: MatchQuality; item: PlaylistSearchResult }[] = [];
  for (const flow of flows) {
    const quality = matchQuality(query, flow.name);
    if (quality < minimum) continue;
    hits.push({
      quality,
      item: {
        type: "playlist",
        source: "library",
        id: flow.id,
        key: `flow:${flow.id}`,
        name: flow.name,
        trackCount: null,
        sourceFlowId: flow.id,
        coverUrl: null,
        trackMatch: null,
      },
    });
  }
  for (const playlist of playlists) {
    const quality = matchQuality(query, playlist.name);
    const nameMatches = quality >= minimum;
    const trackMatch =
      nameMatches || minimum === MATCH.prefix ? null : findTrackMatch(query, playlist);
    if (!nameMatches && !trackMatch) continue;
    hits.push({
      quality: nameMatches ? quality : MATCH.none,
      item: {
        type: "playlist",
        source: "library",
        id: playlist.id,
        key: `playlist:${playlist.id}`,
        name: playlist.name,
        trackCount: playlist.tracks.length,
        sourceFlowId: null,
        coverUrl: null,
        trackMatch,
      },
    });
  }
  return hits
    .sort((left, right) => right.quality - left.quality)
    .slice(0, limit)
    .map(({ item }) => item);
}

export type CatalogPlaylist = {
  provider: BrowseProvider;
  curator?: string | null;
  id: string;
  name: string;
  trackCount: number;
  artworkUrl: string | null;
};

export const toPlaylistResult = (playlist: CatalogPlaylist): PlaylistSearchResult => ({
  type: "playlist",
  ...(playlist.curator && { curator: playlist.curator }),
  source: playlist.provider,
  id: playlist.id,
  key: `${playlist.provider}-playlist:${playlist.id}`,
  name: playlist.name,
  trackCount: playlist.trackCount,
  sourceFlowId: null,
  coverUrl: playlist.artworkUrl,
  trackMatch: null,
});

export const matchingPlaylists = (query: SearchQuery, playlists: CatalogPlaylist[]) =>
  playlists
    .map((playlist) => ({ playlist, quality: matchQuality(query, playlist.name) }))
    .filter(({ quality }) => quality > MATCH.none)
    .sort((left, right) => right.quality - left.quality)
    .map(({ playlist }) => playlist);
