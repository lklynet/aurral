import { genreKey } from "../../../lib/genreKey.ts";
import { playlistTasteKey } from "../../../lib/tasteProfile.ts";
import { dbOps } from "../../db/helpers/index.ts";
import { favoritePlaylistIds } from "../catalogFavorites.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { tasteExclusions } from "../tasteExclusions.ts";
import type { EditorialEntry } from "../providers/metadataMappers.ts";
import { getBlockedArtistKeys } from "./feedback.ts";
import { getUserEditorialImpressions } from "./editorialImpressions.ts";
import type { playlistTaste } from "./playlistTaste.ts";
import { getUserDiscoveryNamespace } from "./userRefreshRequests.ts";

import {
  collectArtistSignals,
  collectGenreSignals,
  fnv1a32,
  safeClock,
  type EditorialProfile,
} from "../../../lib/editorialScoring.ts";
export * from "../../../lib/editorialScoring.ts";
type Taste = ReturnType<typeof playlistTaste>;
function collectSimilarHashes(userId: number, blockedHashes: Set<number>) {
  const similarHashes = new Set<number>();
  const discoveryCache = dbOps.getDiscoveryCache(getUserDiscoveryNamespace(userId));
  for (const rec of discoveryCache.recommendations) {
    if (!rec.id) continue;
    const h = fnv1a32(rec.id.toLowerCase());
    if (!blockedHashes.has(h)) similarHashes.add(h);
  }
  return similarHashes;
}

function collectPlaylistSets(userId: number) {
  const excludedPlaylists = new Set<string>();
  for (const itemKey of tasteExclusions(userId)) {
    if (itemKey.startsWith("discovery-playlist:")) {
      excludedPlaylists.add(itemKey.slice("discovery-playlist:".length));
    }
  }
  const engagedPlaylists = favoritePlaylistIds(userId, "discovery");
  for (const playlist of flowPlaylistConfig.getStaticPlaylistsOwnedByUser(userId)) {
    const src = playlist.importSource;
    if (src?.provider === "aurral-discovery" && src.externalId) {
      engagedPlaylists.add(src.externalId);
    }
  }
  return { excludedPlaylists, engagedPlaylists };
}

export function buildEditorialProfile(
  userId: number,
  taste: Taste | null,
  now = Date.now(),
  timeZone?: string,
): EditorialProfile {
  const { directHashes, blockedHashes } = collectArtistSignals(taste);
  const { genreWeights, channelWeights, preferredDecades } = collectGenreSignals(taste);
  const similarHashes = collectSimilarHashes(userId, blockedHashes);
  const { excludedPlaylists, engagedPlaylists } = collectPlaylistSets(userId);
  const clock = safeClock(now, timeZone);
  const isWeekendEvening =
    (clock.period === "evening" || clock.period === "night") &&
    (clock.weekday === "Friday" || clock.weekday === "Saturday");

  return {
    userId,
    hasTaste: directHashes.size > 0 || genreWeights.size > 0,
    directHashes,
    similarHashes,
    blockedHashes,
    blockedTags: taste?.tags ?? new Set<string>(),
    excludedPlaylists,
    engagedPlaylists,
    genreWeights,
    channelWeights,
    preferredDecades,
    impressions: getUserEditorialImpressions(userId),
    clockPeriod: clock.period,
    isWeekendEvening,
  };
}

export function createEditorialFilter(userId: number, blockedTags: Set<string>) {
  const excludedPlaylists = new Set<string>();
  for (const itemKey of tasteExclusions(userId)) {
    if (itemKey.startsWith("discovery-playlist:")) {
      excludedPlaylists.add(itemKey.slice("discovery-playlist:".length));
    }
  }
  const blockedHashes = new Set<number>();
  for (const key of getBlockedArtistKeys(userId)) {
    if (key.startsWith("mbid:")) blockedHashes.add(fnv1a32(key.slice(5)));
  }
  return (entry: EditorialEntry) => {
    if (excludedPlaylists.has(entry.id)) return false;
    if (excludedPlaylists.has(playlistTasteKey({ type: "discovery-playlist", id: entry.id }) ?? ""))
      return false;
    if (blockedTags.size > 0 && entry.genres.some((g) => blockedTags.has(genreKey(g))))
      return false;
    if (blockedHashes.size > 0 && entry.sigArtists.some((h) => blockedHashes.has(h))) return false;
    return true;
  };
}
