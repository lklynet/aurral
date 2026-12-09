import { useState } from "react";
import { Download, Plus } from "../../../components/icons";
import { groupMenuItems, LibraryItemMenu } from "../../../components/LibraryItemMenu";
import {
  TrackPlaylistPickerContent,
  type PlaylistSelection,
  type PlaylistTrackIdentity,
} from "../../../components/TrackPlaylistMenu";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import { DownloadingIcon } from "../../../components/DotLoader";
import { useQueueTrackActions } from "../../../hooks/useQueueTrackActions";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import type { ResolvedPopularTrack } from "../popularTracks.ts";
import type { useStaticPlaylists } from "../../../hooks/useStaticPlaylists";
import { DotLoader } from "../../../components/DotLoader";
import { ArtistTrackRow, formatTrackDuration } from "./ArtistTrackRow";

export const POPULAR_TRACK_LIMIT = 5;

type PopularTrackMenuProps = {
  mbid: string;
  artistName: string;
  playlists: ReturnType<typeof useStaticPlaylists>["staticPlaylists"];
  playlistsLoading: boolean;
  playlistSavingKey: string;
  libraryTrackSavingKeys: ReadonlySet<string> | undefined;
  playlistError: string;
  getDefaultPlaylistName?: (entry: ResolvedPopularTrack) => string;
  onLoadPlaylists: () => Promise<unknown>;
  onAddTrackToLibrary?: (entry: ResolvedPopularTrack, trackKey: string) => unknown;
  onAddTrackToPlaylist?: (entry: ResolvedPopularTrack, target: PlaylistSelection) => void;
  resolveMembershipTrack?: (entry: ResolvedPopularTrack) => PlaylistTrackIdentity;
  getQueueItems: ReturnType<typeof useQueueTrackActions>;
};

function buildPopularTrackMenuItems({
  entry,
  mbid,
  artistName,
  playlists,
  playlistsLoading,
  playlistSavingKey,
  libraryTrackSavingKeys,
  playlistError,
  getDefaultPlaylistName,
  onAddTrackToLibrary,
  onAddTrackToPlaylist,
  resolveMembershipTrack,
  getQueueItems,
  downloading,
}: PopularTrackMenuProps & { entry: ResolvedPopularTrack; downloading: boolean }) {
  const { id: trackId, track, owned, queueTrack } = entry;
  const membershipTrack = resolveMembershipTrack ? resolveMembershipTrack(entry) : track;
  const librarySaving = Boolean(libraryTrackSavingKeys?.has(trackId));
  const queueItems = queueTrack
    ? getQueueItems(queueTrack, { source: { type: "artist-all", id: mbid, label: artistName } })
    : [];
  const addPlaylistItem = onAddTrackToPlaylist
    ? {
        id: "add-to-playlist",
        label: "Add to playlist",
        icon: Plus,
        submenuContent: ({ closeMenu }: { closeMenu: () => void }) => (
          <TrackPlaylistPickerContent
            track={membershipTrack}
            playlists={playlists}
            loading={playlistsLoading}
            saving={playlistSavingKey === trackId}
            error={playlistError}
            defaultNewPlaylistName={getDefaultPlaylistName?.(entry)}
            onSelect={async (target: PlaylistSelection) => {
              await onAddTrackToPlaylist(entry, target);
              closeMenu();
            }}
          />
        ),
      }
    : null;
  const addLibraryItem =
    !owned && onAddTrackToLibrary
      ? {
          id: "add-library",
          label: downloading ? "Downloading…" : "Add to library",
          icon: downloading ? DownloadingIcon : Download,
          disabled: downloading || librarySaving,
          onSelect: () => onAddTrackToLibrary(entry, trackId),
        }
      : null;
  return groupMenuItems(queueItems, [addPlaylistItem, addLibraryItem]);
}

function PopularTrackMenu(props: PopularTrackMenuProps & { entry: ResolvedPopularTrack }) {
  const { entry, onAddTrackToPlaylist, onLoadPlaylists, resolveMembershipTrack } = props;
  const { track, owned, queueTrack } = entry;
  const { isTrackDownloading } = useActiveDownloads();
  if (!onAddTrackToPlaylist && !queueTrack) return null;
  const membershipTrack = resolveMembershipTrack ? resolveMembershipTrack(entry) : track;
  const downloading = !owned && isTrackDownloading(membershipTrack);
  const items = buildPopularTrackMenuItems({ ...props, downloading });
  return (
    <LibraryItemMenu label={track.title || "Track"} items={items} onMenuOpen={onLoadPlaylists} />
  );
}

