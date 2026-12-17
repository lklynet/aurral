import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { searchKey } from "../../../lib/searchText.ts";
import ArtworkImage from "./ArtworkImage";
import { ChevronRight, Download, Music, Play } from "./icons";
import RouteLink from "./RouteLink";
import TooltipButton from "./TooltipButton";
import { useAudioQueue, useAudioQueueActions } from "../contexts/audioQueueContext";
import { useAuth } from "../contexts/AuthContext";
import {
  openPluginPlaylistPreview,
  usePluginPlacements,
  type PluginSearchData,
} from "../hooks/usePluginActions.ts";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import { searchTrackPayload, type UnifiedFilter } from "../pages/searchPageUtils";
import { queryKeys } from "../queryClient.ts";
import { normalizeQueueTrack, normalizeStreamQueueTrack } from "../utils/audioQueue.ts";
import { pluginsClient } from "../utils/api/clients/plugins.ts";
import type { SearchItem } from "../utils/searchNavigation";
import "./PluginSectionList.css";

export type PluginSearchResultItem = PluginSearchData["results"][number];

const PLUGIN_SEARCH_STALE_MS = 60_000;

function matchesFilter(item: PluginSearchResultItem, filter: UnifiedFilter) {
  if (filter === "all") return true;
  if (filter === "tracks") return item.type === "track";
  if (filter === "albums") return item.type === "album";
  if (filter === "artists") return item.type === "artist";
  if (filter === "playlists") return item.type === "playlist";
  return false;
}

type NativeSections = { artists: SearchItem[]; albums: SearchItem[]; songs: SearchItem[] };

function pluginSong(item: Extract<PluginSearchResultItem, { type: "track" }>): SearchItem {
  return {
    title: item.title,
    artistName: item.artist,
    albumTitle: item.album,
    durationMs: item.durationMs,
    trackMbid: item.mbid,
    artistMbid: item.artistMbid,
    albumMbid: item.albumMbid,
    libraryTrackId: item.trackId?.toString(),
  };
}

function recordingIdentity(song: SearchItem) {
  const libraryId = song.libraryTrackId ?? (song.source === "library" ? song.id : null);
  const artist = searchKey(song.artistName);
  const title = searchKey(song.title);
  return {
    libraryId: libraryId?.toString(),
    mbid: song.trackMbid?.toLowerCase(),
    key:
      artist && title && song.durationMs != null && song.durationMs > 0
        ? `${artist}|${title}|${Math.round(song.durationMs / 1000)}`
        : null,
  };
}

export function filterPluginSearchResults(
  raw: PluginSearchResultItem[],
  filter: UnifiedFilter,
  sections: NativeSections,
) {
  if (!raw.length) return [];
  const songs = sections.songs.map(recordingIdentity);
  const artistMbids = new Set(
    sections.artists.flatMap((artist) =>
      artist.id && typeof artist.id === "string" ? [artist.id.toLowerCase()] : [],
    ),
  );
  const albumMbids = new Set(
    sections.albums.flatMap((album) =>
      album.id && typeof album.id === "string" ? [album.id.toLowerCase()] : [],
    ),
  );
  return raw.filter((item) => {
    if (!matchesFilter(item, filter)) return false;
    if (item.type === "track") {
      const song = recordingIdentity(pluginSong(item));
      const duplicate = songs.some((seen) => {
        if (song.libraryId && song.libraryId === seen.libraryId) return true;
        if (song.mbid && seen.mbid) return song.mbid === seen.mbid;
        return song.key !== null && song.key === seen.key;
      });
      if (duplicate) return false;
      songs.push(song);
    }
    if (item.type === "artist" && item.mbid && artistMbids.has(item.mbid.toLowerCase())) {
      return false;
    }
    if (
      item.type === "album" &&
      item.releaseGroupMbid &&
      albumMbids.has(item.releaseGroupMbid.toLowerCase())
    ) {
      return false;
    }
    return true;
  });
}

