import * as v from "valibot";
import { db } from "../../config/db-sqlite.ts";
import { listenBrainzMix, playableTracks } from "./listenBrainz.ts";
import { canBridge } from "../songBridge.ts";
import { toQueueTracks } from "../queueTracks.ts";
import {
  getDiscoveryPlaylist,
  getDiscoveryPlaylists,
  type CatalogTrack,
} from "./discoveryPlaylists.ts";
import {
  addEditorialPlaylistToLibrary,
  addSyncedPlaylist,
  getEditorialPlaylist,
  getEditorialShelf,
} from "./editorialPlaylists.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { getAurralPlaylist, toImportedAurralPlaylist, withOwnedTracks } from "./aurralPlaylists.ts";
import { getCatalogCover } from "./catalogPlaylists.ts";
import { recordEditorialPlayed } from "./editorialImpressions.ts";
import {
  getPersonMix,
  getUserMix,
  getUserMixes,
  visiblePeople,
  type BlendPartner,
  type Mix,
} from "./mixes.ts";
import { browseCoverStyle, browseCoverUrl, type BrowseCover } from "./browseCovers.ts";
import {
  FRIEND_BLEND_MIX_PREFIX,
  BROWSE_IMPORT_PROVIDERS,
  BROWSE_PROVIDERS,
  type BrowseProvider,
  type ShelfScope,
} from "../../../lib/browsePlaylists.ts";
import { getDeezerArtistPlaylists } from "../importLists/deezerPlaylists.ts";
import type { RequestUser } from "../../middleware/requestUser.ts";
import type { LibraryArtistsRow } from "../../db/rows.ts";
import { communityPlaylist, communityProfile, communityShelf } from "../publicPlaylists.ts";
import { linkedLink } from "../hubLink.ts";
import { creditKey } from "../../../lib/publicPlaylist.ts";
import { artistProbeKeys } from "../../../lib/artistMatch.ts";
import { favoritePlaylistIds } from "../catalogFavorites.ts";
import { searchKey, searchWords } from "../../../lib/searchText.ts";
import { playlistTaste } from "./playlistTaste.ts";
import { requireImportList } from "../importLists/importPlaylist.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { releaseGroupCoverImageUrl } from "../releaseGroupCoverService.ts";

export const browseProviderSchema = v.picklist(BROWSE_PROVIDERS);

const AURRAL = "Aurral";

type BrowsePlaylist<Provider extends BrowseProvider = BrowseProvider> = {
  provider: Provider;
  id: string;
  name: string;
  description: string | null;
  curator: string | null;
  artworkUrl: string | null;
  trackCount: number;
};

const artistsByIdsStmt = db.prepare<[string], Pick<LibraryArtistsRow, "id" | "name" | "mbid">>(
  "SELECT id, name, mbid FROM library_artists WHERE id IN (SELECT value FROM json_each(?))",
);

function mixCovers(mixes: Pick<Mix, "id" | "name" | "trackIds" | "artistId">[]) {
  const leads = new Map(
    toQueueTracks(mixes.flatMap((mix) => mix.trackIds.slice(0, 1))).map((track) => [
      track.libraryTrackId,
      track,
    ]),
  );
  const seedIds = [...new Set(mixes.flatMap((mix) => (mix.artistId ? [mix.artistId] : [])))];
  const seeds = seedIds.length
    ? new Map(artistsByIdsStmt.all(JSON.stringify(seedIds)).map((row) => [row.id, row]))
    : new Map<number, Pick<LibraryArtistsRow, "id" | "name" | "mbid">>();
  return mixes.map((mix): BrowseCover => {
    const seed = mix.artistId ? seeds.get(mix.artistId) : undefined;
    const lead = leads.get(mix.trackIds[0] ?? -1);
    let artist: BrowseCover["artist"] = null;
    if (seed) artist = { artistName: seed.name, artistMbid: seed.mbid };
    else if (lead) artist = { artistName: lead.artist, artistMbid: lead.artistMbid };
    return {
      title: mix.name,
      ...browseCoverStyle("mix", mix.id),
      artist,
    };
  });
}

const discoveryCover = (playlist: {
  id: string;
  name: string;
  tracks: CatalogTrack[];
  cover?: BrowseCover;
}) => {
  if (playlist.cover) return playlist.cover;
  const lead = playlist.tracks[0];
  return {
    title: playlist.name,
    ...browseCoverStyle("discovery", playlist.id),
    artist: lead ? { artistName: lead.artistName, artistMbid: lead.artistMbid ?? null } : null,
  } satisfies BrowseCover;
};