function PopularTrackItem({
  entry,
  index,
  playingPreviewId,
  isArtistPlaybackActive,
  handlePreviewPlay,
  menuProps,
}: {
  entry: ResolvedPopularTrack;
  index: number;
  playingPreviewId: string | number | null;
  isArtistPlaybackActive: boolean;
  handlePreviewPlay: (entry: ResolvedPopularTrack) => void;
  menuProps: PopularTrackMenuProps;
}) {
  const { track, owned, queueTrack, previewOnly } = entry;
  const active = Boolean(queueTrack && String(playingPreviewId) === String(queueTrack.id));
  return (
    <ArtistTrackRow
      number={index + 1}
      title={track.title}
      subtitle={track.album || owned?.album || null}
      artwork={resolveAuthenticatedApiAssetUrl(owned?.artworkUrl || track.artworkUrl) || null}
      duration={formatTrackDuration(owned?.durationMs ?? track.duration_ms)}
      active={active}
      playing={active && isArtistPlaybackActive}
      previewOnly={previewOnly}
      onPlay={queueTrack ? () => handlePreviewPlay(entry) : null}
      menu={<PopularTrackMenu entry={entry} {...menuProps} />}
    />
  );
}

export function ArtistDetailsPreviewTracks({
  mbid,
  artistName,
  loadingPreview,
  resolvedTracks,
  playingPreviewId,
  isArtistPlaybackActive,
  handlePreviewPlay,
  onAddTrackToPlaylist,
  onAddTrackToLibrary,
  libraryTrackSavingKeys,
  resolveMembershipTrack,
  playlists,
  playlistsLoading,
  playlistSavingKey,
  playlistError,
  getDefaultPlaylistName,
  onLoadPlaylists,
}: {
  mbid: string;
  artistName: string;
  loadingPreview: boolean;
  resolvedTracks: ResolvedPopularTrack[];
  playingPreviewId: string | number | null;
  isArtistPlaybackActive: boolean;
  handlePreviewPlay: (entry: ResolvedPopularTrack) => void;
  onAddTrackToPlaylist?: (entry: ResolvedPopularTrack, target: PlaylistSelection) => void;
  onAddTrackToLibrary?: (entry: ResolvedPopularTrack, trackKey: string) => unknown;
  libraryTrackSavingKeys: ReadonlySet<string> | undefined;
  resolveMembershipTrack?: (entry: ResolvedPopularTrack) => PlaylistTrackIdentity;
  playlists: ReturnType<typeof useStaticPlaylists>["staticPlaylists"];
  playlistsLoading: boolean;
  playlistSavingKey: string;
  playlistError: string;
  getDefaultPlaylistName?: (entry: ResolvedPopularTrack) => string;
  onLoadPlaylists: () => Promise<unknown>;
}) {
  const [expandedMbid, setExpandedMbid] = useState<string | null>(null);
  const expanded = expandedMbid === mbid;
  const canExpand = resolvedTracks.length > POPULAR_TRACK_LIMIT;
  const popularTracks = expanded ? resolvedTracks : resolvedTracks.slice(0, POPULAR_TRACK_LIMIT);
  const getQueueItems = useQueueTrackActions();

  if (!loadingPreview && resolvedTracks.length === 0) {
    return null;
  }

  const menuProps: PopularTrackMenuProps = {
    mbid,
    artistName,
    playlists,
    playlistsLoading,
    playlistSavingKey,
    libraryTrackSavingKeys,
    playlistError,
    getDefaultPlaylistName,
    onLoadPlaylists,
    onAddTrackToLibrary,
    onAddTrackToPlaylist,
    resolveMembershipTrack,
    getQueueItems,
  };

  return (
    <section className="artist-section artist-popular">
      <div className="artist-section-head">
        <h2 className="artist-section-title">Popular</h2>
        {!loadingPreview && canExpand ? (
          <button
            type="button"
            className="section-show-all"
            aria-expanded={expanded}
            onClick={() => setExpandedMbid(expanded ? null : mbid)}
          >
            {expanded ? "Show less" : "Show all"}
          </button>
        ) : null}
      </div>
      {loadingPreview ? (
        <div className="artist-loading">
          <DotLoader size="xl" label={null} />
        </div>
      ) : (
        <div className="artist-tracks" role="list" aria-label="Popular tracks">
          {popularTracks.map((entry, index) => (
            <PopularTrackItem
              key={entry.id}
              entry={entry}
              index={index}
              playingPreviewId={playingPreviewId}
              isArtistPlaybackActive={isArtistPlaybackActive}
              handlePreviewPlay={handlePreviewPlay}
              menuProps={menuProps}
            />
          ))}
        </div>
      )}
    </section>
  );
}
