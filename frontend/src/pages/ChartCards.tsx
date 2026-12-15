import type { ReactNode } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { ArtistCard } from "../components/ArtistCard";
import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import type { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { albumPath } from "../../../lib/albumPath.ts";
import { DiscoverRail } from "../components/DiscoverRail";
import { buildAuthenticatedApiUrl } from "../utils/api/core";
import { AlbumCard } from "../components/AlbumCard";
import { useToast } from "../contexts/ToastContext";
import { useActiveDownloads } from "../hooks/useActiveDownloads";
import {
  useCatalogFavoriteChange,
  useCatalogFavorites,
  type CatalogFavorite,
} from "../hooks/useCatalogFavorites";
import { useCatalogPlayback, type CatalogPlayback } from "../hooks/useCatalogPlayback";
import {
  resolveArtistPath,
  resolveLibraryArtistPath,
  resolveAlbumPath,
  resolveCatalogIds,
} from "../navigation/resolveLinks";
import { queryClient } from "../queryClient";
import { libraryAlbumLookupQuery } from "../utils/api/endpoints/library";
import { useReleaseAlbumAction } from "./useReleaseAlbumAction";

type ChartItem = { key: string; name: string; artistName?: string };

function useChartMatch(entry: ChartItem, playbackFor: CatalogPlayback) {
  const { key, name, artistName } = entry;
  const { showError } = useToast();
  const change = useCatalogFavoriteChange();
  const options = queryOptions({
    queryKey: ["chart-match", artistName, name],
    queryFn: async ({ signal }) => {
      const { artistMbid, albumMbid } = await resolveCatalogIds(
        {
          artist: artistName || name,
          album: artistName ? name : undefined,
          albumId: undefined,
          track: undefined,
        },
        signal,
      );
      if (!artistMbid) return null;
      if (!artistName) return { kind: "artist" as const, id: artistMbid, name };
      if (!albumMbid) return null;
      return { kind: "album" as const, id: albumMbid, artistId: artistMbid, name, artistName };
    },
    staleTime: 5 * 60 * 1000,
  });
  const { data, isFetching } = useQuery({ ...options, enabled: false });
  async function resolve() {
    try {
      const item = await queryClient.fetchQuery(options);
      if (!item) showError(`Couldn’t find a match for ${name}.`);
      return item;
    } catch {
      showError(`Couldn’t look up ${name}. Try again.`);
      return null;
    }
  }
  const unresolved = data
    ? undefined
    : {
        resolve,
        playback: playbackFor({ kind: "chart", id: key, name, resolve }),
        favorite: {
          active: false,
          pending: isFetching || change.isPending,
          onToggle: async () => {
            const item = await resolve();
            if (item) change.mutate({ item, starred: true }, "menu");
          },
        },
      };
  return { item: data, unresolved };
}

export function ChartArtistCard({
  artist,
  subtitle,
  playbackFor,
  isInLibrary,
  feedback,
}: {
  artist: ChartItem & { mbid?: string | null; imageUrl?: string | null };
  subtitle: string;
  playbackFor: CatalogPlayback;
  isInLibrary: boolean | undefined;
  feedback: ReturnType<typeof useArtistTasteFeedback>;
}) {
  const { item, unresolved } = useChartMatch(artist, playbackFor);
  const mbid = artist.mbid || item?.id;
  const matched = useArtistLibraryLookup(!artist.mbid && item ? [item] : []);
  const owned = !artist.mbid && item ? matched(item) : isInLibrary;
  const path = mbid ? null : resolveArtistPath({ name: artist.name });
  return (
    <ArtistCard
      artist={{ ...artist, mbid }}
      to={owned ? resolveLibraryArtistPath({ mbid, name: artist.name }) : path}
      subtitle={subtitle}
      playbackFor={playbackFor}
      unresolved={artist.mbid ? undefined : unresolved}
      isInLibrary={owned}
      artistFeedbackLookup={feedback.lookup}
      onFeedback={(entry, action, options) => feedback.submitFeedback(entry, action, options)}
    />
  );
}

type ChartAlbum = ChartItem & {
  artistName: string;
  mbid?: string | null;
  artistMbid?: string | null;
  releaseDate?: string | null;
  artworkUrl?: string | null;
  position?: number;
  detail?: ReactNode;
  libraryKey?: string;
};

function useChartAlbums(ids: string[]) {
  return useQuery({ ...libraryAlbumLookupQuery(ids), enabled: ids.length > 0 });
}

type ChartAlbumProps = {
  album: ChartAlbum;
  playbackFor: CatalogPlayback;
  action: ReturnType<typeof useReleaseAlbumAction>;
};

function albumArt(album: ChartAlbum, libraryId?: string) {
  if (libraryId)
    return {
      coverUrl: buildAuthenticatedApiUrl(`/library/albums/${libraryId}/cover`),
      fallback: album.artworkUrl,
    };
  const coverUrl =
    album.artworkUrl ||
    (album.mbid && buildAuthenticatedApiUrl(`/artists/release-group/${album.mbid}/cover/image`));
  return { coverUrl };
}

function chartAlbumLink({ mbid, artistName, name }: ChartAlbum, libraryId?: string) {
  if (!mbid && libraryId) return { to: albumPath(libraryId) };
  const to = mbid ? albumPath(mbid) : resolveAlbumPath({ artistName, albumName: name });
  return to ? { to } : null;
}

function useChartAlbumAction(
  album: ChartAlbum,
  action: ChartAlbumProps["action"],
  loaded: boolean,
) {
  const { isAlbumDownloading } = useActiveDownloads();
  const { mbid, artistMbid, artistName, name } = album;
  if (!mbid) return {};
  const request = {
    releaseGroupMbid: mbid,
    artistMbid: artistMbid ?? null,
    title: name,
    artistName,
  };
  const canAdd = loaded && action.canAddAlbum && artistMbid;
  return {
    busy: action.isPending(request) || isAlbumDownloading(mbid),
    onAdd: canAdd ? () => action.onAlbumAction(request) : null,
  };
}

function lookupAlbum(album: ChartAlbum, lookup: ReturnType<typeof useChartAlbums>) {
  const id = album.libraryKey || album.mbid;
  const found = id && lookup.data?.[id];
  return found && found.trackFileCount > 0 ? found : null;
}

function ChartAlbumCard({
  album,
  playbackFor,
  action,
  lookup,
  unresolved,
}: ChartAlbumProps & {
  lookup: ReturnType<typeof useChartAlbums>;
  unresolved?: ReturnType<typeof useChartMatch>["unresolved"];
}) {
  const { mbid, artistMbid, artistName, name } = album;
  const entry = lookupAlbum(album, lookup);
  const download = useChartAlbumAction(album, action, lookup.isSuccess);
  const libraryId = entry?.libraryAlbumId;
  return (
    <AlbumCard
      name={name}
      artistName={artistName}
      artistId={artistMbid}
      mbid={mbid}
      libraryId={libraryId}
      partial={entry?.status === "partial"}
      link={chartAlbumLink(album, libraryId)}
      {...albumArt(album, libraryId)}
      releaseDate={album.releaseDate}
      detail={album.detail}
      badge={
        album.position && (
          <span className="trending-album__rank" aria-label={`No. ${album.position}`}>
            {album.position}
          </span>
        )
      }
      playbackFor={playbackFor}
      playback={lookup.isLoading ? null : unresolved?.playback}
      favorite={unresolved?.favorite}
      onMenuOpen={unresolved?.resolve}
      {...download}
    />
  );
}

function UnmatchedChartAlbum(props: ChartAlbumProps) {
  const { item, unresolved } = useChartMatch(props.album, props.playbackFor);
  const match = item?.kind === "album" ? item : null;
  const lookup = useChartAlbums(match ? [match.id] : []);
  const album = match
    ? { ...props.album, mbid: match.id, artistMbid: match.artistId }
    : props.album;
  return <ChartAlbumCard {...props} album={album} lookup={lookup} unresolved={unresolved} />;
}

function savedChartAlbums(albums: ChartAlbum[], favorites: CatalogFavorite[]) {
  const key = (artist: string, title: string) => JSON.stringify([artist, title]).toLowerCase();
  const saved = new Map<string, Extract<CatalogFavorite, { kind: "album" }> | null>();
  for (const item of favorites) {
    if (item.kind !== "album") continue;
    const identity = key(item.artistName, item.name);
    saved.set(identity, saved.has(identity) ? null : item);
  }
  return albums.map((album) => {
    if (album.mbid || album.libraryKey) return album;
    const match = saved.get(key(album.artistName, album.name));
    return match ? { ...album, mbid: match.id, artistMbid: match.artistId } : album;
  });
}

export function ChartAlbumsRail({
  title = "Top albums",
  albums,
  headerActions,
  className,
}: {
  title?: string;
  albums: ChartAlbum[];
  headerActions?: ReactNode;
  className?: string;
}) {
  const playbackFor = useCatalogPlayback();
  const action = useReleaseAlbumAction();
  const { data } = useCatalogFavorites();
  const ranked = savedChartAlbums(albums, data?.favorites ?? []);
  const lookup = useChartAlbums(ranked.flatMap(({ libraryKey, mbid }) => libraryKey || mbid || []));
  if (!ranked.length) return null;
  return (
    <DiscoverRail title={title} className={className} headerActions={headerActions}>
      {ranked.map((album) =>
        album.libraryKey || album.mbid ? (
          <ChartAlbumCard
            key={album.key}
            album={album}
            action={action}
            playbackFor={playbackFor}
            lookup={lookup}
          />
        ) : (
          <UnmatchedChartAlbum
            key={album.key}
            album={album}
            action={action}
            playbackFor={playbackFor}
          />
        ),
      )}
    </DiscoverRail>
  );
}
