import { useHiddenPlaylistTracks } from "../contexts/PlaylistBulkActions";
import { playableAlbumTracks } from "../pages/library/albumPlayback";
import { mapPreviewTracks } from "../pages/deezerPreviewTracks";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import {
  playlistCardPlayback,
  playlistQueue,
  withSyncedPreviews,
} from "../utils/trackAvailability";
import { playlistJobsQueryOptions } from "../utils/playlistQueryOptions";
import { usePluginActions } from "./usePluginActions";
import { useCatalogCollection, type PlayableCollection } from "./useCatalogCollection";
import { useEffect, useId, useSyncExternalStore } from "react";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useLounge } from "../contexts/LoungeContext";
import { useToast } from "../contexts/ToastContext";
import { getArtistPreview, releaseTracksQueryOptions } from "../utils/api/endpoints/artists";
import { parseResponse } from "hono/client";
import { libraryArtistsClient } from "../utils/api/clients/libraryArtists";
import {
  normalizePreviewTrack,
  playlistPlaybackSource,
  type PlaylistOrigin,
  normalizeStreamQueueTrack,
  normalizePlaylistQueueTrack,
} from "../utils/audioQueue";
import type { CatalogFavorite } from "./useCatalogFavorites";
import { queryClient } from "../queryClient";
import { browsePlaylistQueryOptions } from "../queryOptions";
import { useAuth } from "../contexts/AuthContext";
import { catalogIdentity } from "../../../lib/catalogFavorite.ts";

const previewId = (item: CatalogFavorite) =>
  item.kind === "artist" ? item.id : "preview:" + catalogIdentity(item);

type SampleItem = Exclude<CatalogFavorite, { kind: "playlist" }>;
type BrowseItem = Extract<CatalogFavorite, { kind: "playlist" }> & { fullTrackCount?: number };

async function loadPreview(item: SampleItem, signal: AbortSignal) {
  const id = previewId(item);
  if (item.kind === "artist") {
    const { tracks } = await getArtistPreview(item.id, item.name, { signal });
    const track = tracks.find((t) => t.preview_url);
    return track && normalizePreviewTrack(track, item.name, { artistMbid: item.id });
  }
  const tracks = await queryClient.fetchQuery(releaseTracksQueryOptions(item.id));
  const track = tracks.find((t) => t.preview_url);
  return (
    track &&
    normalizePreviewTrack(
      { id, title: track.title || track.trackName, preview_url: track.preview_url },
      item.artistName,
      {
        artistMbid: item.artistId,
        albumMbid: item.id,
        album: item.name,
        trackMbid: track.mbid,
        durationMs: track.length,
      },
    )
  );
}

async function loadBrowsePlayback(item: BrowseItem, userId: number | undefined) {
  const playlist = await queryClient.fetchQuery(
    browsePlaylistQueryOptions(userId, item.provider, item.id),
  );
  const { tracks, sample } = playlistCardPlayback(mapPreviewTracks(playlist.tracks, item.id));
  return {
    tracks: tracks.map((track) => normalizePlaylistQueueTrack(track)),
    sample: sample && normalizePlaylistQueueTrack({ ...sample, id: previewId(item) }),
  };
}

type PlayableItem =
  | SampleItem
  | BrowseItem
  | { kind: "library-artist"; id: string; name: string; load?: PlayableCollection["load"] }
  | {
      kind: "library-album";
      id: number;
      name: string;
      mbid?: string | null;
      load?: PlayableCollection["load"];
    }
  | {
      kind: "library-playlist";
      id: string;
      name: string;
      recordHistory?: boolean;
      catalog?: PlaylistOrigin | null;
      flow?: boolean;
      previewOnly?: boolean;
    }
  | { kind: "chart"; id: string; name: string; resolve: () => Promise<SampleItem | null> };