const communityCover = (id: string, title: string, artist: string | null | undefined) =>
  ({
    title,
    ...browseCoverStyle("community", id),
    artist: artist ? { artistName: artist, artistMbid: null } : null,
  }) satisfies BrowseCover;

async function communityCoverOf(
  id: string,
  manifest?: { title: string; tracks: { artistName: string }[] },
) {
  const listed = (await communityShelf()).find((playlist) => playlist.id === id);
  if (listed) return communityCover(id, listed.title, listed.artist);
  const source = manifest ?? (await communityPlaylist(id)).manifest;
  return communityCover(id, source.title, source.tracks[0]?.artistName);
}

export async function getBrowseCover(user: RequestUser, provider: BrowseProvider, id: string) {
  if (provider === "listenbrainz") return (await listenBrainzMix(user.id, id)).cover;
  if (provider === "community") return communityCoverOf(id);
  if (provider === "discovery") {
    const playlist = getDiscoveryPlaylist(user.id, id);
    return playlist ? discoveryCover(playlist) : getCatalogCover(user.id, id);
  }
  if (provider === "mix") {
    const mix = await getUserMix(user.id, id);
    return mix && (mixCovers([mix])[0] ?? null);
  }
  return null;
}

function mixCards(userMixes: Mix[]) {
  const covers = mixCovers(userMixes);
  return userMixes.map((mix, index): BrowsePlaylist<"mix"> => {
    const cover = covers[index];
    return {
      provider: "mix",
      id: mix.id,
      name: mix.name,
      description: mix.description,
      curator: AURRAL,
      artworkUrl: cover ? browseCoverUrl("mix", mix.id, cover) : null,
      trackCount: mix.trackIds.length,
    };
  });
}

export async function getPersonPlaylists(
  user: RequestUser,
  person: number | BlendPartner,
  now = Date.now(),
) {
  const resolved =
    typeof person === "number"
      ? visiblePeople(user.id, now).find((each) => each.id === person)
      : person;
  if (!resolved) return [];
  const found = await Promise.all([
    getPersonMix(user.id, resolved, "blend", now),
    getPersonMix(user.id, resolved, "listens", now),
  ]);
  return mixCards(found.filter((mix) => mix !== null));
}

export async function getMadeForYou(user: RequestUser, timeZone?: string) {
  const mixes = mixCards(await getUserMixes(user.id, Date.now(), timeZone));
  const discovery = getDiscoveryPlaylists(user.id).map((playlist): BrowsePlaylist<"discovery"> => ({
    provider: "discovery",
    id: playlist.id,
    name: playlist.name,
    description: playlist.description,
    curator: AURRAL,
    artworkUrl: browseCoverUrl("discovery", playlist.id, discoveryCover(playlist)),
    trackCount: playlist.tracks.length,
  }));
  return { discovery, mixes, canBridge: canBridge() };
}

const deezer = (playlist: Omit<BrowsePlaylist, "provider">): BrowsePlaylist => ({
  ...playlist,
  provider: "deezer",
});

export async function getPlaylistShelf(user: RequestUser, scope?: ShelfScope) {
  const { forYou, categories } = await getEditorialShelf(user, scope);
  return {
    forYou: forYou.map(deezer),
    categories: categories.map((category) => ({
      ...category,
      playlists: category.playlists.map(deezer),
    })),
  };
}

const communityCard = (playlist: Awaited<ReturnType<typeof communityShelf>>[number]) =>
  ({
    provider: "community",
    id: playlist.id,
    name: playlist.title,
    description: null,
    curator: `@${playlist.handle}`,
    artworkUrl: browseCoverUrl(
      "community",
      playlist.id,
      communityCover(playlist.id, playlist.title, playlist.artist),
    ),
    trackCount: playlist.trackCount,
  }) satisfies BrowsePlaylist;

function titleGenres(title: string) {
  const words = searchWords(title);
  const phrases = new Set<string>();
  for (const [index, word] of words.entries()) {
    let phrase = word;
    phrases.add(phrase);
    for (const next of words.slice(index + 1, index + 4)) {
      phrase += next;
      phrases.add(phrase);
    }
  }
  return phrases;
}