export function usePluginSearchResults({
  query,
  enabled,
  filter,
  sections,
}: {
  query: string;
  enabled: boolean;
  filter: UnifiedFilter;
  sections: NativeSections;
}) {
  const { user, hasFeature } = useAuth();
  const placements = usePluginPlacements();
  const active = Boolean(
    enabled && query && user && hasFeature("pluginSearch") && placements.search,
  );

  const searchQuery = useQuery({
    queryKey: queryKeys.pluginSearch(user?.id, query),
    enabled: active,
    staleTime: PLUGIN_SEARCH_STALE_MS,
    retry: false,
    queryFn: ({ signal }) =>
      parseResponse(pluginsClient.search.$get({ query: { q: query } }, { init: { signal } })),
  });

  const results = useMemo(
    () =>
      active ? filterPluginSearchResults(searchQuery.data?.results ?? [], filter, sections) : [],
    [active, filter, sections, searchQuery.data?.results],
  );

  return {
    results,
    isLoading: active && searchQuery.isLoading,
  };
}

function SearchArt({ artworkUrl, fallback }: { artworkUrl: string | null; fallback?: boolean }) {
  if (!artworkUrl && !fallback) return null;
  return (
    <span className="plugin-row__art" aria-hidden="true">
      {artworkUrl ? (
        <ArtworkImage src={artworkUrl} sizes="40px" alt="" loading="lazy" />
      ) : (
        <Music />
      )}
    </span>
  );
}

function PluginSearchTrackRow({
  item,
  itemKey,
}: {
  item: Extract<PluginSearchResultItem, { type: "track" }>;
  itemKey: string;
}) {
  const { playQueue } = useAudioQueueActions();
  const { preview } = useAudioQueue();
  const save = useTrackSaveActions();
  const addToLibrary = save.onAddTrackToLibrary;

  let leading: React.ReactNode = <SearchArt artworkUrl={item.artworkUrl} fallback />;
  if (item.owned) {
    const owned = item.owned;
    leading = (
      <TooltipButton
        label={`Play ${item.title}`}
        className="btn btn-secondary plugin-row__play"
        onClick={() =>
          playQueue([normalizeStreamQueueTrack(owned)], {
            source: { type: "plugin", id: `${item.pluginId}:${item.id}`, label: item.sourceLabel },
          })
        }
      >
        <Play aria-hidden="true" fill="currentColor" />
      </TooltipButton>
    );
  } else if (item.previewUrl && preview) {
    const previewUrl = item.previewUrl;
    leading = (
      <TooltipButton
        label={`Preview ${item.title}`}
        className="btn btn-secondary plugin-row__play"
        onClick={() =>
          preview.start(
            normalizeQueueTrack({
              id: `plugin-preview:${item.pluginId}:${item.id}`,
              title: item.title,
              artist: item.artist,
              album: item.album ?? "",
              src: previewUrl,
              artwork: item.artworkUrl,
              durationMs: item.durationMs,
              isPreview: true,
              artistMbid: item.artistMbid,
              albumMbid: item.albumMbid,
              trackMbid: item.mbid,
            }),
            { type: "plugin", id: `${item.pluginId}:${item.id}`, label: item.sourceLabel },
          )
        }
      >
        <Play aria-hidden="true" fill="currentColor" />
      </TooltipButton>
    );
  }

  return (
    <li className="plugin-row">
      {leading}
      <div className="plugin-row__copy">
        <span className="plugin-item__title">{item.title}</span>
        <span className="plugin-item__detail">
          {[item.artist, item.album, item.sourceLabel].filter(Boolean).join(" · ")}
        </span>
      </div>
      <div className="plugin-row__tail">
        {!item.owned && addToLibrary ? (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              void addToLibrary({
                id: itemKey,
                ...searchTrackPayload(pluginSong(item)),
              })
            }
          >
            <Download aria-hidden="true" />
            Add to Library
          </button>
        ) : null}
      </div>
    </li>
  );
}