async function loadPlaylist(
  item: Extract<PlayableItem, { kind: "library-playlist" }>,
  removed?: ReadonlySet<string>,
) {
  const tracks = await queryClient.fetchQuery(playlistJobsQueryOptions(item.id));
  const playable =
    item.previewOnly && !item.flow
      ? withSyncedPreviews(tracks, resolveAuthenticatedApiAssetUrl)
      : tracks;
  return playlistQueue(playable, item.previewOnly)
    .filter((track) => !removed?.has(track.id))
    .map((track) => normalizePlaylistQueueTrack(track, { recordHistory: item.recordHistory }));
}

function collectionFor(
  item: PlayableItem,
  userId: number | undefined,
  hidden: ReturnType<typeof useHiddenPlaylistTracks>,
): PlayableCollection | null {
  const { name: label } = item;
  switch (item.kind) {
    case "library-artist":
      return {
        source: { type: "library-artist", id: item.id, label },
        load:
          item.load ??
          (async (signal) => {
            const { tracks } = await parseResponse(
              libraryArtistsClient.artists[":mbid"].queue.$get(
                { param: { mbid: item.id } },
                { init: { signal } },
              ),
            );
            return tracks.map(normalizeStreamQueueTrack);
          }),
      };
    case "library-album":
      return {
        source: { type: "album", id: item.id, label },
        load: item.load ?? (() => playableAlbumTracks(item.id, item.mbid)),
      };
    case "library-playlist":
      return {
        source: item.flow
          ? { type: "flow", id: item.id, label }
          : playlistPlaybackSource(item, item.catalog),
        load: () => loadPlaylist(item, hidden.get(item.id)),
      };
    case "playlist":
      return {
        source: playlistPlaybackSource(item),
        load: async () => (await loadBrowsePlayback(item, userId)).tracks,
      };
    case "album":
    case "artist":
    case "chart":
      return null;
  }
}

function playbackTarget(
  item: PlayableItem,
  userId: number | undefined,
  hidden: ReturnType<typeof useHiddenPlaylistTracks>,
  active?: string | number | null,
) {
  if (
    item.kind === "library-album" &&
    item.mbid &&
    active === "preview:" + catalogIdentity({ kind: "album", id: item.mbid })
  ) {
    return { collection: null, sample: null, id: active, previewOnly: true };
  }
  if (item.kind === "playlist" && (item.fullTrackCount === 0 || active === previewId(item))) {
    return { collection: null, sample: null, id: previewId(item), previewOnly: true };
  }
  const collection = collectionFor(item, userId, hidden);
  if (collection)
    return {
      collection,
      sample: null,
      id: collection.source.type + ":" + collection.source.id,
      previewOnly: item.kind === "library-playlist" && item.previewOnly,
    };
  const sample = item.kind === "artist" || item.kind === "album" ? item : null;
  return {
    collection: null,
    sample,
    id: sample ? previewId(sample) : String(item.id),
    previewOnly: true,
  };
}

function canQueue(item: PlayableItem) {
  if (item.kind === "playlist") return item.provider === "mix" || Boolean(item.fullTrackCount);
  return item.kind !== "library-playlist" || !item.previewOnly;
}

function collectionPlugins(item: PlayableItem, plugins: ReturnType<typeof usePluginActions>) {
  if (item.kind === "library-artist") return plugins("artist", { artistId: item.id });
  if (item.kind === "library-album") return plugins("album", { albumId: item.id });
  return [];
}

type PlaybackStart = { startTrackId?: number | string; shuffle?: boolean };

type PlaybackRequest = { id: string; owner: string; controller: AbortController };
let activeRequest: PlaybackRequest | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function setRequest(request: PlaybackRequest | null) {
  activeRequest = request;
  for (const listener of listeners) listener();
}

