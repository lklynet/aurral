import { useState } from "react";
import { TrackPlaylistMenu } from "../../../components/TrackPlaylistMenu";
import type {
  PlaylistSelection,
  PlaylistTrackIdentity,
} from "../../../components/TrackPlaylistMenu";
import { useQueueTrackActions } from "../../../hooks/useQueueTrackActions";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import type { ResolvedPopularTrack } from "../popularTracks.ts";
import type { useStaticPlaylists } from "../../../hooks/useStaticPlaylists";
import { DotLoader } from "../../../components/DotLoader";
import { ArtistTrackRow, formatTrackDuration } from "./ArtistTrackRow";

export const POPULAR_TRACK_LIMIT = 5;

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
          {popularTracks.map((entry, index) => {
            const { id: trackId, track, owned, queueTrack, previewOnly } = entry;
            const active = Boolean(
              queueTrack && String(playingPreviewId) === String(queueTrack.id),
            );
            return (
              <ArtistTrackRow
                key={trackId}
                number={index + 1}
                title={track.title}
                subtitle={track.album || owned?.album || null}
                artwork={
                  resolveAuthenticatedApiAssetUrl(owned?.artworkUrl || track.artworkUrl) || null
                }
                duration={formatTrackDuration(owned?.durationMs ?? track.duration_ms)}
                active={active}
                playing={active && isArtistPlaybackActive}
                previewOnly={previewOnly}
                onPlay={queueTrack ? () => handlePreviewPlay(entry) : null}
                menu={
                  onAddTrackToPlaylist || queueTrack ? (
                    <TrackPlaylistMenu
                      queueItems={
                        queueTrack
                          ? getQueueItems(queueTrack, {
                              source: { type: "artist-all", id: mbid, label: artistName },
                            })
                          : []
                      }
                      track={resolveMembershipTrack ? resolveMembershipTrack(entry) : track}
                      menuVariant="preview-tracks"
                      triggerVariant="kebab"
                      playlists={playlists}
                      loading={playlistsLoading}
                      saving={playlistSavingKey === trackId}
                      librarySaving={libraryTrackSavingKeys?.has(trackId)}
                      error={playlistError}
                      defaultNewPlaylistName={getDefaultPlaylistName?.(entry)}
                      onLoadPlaylists={onLoadPlaylists}
                      onAddToLibrary={
                        !owned && onAddTrackToLibrary
                          ? () => onAddTrackToLibrary(entry, trackId)
                          : null
                      }
                      onSelect={
                        onAddTrackToPlaylist
                          ? (target: PlaylistSelection) => onAddTrackToPlaylist(entry, target)
                          : undefined
                      }
                    />
                  ) : null
                }
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
