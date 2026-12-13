import { type ReactNode, useMemo, useState } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { TrackList } from "../../../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../../../components/TrackActions";
import { formatDuration } from "../../library/libraryShared";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import { ownedSong, type ResolvedPopularTrack } from "../popularTracks.ts";
import { ARTIST_TRACK_LIMIT } from "../../../utils/libraryViewQuery.ts";
import RouteLink from "../../../components/RouteLink";
import {
  CollectionSectionHeading,
  collectionSectionView,
} from "../../../components/CollectionSectionHeading";
import type { LocalArtist } from "../../library/useLibraryArtist";
import type { OwnedTrack } from "../hooks/useArtistDetails";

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

type SongProps = {
  mbid?: string;
  local?: LocalArtist;
  libraryId?: string | null;
  files: OwnedTrack[];
  owned: boolean;
  onChange: (owned: boolean) => void;
  artistName: string;
  loadingPreview: boolean;
  resolvedTracks: ResolvedPopularTrack[];
  playingPreviewId: string | number | null;
  isArtistPlaybackActive: boolean;
  handlePreviewPlay: (entry: ResolvedPopularTrack) => void;
};

function SongList({
  props,
  tracks,
  label,
}: {
  props: SongProps;
  tracks: ResolvedPopularTrack[];
  label: string;
}) {
  const { mbid, artistName, playingPreviewId, isArtistPlaybackActive, handlePreviewPlay } = props;
  const songMenu = useSongMenu();
  const selectSongs = useSongSelectionMenu();
  if (!mbid) return null;
  const source = { type: "artist-all", id: mbid, label: artistName };
  const picks = tracks.map((entry) => ({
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
      ...(owned && props.local?.playback?.track(owned.libraryTrackId)),
      libraryTrackId: song.libraryTrackId,
      menu: songMenu(song, queueTrack, source),
    };
  });

  return (
    <TrackList
      rows={rows}
      variant="compact"
      label={label}
      selectionMenu={selectSongs(picks, source)}
    />
  );
}

function libraryLink(id: string | null | undefined, count: number, visible: number) {
  if (!id || count <= visible) return null;
  return (
    <RouteLink to={`/library/tracks?artist=${encodeURIComponent(id)}`} className="section-show-all">
      All tracks
    </RouteLink>
  );
}

function useSongView(props: SongProps) {
  const { local, files, owned, mbid, loadingPreview, resolvedTracks } = props;
  const count = local?.trackCount ?? files.length;
  const hasPopular = Boolean(mbid && (loadingPreview || resolvedTracks.length || owned));
  const label = local?.trackLabel ?? "Tracks";
  const view = collectionSectionView(
    owned,
    hasPopular ? "Popular" : undefined,
    count ? label : undefined,
  );
  const libraryTracks = useMemo(
    () => (view.owned && !local ? files.slice(0, ARTIST_TRACK_LIMIT).map(ownedSong) : []),
    [files, local, view.owned],
  );
  return { label, count, view, libraryTracks, loading: !view.owned && loadingPreview };
}

export function ArtistDetailsPreviewTracks(props: SongProps) {
  const { local, libraryId, resolvedTracks, onChange } = props;
  const [expanded, setExpanded] = useState(false);
  const { view, label, count, libraryTracks, loading } = useSongView(props);
  if (view.empty) return null;
  const popular = expanded ? resolvedTracks : resolvedTracks.slice(0, ARTIST_TRACK_LIMIT);
  let content = <SongList props={props} tracks={popular} label="Popular tracks" />;
  let action: ReactNode = resolvedTracks.length > ARTIST_TRACK_LIMIT && (
    <button
      type="button"
      className="section-show-all"
      aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}
    >
      {expanded ? "Show less" : "Show all"}
    </button>
  );
  if (view.owned) {
    content = (
      <>{local?.songs ?? <SongList props={props} tracks={libraryTracks} label={label} />}</>
    );
    action = libraryLink(libraryId, count, local?.visibleCount ?? libraryTracks.length);
  }
  if (loading) {
    content = (
      <div className="artist-loading">
        <DotLoader size="xl" label={null} />
      </div>
    );
    action = null;
  }
  return (
    <section className="artist-section artist-popular">
      <CollectionSectionHeading {...view} onChange={onChange}>
        {action}
      </CollectionSectionHeading>
      {content}
    </section>
  );
}