function artistSearchHref(item: Extract<PluginSearchResultItem, { type: "artist" }>) {
  if (item.mbid) return `/artist/${encodeURIComponent(item.mbid)}`;
  if (item.artistId) return `/library/artist/${encodeURIComponent(String(item.artistId))}`;
  return null;
}

function albumSearchHref(item: Extract<PluginSearchResultItem, { type: "album" }>) {
  const ref = item.releaseGroupMbid ?? (item.albumId ? String(item.albumId) : null);
  return ref ? `/album/${encodeURIComponent(ref)}` : null;
}

function PluginSearchRow({ item, itemKey }: { item: PluginSearchResultItem; itemKey: string }) {
  if (item.type === "track") return <PluginSearchTrackRow item={item} itemKey={itemKey} />;
  if (item.type === "page") {
    return (
      <li className="plugin-row">
        <SearchArt artworkUrl={item.artworkUrl} />
        <div className="plugin-row__copy">
          <RouteLink
            to={`/plugins/${encodeURIComponent(item.pluginId)}/${item.page}`}
            className="plugin-item__title-link"
          >
            {item.title}
          </RouteLink>
          <span className="plugin-item__detail">
            {[item.detail, item.sourceLabel].filter(Boolean).join(" · ")}
          </span>
        </div>
        <div className="plugin-row__tail">
          <ChevronRight aria-hidden="true" className="album-group__chevron" />
        </div>
      </li>
    );
  }
  if (item.type === "playlist") {
    const open = () =>
      openPluginPlaylistPreview({
        provider: item.provider,
        url: item.url,
        sourceLabel: item.sourceLabel,
        title: item.name,
      });
    return (
      <li className="plugin-row">
        <SearchArt artworkUrl={item.artworkUrl} fallback />
        <div className="plugin-row__copy">
          <button type="button" className="plugin-item__title-link" onClick={open}>
            {item.name}
          </button>
          <span className="plugin-item__detail">
            {[
              item.trackCount != null ? `${item.trackCount} tracks` : null,
              item.detail,
              item.sourceLabel,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
        <div className="plugin-row__tail">
          <button type="button" className="btn btn-secondary btn-sm" onClick={open}>
            Preview
          </button>
        </div>
      </li>
    );
  }
  const to = item.type === "artist" ? artistSearchHref(item) : albumSearchHref(item);
  const title = item.type === "artist" ? item.name : item.title;
  const detailParts =
    item.type === "artist"
      ? [item.detail || "Artist", item.sourceLabel]
      : [item.artist, item.year ? String(item.year) : null, item.detail, item.sourceLabel];
  return (
    <li className="plugin-row">
      <SearchArt artworkUrl={item.artworkUrl} />
      <div className="plugin-row__copy">
        {to ? (
          <RouteLink to={to} className="plugin-item__title-link">
            {title}
          </RouteLink>
        ) : (
          <span className="plugin-item__title">{title}</span>
        )}
        <span className="plugin-item__detail">{detailParts.filter(Boolean).join(" · ")}</span>
      </div>
      {to ? (
        <div className="plugin-row__tail">
          <ChevronRight aria-hidden="true" className="album-group__chevron" />
        </div>
      ) : null}
    </li>
  );
}

export default function PluginSearchResults({ results }: { results: PluginSearchResultItem[] }) {
  if (!results.length) return null;

  return (
    <section className="plugin-section plugin-contextual" aria-label="From plugins">
      <div className="plugin-section__header">
        <h2 className="plugin-section__title">From plugins</h2>
      </div>
      <ul className="plugin-list">
        {results.map((item) => {
          const itemKey = `${item.pluginId}:${item.type}:${item.id}`;
          return <PluginSearchRow key={itemKey} item={item} itemKey={itemKey} />;
        })}
      </ul>
    </section>
  );
}
