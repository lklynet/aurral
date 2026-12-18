import { useMemo, useState } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import { useCatalogPlayback } from "../../../hooks/useCatalogPlayback";
import { useTrackPlayback } from "../../../hooks/useTrackPlayback";
import { getReleaseMetric, type ReleaseGroup } from "../utils";
import type { ArtistDetails, AppearsOnTrack } from "../hooks/useArtistDetails";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import type { LocalArtist } from "../../library/useLibraryArtist";
import { useArtistReleaseShelf } from "../../../hooks/useCatalogColumns";
import { CatalogShelf } from "../../../components/CatalogShelf";
import {
  CollectionSectionHeading,
  collectionSectionView,
} from "../../../components/CollectionSectionHeading";
import RouteLink from "../../../components/RouteLink";
import { TrackList } from "../../../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../../../components/TrackActions";
import { formatDuration } from "../../library/libraryShared";
import { resolveAuthenticatedApiAssetUrl } from "../../../utils/api/core.ts";
import { normalizeStreamQueueTrack } from "../../../utils/audioQueue.ts";
import { ARTIST_TRACK_LIMIT } from "../../../utils/libraryViewQuery.ts";
import { ArtistReleaseCard } from "./ArtistReleaseCard";

const sortLatest = <T extends ReleaseGroup>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    String(b["first-release-date"] || "").localeCompare(String(a["first-release-date"] || "")),
  );

function appearsOnQueueTrack(track: AppearsOnTrack) {
  return normalizeStreamQueueTrack({
    ...track,
    id: `library:${track.libraryAlbumId}:${track.libraryTrackId}`,
  });
}

function appearsOnSong(track: AppearsOnTrack, fallbackMbid?: string) {
  return {
    id: `library:${track.libraryAlbumId}:${track.libraryTrackId}`,
    artistName: track.artist,
    trackName: track.title,
    albumName: track.album,
    artistMbid: track.artistMbid || fallbackMbid || undefined,
    albumMbid: track.albumMbid || undefined,
    trackMbid: track.trackMbid || undefined,
    durationMs: track.durationMs,
    libraryTrackId: track.libraryTrackId,
    libraryAlbumId: track.libraryAlbumId,
    reason: null,
  };
}

function AppearsOnTrackList({
  tracks,
  allTracks,
  artistName,
  mbid,
  localId,
}: {
  tracks: readonly AppearsOnTrack[];
  allTracks: readonly AppearsOnTrack[];
  artistName: string;
  mbid?: string;
  localId?: string;
}) {
  const songMenu = useSongMenu();
  const selectSongs = useSongSelectionMenu();
  const source = useMemo(
    () => ({
      type: "artist-appears-on",
      id: mbid || localId || artistName,
      label: artistName ? `${artistName} · Appears on` : "Appears on",
    }),
    [artistName, localId, mbid],
  );
  const fullQueue = useMemo(() => allTracks.map(appearsOnQueueTrack), [allTracks]);
  const { playback } = useTrackPlayback(source, () => fullQueue);
  const queueById = useMemo(
    () => new Map(fullQueue.map((entry) => [String(entry.id), entry])),
    [fullQueue],
  );
  const picks = tracks.map((track) => {
    const key = `library:${track.libraryAlbumId}:${track.libraryTrackId}`;
    return {
      key,
      track,
      song: appearsOnSong(track, mbid),
      queueTrack: queueById.get(key) ?? appearsOnQueueTrack(track),
    };
  });
  const rows = picks.map(({ key, track, song, queueTrack }, index) => {
    const albumPath = `/library/album/${encodeURIComponent(track.libraryAlbumId)}`;
    return {
      key,
      number: index + 1,
      title: track.title,
      subtitle: (
        <>
          <RouteLink to={albumPath}>{track.album}</RouteLink>
          {track.albumArtist ? ` · ${track.albumArtist}` : null}
        </>
      ),
      cover: {
        src: resolveAuthenticatedApiAssetUrl(track.artworkUrl),
        label: track.album,
        to: albumPath,
      },
      time: formatDuration(track.durationMs),
      ...playback(queueTrack),
      libraryTrackId: track.libraryTrackId,
      ...songMenu(song, queueTrack, source),
    };
  });
  return (
    <TrackList
      rows={rows}
      variant="compact"
      label={artistName ? `${artistName} appears on in Library` : "Appears on in Library"}
      selectionMenu={selectSongs(picks, source)}
    />
  );
}

type ArtistDetailsAppearsOnProps = {
  artist: ArtistDetails;
  mbid?: string;
  local?: LocalArtist;
  appearsOnTracks?: readonly AppearsOnTrack[];
  loadingAppearsOn?: boolean;
  catalogLoaded?: boolean;
  artistCoverImage: string | null | undefined;
  getAlbumStatus: ArtistDetailsLibrary["getAlbumStatus"];
  canAddAlbum: boolean;
  handleRequestAlbum: ArtistDetailsLibrary["handleRequestAlbum"];
  requestingAlbum: string | null;
  artistName: string;
  viewAllLink?: { to: string; state?: object } | null;
  owned: boolean;
  onChange: (owned: boolean) => void;
};

export function appearsOnHeadingView({
  mbid,
  owned,
  loadingAppearsOn,
  catalogLoaded,
  hasCatalogItems,
  hasLibrary,
}: {
  mbid: string | undefined;
  owned: boolean;
  loadingAppearsOn: boolean;
  catalogLoaded: boolean;
  hasCatalogItems: boolean;
  hasLibrary: boolean;
}) {
  const hasCatalog = Boolean(
    mbid && (loadingAppearsOn || hasCatalogItems || (owned && !catalogLoaded)),
  );
  let libraryLabel: string | undefined;
  if (hasLibrary) libraryLabel = hasCatalog ? "In Library" : "Appears on";
  return collectionSectionView(owned, hasCatalog ? "Appears on" : undefined, libraryLabel);
}

