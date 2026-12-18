import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { albumPath } from "../../../lib/albumPath.ts";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import { useCatalogFavorite } from "../hooks/useCatalogFavorites";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { usePlayerFavorite } from "../hooks/useTrackFavorites";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks";
import type { QueueEntry } from "../utils/audioQueue";
import { albumPlayback, useAlbumMenu } from "./AlbumCard";
import { useArtistMenu } from "./ArtistContextMenu";
import { catalogAlbum } from "./CatalogFavoriteButton";
import type { LibraryItemMenuHandle } from "./LibraryItemMenu";
import { MusicItemMenu } from "./MusicItemMenu";
import { queueEntryToSong, useSongMenu } from "./TrackActions";

export type PlayerContextKind = "track" | "album" | "artist";

type ContextTarget = {
  kind: PlayerContextKind;
  x: number;
  y: number;
  trigger: HTMLElement;
  track: QueueEntry;
};

function trackArtistLink(track: QueueEntry) {
  const libraryArtistId = String(track.libraryArtistId ?? "").trim();
  const artistMbid = String(track.artistMbid ?? "").trim();
  let to = resolveArtistPath({ name: track.artist });
  if (libraryArtistId) to = `/library/artist/${encodeURIComponent(libraryArtistId)}`;
  else if (artistMbid) to = `/artist/${encodeURIComponent(artistMbid)}`;
  return to ? { to, state: track.artist ? { artistName: track.artist } : undefined } : null;
}

function trackAlbumLink(track: QueueEntry) {
  const ref = String(track.albumMbid ?? "").trim() || String(track.libraryAlbumId ?? "").trim();
  const to = ref
    ? albumPath(ref)
    : resolveAlbumPath({
        artistName: track.artist,
        albumName: track.album,
        trackName: track.title,
      });
  return to ? { to } : null;
}

export function resolvePlayerContextKind(
  requested: PlayerContextKind,
  track: QueueEntry | null,
  fallbackToTrack = false,
): PlayerContextKind | null {
  if (!track) return null;
  if (requested === "track") return "track";
  if (requested === "artist") return trackArtistLink(track) ? "artist" : null;
  if (trackAlbumLink(track)) return "album";
  return fallbackToTrack ? "track" : null;
}

function TrackContextMenu({ target }: { target: ContextTarget }) {
  const ref = useRef<LibraryItemMenuHandle>(null);
  const { track } = target;
  const songMenu = useSongMenu();
  const favorite = usePlayerFavorite(track);
  const { menu } = songMenu(queueEntryToSong(track), track);

  useLayoutEffect(() => ref.current?.openAt(target.x, target.y), [target]);

  return (
    <MusicItemMenu
      ref={ref}
      label={track.title || "Track"}
      {...menu}
      favorite={favorite}
      contextMenu={false}
      externalTrigger={target.trigger}
    />
  );
}

function AlbumContextMenu({ target }: { target: ContextTarget }) {
  const ref = useRef<LibraryItemMenuHandle>(null);
  const { track } = target;
  const playbackFor = useCatalogPlayback();
  const name = track.album || "Album";
  const mbid = String(track.albumMbid ?? "").trim() || null;
  const artistId = String(track.artistMbid ?? "").trim() || null;
  const item = catalogAlbum({ id: mbid, name: track.album, artistName: track.artist, artistId });
  const favorite = useCatalogFavorite(item);
  const playback = albumPlayback(
    { playbackFor, libraryId: track.libraryAlbumId, name, mbid },
    item,
  );
  const menu = useAlbumMenu(
    {
      name,
      artistId,
      artistName: track.artist,
      libraryId: track.libraryAlbumId,
      mbid,
      openLink: trackAlbumLink(track),
    },
    playback,
  );

  useLayoutEffect(() => ref.current?.openAt(target.x, target.y), [target]);

  return (
    <MusicItemMenu
      ref={ref}
      label={name}
      {...menu}
      playback={playback}
      favorite={item && favorite}
      contextMenu={false}
      externalTrigger={target.trigger}
    />
  );
}

function ArtistContextMenu({ target }: { target: ContextTarget }) {
  const ref = useRef<LibraryItemMenuHandle>(null);
  const { track } = target;
  const playbackFor = useCatalogPlayback();
  const name = track.artist || "Artist";
  const rawMbid = String(track.artistMbid ?? "").trim();
  const mbid = UUID_REGEX.test(rawMbid) ? rawMbid : undefined;
  const item =
    mbid && track.artist ? { kind: "artist" as const, id: mbid, name: track.artist } : null;
  const favorite = useCatalogFavorite(item);
  const playback =
    item &&
    playbackFor({
      kind: !track.isPreview ? "library-artist" : "artist",
      id: item.id,
      name: item.name,
    });
  const { menu, dialog } = useArtistMenu({
    name,
    link: trackArtistLink(track),
    mbid,
    items: playback?.items,
    plugins: playback?.pluginItems,
  });

  useLayoutEffect(() => ref.current?.openAt(target.x, target.y), [target]);

  return (
    <>
      <MusicItemMenu
        ref={ref}
        label={name}
        {...menu}
        playback={playback}
        favorite={item && favorite}
        contextMenu={false}
        externalTrigger={target.trigger}
      />
      {dialog}
    </>
  );
}

function ContextMenuPortal({ target }: { target: ContextTarget }) {
  if (target.kind === "album") return <AlbumContextMenu target={target} />;
  if (target.kind === "artist") return <ArtistContextMenu target={target} />;
  return <TrackContextMenu target={target} />;
}

export function usePlayerContextMenu(track: QueueEntry | null) {
  const [target, setTarget] = useState<ContextTarget | null>(null);

  const open = useCallback(
    (
      requested: PlayerContextKind,
      event: ReactMouseEvent<HTMLElement>,
      fallbackToTrack = false,
    ) => {
      const kind = resolvePlayerContextKind(requested, track, fallbackToTrack);
      if (!kind || !track) return;
      event.preventDefault();
      event.stopPropagation();
      setTarget({ kind, x: event.clientX, y: event.clientY, trigger: event.currentTarget, track });
    },
    [track],
  );

  return {
    onTrackContextMenu: (event: ReactMouseEvent<HTMLElement>) => open("track", event),
    onAlbumContextMenu: (event: ReactMouseEvent<HTMLElement>) => open("album", event),
    onCoverContextMenu: (event: ReactMouseEvent<HTMLElement>) => open("album", event, true),
    onArtistContextMenu: (event: ReactMouseEvent<HTMLElement>) => open("artist", event),
    menu: target ? <ContextMenuPortal target={target} /> : null,
  };
}