export function useCatalogPlayback() {
  const { user } = useAuth();
  const { lounge } = useLounge();
  const hidden = useHiddenPlaylistTracks();
  const collectionItems = useCatalogCollection();
  const plugins = usePluginActions();
  const { preview, currentTrack, matchesSource, isPlaying, isLoading, playQueue, togglePlayPause } =
    useAudioQueue();
  const { showInfo, showError } = useToast();
  const owner = useId();
  const pendingId = useSyncExternalStore(subscribe, () => activeRequest?.id);
  const source =
    typeof currentTrack?.id === "string" && currentTrack.id.startsWith("preview:")
      ? currentTrack.id
      : currentTrack?.artistMbid;
  const canPreview = Boolean(preview) && !lounge;
  const previewActive = Boolean(preview?.active);
  useEffect(
    () => () => {
      if (activeRequest?.owner !== owner) return;
      activeRequest.controller.abort();
      setRequest(null);
    },
    [owner, currentTrack?.entryId, canPreview],
  );

  function isCurrent(
    collection: PlayableCollection | null,
    id: string | number,
    previewOnly: boolean,
  ) {
    if (!collection) return previewActive && source === id;
    return (
      !previewActive &&
      Boolean(currentTrack?.isPreview) === previewOnly &&
      matchesSource(collection.source)
    );
  }

  async function startBrowse(item: BrowseItem, signal: AbortSignal, options: PlaybackStart) {
    const { tracks, sample } = await loadBrowsePlayback(item, user?.id);
    signal.throwIfAborted();
    if (tracks.length) playQueue(tracks, { source: playlistPlaybackSource(item), ...options });
    else if (sample && canPreview) preview?.start(sample);
    else showInfo(`No playable tracks for ${item.name}`);
  }

  return function playbackFor(item: PlayableItem) {
    const { name } = item;
    const { collection, sample, id, previewOnly } = playbackTarget(
      item,
      user?.id,
      hidden,
      previewActive ? source : null,
    );
    if (!collection && !canPreview) return null;
    const current = isCurrent(collection, id, Boolean(previewOnly));
    const playing = Boolean(current && (!collection || isPlaying || isLoading));
    const loading = pendingId === id;
    const items = collection && canQueue(item) ? collectionItems(collection) : [];

    async function start(signal: AbortSignal, options: PlaybackStart) {
      if (item.kind === "playlist") return startBrowse(item, signal, options);
      if (collection) {
        const tracks = await collection.load(signal);
        signal.throwIfAborted();
        if (!tracks.length) {
          showInfo(`No playable tracks for ${name}`);
          return;
        }
        if (
          options.startTrackId != null &&
          !tracks.some((track) => String(track.id) === String(options.startTrackId))
        ) {
          showInfo("This track is no longer available.");
          return;
        }
        playQueue(tracks, { source: collection.source, ...options });
      } else {
        const resolved = item.kind === "chart" ? await item.resolve() : sample;
        signal.throwIfAborted();
        if (!resolved) return;
        const track = await loadPreview(resolved, signal);
        signal.throwIfAborted();
        if (track) preview?.start(track);
        else showInfo(`No preview found for ${name}`);
      }
    }

    function toggle() {
      if (activeRequest?.id === id) return;
      if (!current) return request();
      activeRequest?.controller.abort();
      setRequest(null);
      if (collection) togglePlayPause();
      else preview?.end();
    }

    async function request(options: PlaybackStart = {}) {
      activeRequest?.controller.abort();
      const controller = new AbortController();
      setRequest({ id, owner, controller });
      const { signal } = controller;
      try {
        await start(signal, options);
      } catch {
        if (!signal.aborted) showError(`Couldn’t play ${name}. Try again.`);
      } finally {
        if (activeRequest?.controller === controller) setRequest(null);
      }
    }

    return {
      playing,
      loading,
      toggle,
      shuffle: () => request({ shuffle: true }),
      track: (trackId: number | string) => {
        const active = current && String(currentTrack?.libraryTrackId) === String(trackId);
        return {
          active,
          playing: active && playing,
          loading: active && isLoading,
          onPlay: () => (active ? toggle() : request({ startTrackId: trackId })),
        };
      },
      sample: !collection,
      previewOnly,
      items,
      pluginItems: collectionPlugins(item, plugins),
    };
  };
}

export type CatalogPlayback = ReturnType<typeof useCatalogPlayback>;
