import type { ReactNode } from "react";
import { isUnreleased } from "../../../lib/releaseDate.ts";
import { useCatalogAlbumPlaylistItem } from "../hooks/useCatalogCollection";
import type { CatalogPlayback } from "../hooks/useCatalogPlayback";
import { useShareMenuItem } from "../hooks/useShareAction";
import { resolveArtistPath } from "../navigation/resolveLinks";
import { getAlbumAddAction } from "../utils/albumAddAction";
import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import type { FavoriteControl } from "./FavoriteButton";
import { catalogAlbum } from "./CatalogFavoriteButton";
import { DotLoader } from "./DotLoader";
import { Music, User } from "./icons";
import { groupMenuItems } from "./LibraryItemMenu";
import { MusicCard, type MusicLink } from "./MusicCard";
import { ReleaseCoverImage } from "./ReleaseCoverImage";
import ReleaseWaitBadge from "./ReleaseWaitBadge";
import SearchLibraryCheck from "./SearchLibraryCheck";

type AlbumCardProps = {
  name: string;
  artistName?: string | null;
  artistId?: string | null;
  mbid?: string | null;
  libraryId?: number | string | null;
  link: MusicLink;
  coverUrl?: string | null;
  fallback?: string | null;
  releaseDate?: string | null;
  detail?: ReactNode;
  row?: boolean;
  featured?: boolean;
  busy?: boolean;
  waiting?: boolean;
  partial?: boolean;
  onAdd?: (() => unknown) | null;
  playbackFor: CatalogPlayback;
  badge?: ReactNode;
  favorite?: FavoriteControl;
  playback?: ReturnType<CatalogPlayback>;
  onMenuOpen?: () => void;
};

function openArtistItem(artistId?: string | null, artistName?: string | null) {
  const to = artistId ? "/artist/" + artistId : resolveArtistPath({ name: artistName });
  return to ? { id: "artist", label: "Open artist", icon: User, to, state: { artistName } } : null;
}

type AlbumMenuProps = Pick<
  AlbumCardProps,
  | "name"
  | "artistId"
  | "artistName"
  | "libraryId"
  | "mbid"
  | "onAdd"
  | "waiting"
  | "partial"
  | "releaseDate"
  | "busy"
  | "onMenuOpen"
> & { openLink?: MusicLink };

type AlbumPlaybackProps = Pick<
  AlbumCardProps,
  "playbackFor" | "playback" | "libraryId" | "name" | "mbid" | "waiting" | "releaseDate"
>;

export function albumPlayback(props: AlbumPlaybackProps, item: ReturnType<typeof catalogAlbum>) {
  const { playbackFor, playback, libraryId, name, mbid, waiting, releaseDate } = props;
  if (playback !== undefined) return playback;
  if (Number(libraryId) > 0)
    return playbackFor({ kind: "library-album", id: Number(libraryId), name, mbid });
  if (!item || waiting || isUnreleased(releaseDate)) return null;
  return playbackFor(item);
}

function albumStatus({ busy, waiting, releaseDate, partial, libraryId }: AlbumCardProps) {
  if (busy) return <DotLoader size="xs" label="Downloading" />;
  if (waiting) return <ReleaseWaitBadge releaseDate={releaseDate} />;
  if (!Number(libraryId)) return null;
  return (
    <SearchLibraryCheck
      size="sm"
      className={partial ? "library-check--partial" : ""}
      aria-label={partial ? "Partially available" : "In Library"}
    />
  );
}

function albumAddItem({ onAdd, libraryId, partial, waiting, releaseDate, busy }: AlbumMenuProps) {
  if (!onAdd || waiting || (Number(libraryId) > 0 && !partial)) return null;
  return {
    id: "add",
    ...getAlbumAddAction({ releaseDate }),
    ...(partial && { label: "Download missing tracks" }),
    disabled: busy,
    onSelect: onAdd,
  };
}

export function useAlbumMenu(props: AlbumMenuProps, action: ReturnType<CatalogPlayback>) {
  const share = useShareMenuItem();
  const playlistItem = useCatalogAlbumPlaylistItem();
  const { name, artistId, artistName, libraryId, mbid, releaseDate, onMenuOpen, openLink } = props;
  const catalogItem =
    Number(libraryId) > 0 ? null : catalogAlbum({ id: mbid, name, artistId, artistName });
  const items = groupMenuItems(
    action?.items ?? [],
    [
      albumAddItem(props),
      playlistItem(catalogItem, releaseDate),
      openLink && { id: "album", label: "Open album", icon: Music, ...openLink },
      openArtistItem(artistId, artistName),
      (Number(libraryId) > 0 || Boolean(mbid && artistName)) &&
        share(
          {
            kind: "album",
            libraryAlbumId: libraryId,
            albumMbid: mbid,
            artistMbid: artistId,
            title: name,
            artistName,
          },
          name,
        ),
    ],
    action?.pluginItems ?? [],
  );
  return { items, onMenuOpen };
}

export function AlbumCard(props: AlbumCardProps) {
  const {
    name,
    artistName,
    artistId,
    mbid,
    link,
    row,
    coverUrl,
    fallback,
    detail,
    badge,
    favorite,
  } = props;
  const item = catalogAlbum({ id: mbid, name, artistId, artistName });
  const saved = useCatalogFavorite(item, coverUrl);
  const action = albumPlayback(props, item);
  const menu = useAlbumMenu(props, action);
  return (
    <MusicCard
      kind="album"
      row={row}
      featured={props.featured}
      name={name}
      link={link}
      artwork={
        <ReleaseCoverImage
          src={coverUrl}
          fallback={fallback}
          alt=""
          loading="lazy"
          decoding="async"
        />
      }
      detail={detail ?? artistName}
      status={albumStatus(props)}
      badge={badge}
      playback={action}
      favorite={favorite ?? (item && saved)}
      menu={menu}
    />
  );
}