function AppearsOnCatalogContent({
  artist,
  releaseGroups,
  loadingAppearsOn,
  artistCoverImage,
  getAlbumStatus,
  canAddAlbum,
  handleRequestAlbum,
  requestingAlbum,
  artistName,
}: Pick<
  ArtistDetailsAppearsOnProps,
  | "artist"
  | "loadingAppearsOn"
  | "artistCoverImage"
  | "getAlbumStatus"
  | "canAddAlbum"
  | "handleRequestAlbum"
  | "requestingAlbum"
  | "artistName"
> & { releaseGroups: readonly ReleaseGroup[] }) {
  const playbackFor = useCatalogPlayback();
  const { isAlbumDownloading } = useActiveDownloads();
  const [releaseGridRef, previewLimit] = useArtistReleaseShelf();
  const visibleReleaseGroups = useMemo(
    () => sortLatest([...releaseGroups]).slice(0, previewLimit),
    [previewLimit, releaseGroups],
  );
  if (loadingAppearsOn && releaseGroups.length === 0) {
    return (
      <div className="artist-loading">
        <DotLoader size="xl" label={null} />
      </div>
    );
  }
  return (
    <CatalogShelf ref={releaseGridRef}>
      {visibleReleaseGroups.map((releaseGroup) => {
        const releaseId = releaseGroup.id ?? "";
        return (
          <ArtistReleaseCard
            key={releaseId}
            releaseGroup={releaseGroup}
            artist={{ id: artist.id, name: artistName || artist.name || "" }}
            playbackFor={playbackFor}
            fallbackCoverUrl={artistCoverImage}
            credit={releaseGroup["artist-credit"]?.[0]?.name}
            type={releaseGroup["primary-type"]}
            metric={getReleaseMetric(releaseGroup)}
            status={getAlbumStatus(releaseId)}
            busy={requestingAlbum === releaseId || isAlbumDownloading(releaseId)}
            onDownload={
              canAddAlbum && releaseId
                ? () => handleRequestAlbum(releaseId, releaseGroup.title ?? "")
                : null
            }
          />
        );
      })}
    </CatalogShelf>
  );
}

function appearsOnSectionAction({
  ownedView,
  canExpand,
  expanded,
  onToggleExpand,
  viewAllLink,
  loadingAppearsOn,
}: {
  ownedView: boolean;
  canExpand: boolean;
  expanded: boolean;
  onToggleExpand: () => void;
  viewAllLink: { to: string; state?: object } | null | undefined;
  loadingAppearsOn: boolean;
}) {
  if (ownedView) {
    if (!canExpand) return null;
    return (
      <button
        type="button"
        className="section-show-all"
        aria-expanded={expanded}
        onClick={onToggleExpand}
      >
        {expanded ? "Show less" : "Show all"}
      </button>
    );
  }
  if (!viewAllLink || loadingAppearsOn) return null;
  return (
    <RouteLink to={viewAllLink.to} state={viewAllLink.state} className="section-show-all">
      Show all
    </RouteLink>
  );
}

function AppearsOnLibraryContent({
  visibleTracks,
  allTracks,
  artistName,
  mbid,
  local,
}: {
  visibleTracks: readonly AppearsOnTrack[];
  allTracks: readonly AppearsOnTrack[];
  artistName: string;
  mbid?: string;
  local?: LocalArtist;
}) {
  return (
    <>
      {visibleTracks.length > 0 ? (
        <div className="artist-owned-releases">
          <AppearsOnTrackList
            tracks={visibleTracks}
            allTracks={allTracks}
            artistName={artistName}
            mbid={mbid}
            localId={local?.id}
          />
        </div>
      ) : null}
      {local?.appearsOnAlbums}
    </>
  );
}

export function ArtistDetailsAppearsOn(props: ArtistDetailsAppearsOnProps) {
  const {
    artist,
    mbid,
    local,
    appearsOnTracks = [],
    loadingAppearsOn = false,
    catalogLoaded = false,
    artistName,
    viewAllLink,
    owned,
    onChange,
  } = props;
  const [expanded, setExpanded] = useState(false);
  const releaseGroups = useMemo(() => artist["appears-on-release-groups"] || [], [artist]);
  const view = appearsOnHeadingView({
    mbid,
    owned,
    loadingAppearsOn,
    catalogLoaded,
    hasCatalogItems: releaseGroups.length > 0,
    hasLibrary: Boolean(local?.appearsOnAlbums) || appearsOnTracks.length > 0,
  });

  if (view.empty) return null;

  const visibleTracks = expanded ? appearsOnTracks : appearsOnTracks.slice(0, ARTIST_TRACK_LIMIT);
  const action = appearsOnSectionAction({
    ownedView: view.owned,
    canExpand: appearsOnTracks.length > ARTIST_TRACK_LIMIT,
    expanded,
    onToggleExpand: () => setExpanded((current) => !current),
    viewAllLink,
    loadingAppearsOn,
  });

  return (
    <section className="artist-section">
      <CollectionSectionHeading {...view} onChange={onChange}>
        {action}
      </CollectionSectionHeading>
      {view.owned ? (
        <AppearsOnLibraryContent
          visibleTracks={visibleTracks}
          allTracks={appearsOnTracks}
          artistName={artistName || artist.name || ""}
          mbid={mbid}
          local={local}
        />
      ) : (
        <AppearsOnCatalogContent {...props} releaseGroups={releaseGroups} />
      )}
    </section>
  );
}
