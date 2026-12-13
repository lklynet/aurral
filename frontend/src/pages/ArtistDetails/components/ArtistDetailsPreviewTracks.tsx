import { useState } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { TrackList } from "../../../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../../../components/TrackActions";
import { formatDuration } from "../../library/libraryShared";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import type { ResolvedPopularTrack } from "../popularTracks.ts";

export const POPULAR_TRACK_LIMIT = 5;

function popularSong({ track, owned, id }: ResolvedPopularTrack, artistName: string, mbid: string) {
  const albumName = track.album || owned?.album;
  const durationMs = owned?.durationMs ?? track.duration_ms;
  return {
    id,
    artistName,
    trackName: track.title,
    albumName,
    artistMbid: mbid,
    albumMbid: track.albumMbid || owned?.albumMbid,
    trackMbid: track.trackMbid || owned?.trackMbid,
    durationMs,
    libraryTrackId: owned?.libraryTrackId,
    libraryAlbumId: owned?.libraryAlbumId,
    reason: owned ? null : "Artist preview",
  };
}

export function ArtistDetailsPreviewTracks({
  mbid,
  artistName,
  loadingPreview,
  resolvedTracks,
  playingPreviewId,
  isArtistPlaybackActive,
  handlePreviewPlay,
}: {
  mbid: string;
  artistName: string;
  loadingPreview: boolean;
  resolvedTracks: ResolvedPopularTrack[];
  playingPreviewId: string | number | null;
  isArtistPlaybackActive: boolean;
  handlePreviewPlay: (entry: ResolvedPopularTrack) => void;
}) {
  const [expandedMbid, setExpandedMbid] = useState<string | null>(null);
  const expanded = expandedMbid === mbid;
  const canExpand = resolvedTracks.length > POPULAR_TRACK_LIMIT;
  const popularTracks = expanded ? resolvedTracks : resolvedTracks.slice(0, POPULAR_TRACK_LIMIT);
  const songMenu = useSongMenu();
  const selectSongs = useSongSelectionMenu();

  if (!loadingPreview && resolvedTracks.length === 0) {
    return null;
  }

  const source = { type: "artist-all", id: mbid, label: artistName };
  const picks = popularTracks.map((entry) => ({
    key: entry.id,
    entry,
    song: popularSong(entry, artistName, mbid),
    queueTrack: entry.queueTrack,
  }));
  const rows = picks.map(({ entry, song }, index) => {
    const { track, id, owned, queueTrack, previewOnly } = entry;
    const active = !!queueTrack && String(playingPreviewId) === String(queueTrack.id);
    return {
      key: id,
      number: index + 1,
      title: track.title,
      subtitle: song.albumName,
      cover: {
        src: resolveAuthenticatedApiAssetUrl(owned?.artworkUrl || track.artworkUrl),
        label: song.albumName,
      },
      time: formatDuration(song.durationMs),
      active,
      playing: active && isArtistPlaybackActive,
      previewOnly,
      onPlay: queueTrack ? () => handlePreviewPlay(entry) : null,
      libraryTrackId: song.libraryTrackId,
      menu: songMenu(song, queueTrack, source),
    };
  });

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
        <TrackList
          rows={rows}
          variant="compact"
          label="Popular tracks"
          selectionMenu={selectSongs(picks, source)}
        />
      )}
    </section>
  );
}
