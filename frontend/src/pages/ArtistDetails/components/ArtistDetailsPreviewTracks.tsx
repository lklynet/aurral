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
import type { useTrackPlayback } from "../../../hooks/useTrackPlayback";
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
  playback: ReturnType<typeof useTrackPlayback>["playback"];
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
  const { mbid, artistName, playback } = props;
  const songMenu = useSongMenu();
  const selectSongs = useSongSelectionMenu();
  if (!mbid) return null;
  const source = { type: "artist-all", id: mbid, label: artistName };
  const mixed = props.resolvedTracks.some((entry) => entry.queueTrack?.isPreview);
  const picks = tracks.map((entry) => ({
    key: entry.id,
    entry,
    song: popularSong(entry, artistName, mbid),
    queueTrack: entry.queueTrack,
  }));
  const rows = picks.map(({ entry, song }, index) => {
    const { track, id, owned, queueTrack, previewOnly } = entry;
    const albumPath = owned?.libraryAlbumId
      ? `/library/album/${encodeURIComponent(owned.libraryAlbumId)}`
      : undefined;
    return {
      key: id,
      number: index + 1,
      title: track.title,
      subtitle:
        albumPath && song.albumName ? (
          <RouteLink to={albumPath}>{song.albumName}</RouteLink>
        ) : (
          song.albumName
        ),
      cover: {
        src: resolveAuthenticatedApiAssetUrl(owned?.artworkUrl || track.artworkUrl),
        label: song.albumName,
        ...(albumPath && { to: albumPath }),
      },
      time: formatDuration(song.durationMs),
      previewOnly,
      ...playback(queueTrack),
      ...(!mixed && owned && props.local?.playback?.track(owned.libraryTrackId)),
      libraryTrackId: song.libraryTrackId,
      ...songMenu(song, queueTrack, source),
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

function useSongView(props: SongProps, expanded: boolean) {
  const { local, files, owned, mbid, loadingPreview, resolvedTracks } = props;
  const count = local?.trackCount ?? files.length;
  const hasPopular = Boolean(mbid && (loadingPreview || resolvedTracks.length || owned));
  const label = local?.trackLabel ?? "Tracks";
  const view = collectionSectionView(
    owned,
    hasPopular ? "Popular" : undefined,
    count ? label : undefined,
  );
  const libraryTracks = useMemo(() => {
    if (!view.owned || local) return [];
    const slice = expanded ? files : files.slice(0, ARTIST_TRACK_LIMIT);
    return slice.map(ownedSong);
  }, [expanded, files, local, view.owned]);
  return { label, count, view, libraryTracks, loading: !view.owned && loadingPreview };
}

function ExpandTracksButton({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="section-show-all" aria-expanded={expanded} onClick={onToggle}>
      {expanded ? "Show less" : "Show all"}
    </button>
  );
}

function ownedSectionAction({
  libraryId,
  count,
  visibleCount,
  canExpand,
  expanded,
  onToggle,
}: {
  libraryId: string | null | undefined;
  count: number;
  visibleCount: number;
  canExpand: boolean;
  expanded: boolean;
  onToggle: () => void;
}): ReactNode {
  if (libraryId) return libraryLink(libraryId, count, visibleCount);
  if (!canExpand) return null;
  return <ExpandTracksButton expanded={expanded} onToggle={onToggle} />;
}

export function ArtistDetailsPreviewTracks(props: SongProps) {
  const { local, libraryId, files, resolvedTracks, onChange } = props;
  const [expanded, setExpanded] = useState(false);
  const { view, label, count, libraryTracks, loading } = useSongView(props, expanded);
  if (view.empty) return null;
  const toggleExpanded = () => setExpanded((current) => !current);
  const popular = expanded ? resolvedTracks : resolvedTracks.slice(0, ARTIST_TRACK_LIMIT);
  let content = <SongList props={props} tracks={popular} label="Popular tracks" />;
  let action: ReactNode = resolvedTracks.length > ARTIST_TRACK_LIMIT && (
    <ExpandTracksButton expanded={expanded} onToggle={toggleExpanded} />
  );
  if (view.owned) {
    content = (
      <>{local?.songs ?? <SongList props={props} tracks={libraryTracks} label={label} />}</>
    );
    action = ownedSectionAction({
      libraryId,
      count,
      visibleCount: local?.visibleCount ?? libraryTracks.length,
      canExpand: files.length > ARTIST_TRACK_LIMIT,
      expanded,
      onToggle: toggleExpanded,
    });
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