type CommunityList = Awaited<ReturnType<typeof communityShelf>>[number];
type Taste = ReturnType<typeof playlistTaste>;

function communityAffinity(taste: Taste) {
  const artists = new Map<number, number>();
  for (const [key, count] of taste.artistWeights) artists.set(creditKey(key), Math.log1p(count));
  const blocked = new Set([...taste.blocked].map(creditKey));
  const genres = [...taste.genres]
    .sort(([, a], [, b]) => b - a)
    .slice(0, 20)
    .map(([name]) => searchKey(name));
  const blockedGenres = [...taste.tags].map(searchKey);
  const styleMatch = (list: CommunityList) => {
    const style = list.style;
    const title = titleGenres(list.title);
    if (
      blockedGenres.some((tag) => title.has(tag)) ||
      style?.genres.some((tag) => taste.tags.has(tag)) ||
      style?.eras.some(({ genre }) => taste.tags.has(genre))
    )
      return null;
    if (!style?.genres.length) return genres.some((genre) => title.has(genre)) ? 0.35 : 0;
    const eraMatch = taste.eras.some(({ key, decade }) =>
      style.eras.some((era) => era.decade === decade && era.genre === key),
    );
    if (eraMatch) return 3;
    const genreWeight = style.genres.reduce(
      (highest, genre) => Math.max(highest, taste.genres.get(genre) ?? 0),
      0,
    );
    if (!genreWeight) return 0;
    const eraOverlap = taste.eras.some(({ decade }) => style.decades.includes(decade));
    return 1 + (eraOverlap ? 0.25 : 0) + Math.min(1, Math.log1p(genreWeight) / 4);
  };
  return (list: CommunityList) => {
    const names = list.artists ?? (list.artist ? [list.artist] : []);
    const keys =
      list.artistKeys ?? names.flatMap((name) => artistProbeKeys({ name }).map(creditKey));
    if (keys.some((key) => blocked.has(key))) return null;
    const style = styleMatch(list);
    if (style === null) return null;
    const matches = keys.reduce((sum, key) => sum + (artists.get(key) ?? 0), 0);
    const count = list.artistCount ?? names.length;
    const breadth = Math.sqrt(Math.max(1, count / 30));
    const variety = 1 + Math.min(count, 8) / 40;
    return (style + Math.min(4, matches / breadth)) * variety;
  };
}

export async function getCommunityPlaylists(userId?: number) {
  const shelf = await communityShelf();
  const playlists = shelf.map(communityCard);
  if (!userId) return { playlists };
  if (!shelf.length) return { playlists, recommended: [] };
  const taste = playlistTaste(userId);
  const mine = linkedLink(userId)?.handle;
  const favorites = favoritePlaylistIds(userId, "community");
  const affinity = communityAffinity(taste);
  const ranked = shelf
    .flatMap((list) => {
      if (list.handle === mine || favorites.has(list.id) || list.trackCount < 5) return [];
      const score = affinity(list);
      return score === null ? [] : [{ id: list.id, handle: list.handle, score, style: list.style }];
    })
    .sort((a, b) => b.score - a.score);
  const creators = new Set<string>();
  const recommended = [];
  for (const { id, handle, score } of ranked) {
    if (creators.has(handle)) continue;
    if (score === 0 && (recommended.length || taste.artistWeights.size || taste.genres.size)) break;
    creators.add(handle);
    recommended.push(id);
    if (recommended.length === 4) break;
  }
  const styles = Object.fromEntries(
    ranked.flatMap(({ id, style }) => (style ? [[id, style] as const] : [])),
  );
  return { playlists, recommended, styles };
}

export async function getCommunityProfile(user: RequestUser, handle: string) {
  const here = visiblePeople(user.id).find((person) => person.handle === handle);
  const [profile, blend] = await Promise.all([
    communityProfile(handle),
    here
      ? getPersonMix(user.id, here, "blend")
      : getUserMix(user.id, `${FRIEND_BLEND_MIX_PREFIX}${handle}`),
  ]);
  return (
    profile && {
      handle: profile.handle,
      playlists: profile.playlists.map(communityCard),
      blend: mixCards(blend ? [blend] : [])[0] ?? null,
    }
  );
}

export const getArtistPlaylists = async (deezerArtistId: string) =>
  (await getDeezerArtistPlaylists(deezerArtistId)).map(deezer);

