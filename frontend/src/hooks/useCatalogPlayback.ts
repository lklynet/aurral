import { useHiddenPlaylistTracks } from "../contexts/PlaylistBulkActions";
import { playableAlbumTracks } from "../pages/library/albumPlayback";
import { mapPreviewTracks } from "../pages/deezerPreviewTracks";
import { playlistQueue } from "../utils/trackAvailability";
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

async function loadPreview(item: CatalogFavorite, signal: AbortSignal, userId: number | undefined) {
  const id = previewId(item);
  if (item.kind === "artist") {
    const { tracks } = await getArtistPreview(item.id, item.name, { signal });
    const track = tracks.find((t) => t.preview_url);
    return track && normalizePreviewTrack(track, item.name, { artistMbid: item.id });
  }
  if (item.kind === "album") {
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
  const playlist = await queryClient.fetchQuery(
    browsePlaylistQueryOptions(userId, item.provider, item.id),
  );
  const track = playlist.tracks.find((t) => !t.owned && t.preview_url);
  return track && normalizePreviewTrack({ ...track, id, title: track.trackName }, track.artistName);
}

type PlayableItem =
  | (CatalogFavorite & { playFull?: boolean })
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
      flow?: boolean;
      previewOnly?: boolean;
    }
  | { kind: "chart"; id: string; name: string; resolve: () => Promise<CatalogFavorite | null> };

async function loadPlaylist(
  item: Extract<PlayableItem, { kind: "library-playlist" }>,
  removed?: ReadonlySet<string>,
) {
  const tracks = await queryClient.fetchQuery(playlistJobsQueryOptions(item.id));
  return playlistQueue(tracks, item.previewOnly)
    .filter((track) => !removed?.has(track.id))
    .map((track) => normalizePlaylistQueueTrack(track, { recordHistory: item.recordHistory }));
}

function browseCollection(
  item: Extract<PlayableItem, { kind: "playlist" }>,
  userId: number | undefined,
): PlayableCollection | null {
  if (item.provider !== "mix" && !item.playFull) return null;
  return {
    source: { type: item.provider + "-playlist", id: item.id, label: item.name },
    load: async () => {
      const { tracks } = await queryClient.fetchQuery(
        browsePlaylistQueryOptions(userId, item.provider, item.id),
      );
      return playlistQueue(mapPreviewTracks(tracks, item.id)).map((track) =>
        normalizePlaylistQueueTrack(track),
      );
    },
  };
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
        source: { type: item.flow ? "flow" : "playlist", id: item.id, label },
        load: () => loadPlaylist(item, hidden.get(item.id)),
      };
    case "playlist":
      return browseCollection(item, userId);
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
  const sampling = item.kind === "playlist" && active === previewId(item);
  const collection = sampling ? null : collectionFor(item, userId, hidden);
  if (collection)
    return {
      collection,
      sample: null,
      id: collection.source.type + ":" + collection.source.id,
      previewOnly: item.kind === "library-playlist" && item.previewOnly,
    };
  const sample =
    item.kind === "artist" || item.kind === "playlist" || item.kind === "album" ? item : null;
  return {
    collection: null,
    sample,
    id: sample ? previewId(sample) : String(item.id),
    previewOnly: true,
  };
}

function collectionPlugins(item: PlayableItem, plugins: ReturnType<typeof usePluginActions>) {
  if (item.kind === "library-artist") return plugins("artist", { artistId: item.id });
  if (item.kind === "library-album") return plugins("album", { albumId: item.id });
  return [];
}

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
    const items = collection && !previewOnly ? collectionItems(collection) : [];

    async function start(signal: AbortSignal) {
      if (collection) {
        const tracks = await collection.load(signal);
        signal.throwIfAborted();
        if (!tracks.length) {
          showInfo(`No playable tracks for ${name}`);
          return;
        }
        playQueue(tracks, { source: collection.source });
      } else {
        const resolved = item.kind === "chart" ? await item.resolve() : sample;
        signal.throwIfAborted();
        if (!resolved) return;
        const track = await loadPreview(resolved, signal, user?.id);
        signal.throwIfAborted();
        if (track) preview?.start(track);
        else showInfo(`No preview found for ${name}`);
      }
    }

    async function toggle() {
      if (activeRequest?.id === id) return;
      activeRequest?.controller.abort();
      if (current) {
        setRequest(null);
        if (collection) togglePlayPause();
        else preview?.end();
        return;
      }

      const controller = new AbortController();
      setRequest({ id, owner, controller });
      const { signal } = controller;
      try {
        await start(signal);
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
      sample: !collection,
      previewOnly,
      items,
      pluginItems: collectionPlugins(item, plugins),
    };
  };
}

export type CatalogPlayback = ReturnType<typeof useCatalogPlayback>;
