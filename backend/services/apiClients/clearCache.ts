import { listenbrainzCache } from "./listenbrainz.ts";
import { clearDeezerCaches } from "./deezer.ts";
import { clearItunesCaches } from "./itunes.ts";
import { musicbrainzArtistNameCache, musicbrainzTagArtistsCache } from "./musicbrainz.ts";
import {
  clearPrefetchedYoutubeSongSearches,
  clearPrefetchedYoutubeWebVideoSearches,
  youtubeArtistVideosCache,
  youtubeVideoCache,
} from "./youtube.ts";
import { clearPreviews } from "../previewStream.ts";
import { clearYoutubeSongs } from "../youtubeMatches.ts";
import { clearPrefetchedYtdlpCovers } from "../ytdlpSource.ts";
import { lrclibCache } from "./lrclib.ts";
import { clearMetadataProviderCaches } from "../providers/metadataProvider.ts";
import { clearReleaseManifests } from "../releaseResolver.ts";
import { resumePausedServices } from "./outagePause.ts";

export function clearApiCaches() {
  clearMetadataProviderCaches();
  clearReleaseManifests();
  listenbrainzCache.flushAll();
  clearDeezerCaches();
  clearItunesCaches();
  musicbrainzArtistNameCache.flushAll();
  musicbrainzTagArtistsCache.flushAll();
  youtubeVideoCache.flushAll();
  youtubeArtistVideosCache.flushAll();
  clearPrefetchedYoutubeSongSearches();
  clearPrefetchedYoutubeWebVideoSearches();
  clearYoutubeSongs();
  clearPreviews();
  clearPrefetchedYtdlpCovers();
  lrclibCache.flushAll();
  resumePausedServices();
}