function aurralCover(playlist: Awaited<ReturnType<typeof getAurralPlaylist>>) {
  return playlist.provider === "discovery" ? discoveryCover(playlist) : mixCovers([playlist])[0];
}

export async function getBrowsePlaylist(user: RequestUser, provider: BrowseProvider, id: string) {
  const syncedId = () =>
    flowPlaylistConfig.findSyncedPlaylist(user.id, BROWSE_IMPORT_PROVIDERS[provider], id)?.id ??
    null;
  if (provider === "listenbrainz") {
    const { card, tracks } = await listenBrainzMix(user.id, id);
    return {
      ...card,
      updateCadence: "weekly" as const,
      tracks: playableTracks(tracks),
      libraryPlaylistId: syncedId(),
    };
  }
  if (provider === "deezer") {
    const playlist = await getEditorialPlaylist(user, id);
    return {
      ...playlist,
      provider,
      updatedAt: null,
      updateCadence: null,
      tracks: withOwnedTracks(playlist.tracks),
    };
  }
  if (provider === "community") {
    const { handle, manifest } = await communityPlaylist(id);
    return {
      provider,
      id,
      name: manifest.title,
      description: null,
      curator: `@${handle}`,
      artworkUrl: browseCoverUrl("community", id, await communityCoverOf(id, manifest)),
      updatedAt: null,
      updateCadence: null,
      tracks: withOwnedTracks(
        manifest.tracks.map((track) => ({
          artistName: track.artistName,
          artistMbid: track.artistMbid,
          trackName: track.title,
          trackMbid: track.trackMbid,
          albumName: track.albumTitle,
          albumMbid: track.albumMbid,
          durationMs: track.durationMs,
          preview_url: deezerPreviewSearchPath(track.artistName, track.title, track.durationMs),
          artworkUrl: track.albumMbid ? releaseGroupCoverImageUrl(track.albumMbid) : null,
          deezerAlbumId: null,
        })),
      ),
      libraryPlaylistId: syncedId(),
    };
  }
  const playlist = await getAurralPlaylist(provider, user.id, id);
  const cover = aurralCover(playlist);
  return {
    provider,
    id: playlist.id,
    name: playlist.name,
    description: playlist.description,
    curator: AURRAL,
    artworkUrl: cover ? browseCoverUrl(provider, playlist.id, cover) : null,
    ...("listenBrainzSeed" in playlist &&
      typeof playlist.listenBrainzSeed === "string" && {
        listenBrainzSeed: playlist.listenBrainzSeed,
      }),
    updatedAt: playlist.updatedAt,
    updateCadence: playlist.updateCadence,
    tracks: playlist.tracks,
    libraryPlaylistId: syncedId(),
  };
}

export async function saveBrowsePlaylist(user: RequestUser, provider: BrowseProvider, id: string) {
  if (provider === "deezer") return addEditorialPlaylistToLibrary(user, id);
  if (provider === "listenbrainz")
    return addSyncedPlaylist(user, {
      provider: BROWSE_IMPORT_PROVIDERS[provider],
      externalId: id,
      sourceName: "ListenBrainz",
      load: async () => {
        const { card, cover, tracks, stats } = await listenBrainzMix(user.id, id);
        return { name: card.name, description: null, browseCover: cover, tracks, stats };
      },
    });
  if (provider === "community") {
    return addSyncedPlaylist(user, {
      provider: BROWSE_IMPORT_PROVIDERS[provider],
      externalId: id,
      sourceName: "aurral.org",
      load: async () => {
        const playlist = await requireImportList(BROWSE_IMPORT_PROVIDERS[provider]).fetch({
          userId: user.id,
          externalId: id,
        });
        const name = playlist.name ?? id;
        const browseCover = await communityCoverOf(id, { title: name, tracks: playlist.tracks });
        return { ...playlist, name, description: null, browseCover };
      },
    });
  }
  if (provider === "discovery") recordEditorialPlayed(user.id, id);
  return addSyncedPlaylist(user, {
    provider: BROWSE_IMPORT_PROVIDERS[provider],
    externalId: id,
    sourceName: AURRAL,
    load: async () => {
      const playlist = await getAurralPlaylist(provider, user.id, id);
      return { ...toImportedAurralPlaylist(playlist), browseCover: aurralCover(playlist) };
    },
  });
}
