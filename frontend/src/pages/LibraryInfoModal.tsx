import { useId } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { X } from "../components/icons";
import TooltipButton from "../components/TooltipButton";
import { useAuth } from "../contexts/AuthContext";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { libraryTracksClient } from "../utils/api/clients/libraryTracks.ts";
import { playlistJobsClient } from "../utils/api/clients/playlistJobs.ts";
import type { LibraryAlbum, LibraryArtist, LibraryTrack } from "../utils/libraryPageData.ts";
import { formatDuration } from "./library/libraryShared.tsx";
import { ModalBackdrop } from "../components/ModalBackdrop";
import { formatQuality, type FileQuality } from "../utils/formatQuality.ts";

type LibraryMetadata = {
  genres?: unknown;
  genre?: unknown;
  common?: Record<string, unknown> | null;
  tags?: Record<string, unknown> | null;
  durationMs?: unknown;
  duration?: unknown;
  albumType?: unknown;
  releaseType?: unknown;
};

interface LibraryInfoEntity {
  id?: string | number | null;
  title?: string | null;
  trackName?: string | null;
  albumName?: string | null;
  name?: string | null;
  artistName?: string | null;
  albumArtist?: string | null;
  sortName?: string | null;
  albumIds?: number[];
  statistics?: { albumCount?: number; trackCount?: number; trackFileCount?: number } | null;
  releaseDate?: string | null;
  trackCount?: number;
  trackIds?: number[];
  availableTrackCount?: number;
  files?: LibraryTrack["files"];
  durationMs?: number | null;
  metadata?: LibraryMetadata | null;
  streamFormat?: string | null;
  quality?: FileQuality | null;
  qualityTier?: string | null;
  qualityLabel?: string | null;
  status?: string;
  available?: boolean;
  sources?: string[];
  downloadSource?: string | null;
  mbid?: string | null;
  trackMbid?: string | null;
  releaseGroupMbid?: string | null;
}
type LibraryInfoItem = {
  kind: "artist" | "album" | "track";
  source?: string | null;
  entity: LibraryInfoEntity;
  artist?: LibraryArtist | null;
  album?: LibraryAlbum | null;
  trackNumber?: number | null;
};

const text = (value: unknown) => String(value ?? "").trim();

const toList = (value: unknown): unknown[] => (Array.isArray(value) ? value : [value]);

const formatList = (value: unknown) =>
  toList(value)
    .map(text)
    .filter(Boolean)
    .filter((entry, index, values) => values.indexOf(entry) === index)
    .join(", ");

const metadataGenres = (entity: LibraryInfoEntity | null | undefined) => {
  const metadata = entity?.metadata || {};
  return formatList([
    ...toList(metadata.genres),
    ...toList(metadata.genre),
    ...toList(metadata.common?.genres),
    ...toList(metadata.common?.genre),
    ...toList(metadata.tags?.genres),
    ...toList(metadata.tags?.genre),
  ]);
};

const firstFile = (track: LibraryInfoEntity | null | undefined) =>
  (track?.files || []).find((file) => file.available) || track?.files?.[0];

const durationMs = (
  track: LibraryInfoEntity,
  file: LibraryTrack["files"][number] | null | undefined,
) => {
  if (Number(file?.durationMs) > 0) return Number(file?.durationMs);
  if (Number(track.durationMs) > 0) return Number(track.durationMs);
  if (Number(track.metadata?.durationMs) > 0) return Number(track.metadata?.durationMs);
  const seconds = Number(track.metadata?.duration);
  return seconds > 0 ? Math.round(seconds * 1000) : 0;
};

const TITLE_LABELS: Record<LibraryInfoItem["kind"], string> = {
  artist: "Name",
  album: "Album",
  track: "Track",
};

const KIND_LABELS: Record<LibraryInfoItem["kind"], string> = {
  artist: "Artist",
  album: "Album",
  track: "Track",
};

const entityTitle = (entity: LibraryInfoEntity) =>
  entity.title || entity.trackName || entity.albumName || entity.name || entity.artistName;

const getArtistRows = (entity: LibraryInfoEntity): [string, unknown][] => [
  ["Sort name", entity.sortName],
  ["Albums", entity.albumIds?.length ?? entity.statistics?.albumCount],
  ["Tracks", entity.statistics?.trackCount],
];

const getAlbumRows = (
  entity: LibraryInfoEntity,
  artist: LibraryArtist | null | undefined,
): [string, unknown][] => [
  ["Artist", artist?.name || entity.artistName || entity.albumArtist],
  ["Release date", entity.releaseDate],
  ["Tracks", entity.trackCount ?? entity.statistics?.trackCount ?? entity.trackIds?.length],
  ["Available tracks", entity.availableTrackCount ?? entity.statistics?.trackFileCount],
];

const resolveTrackQuality = (
  entity: LibraryInfoEntity,
  file: LibraryTrack["files"][number] | null | undefined,
) => formatQuality(file?.quality || entity.quality) || (entity.qualityTier && entity.qualityLabel);

const isTrackAvailable = (
  entity: LibraryInfoEntity,
  file: LibraryTrack["files"][number] | null | undefined,
  isPlaylistTrack: boolean,
) => (isPlaylistTrack ? entity.status === "done" : (entity.available ?? file?.available));

const getTrackRows = (
  entity: LibraryInfoEntity,
  artist: LibraryArtist | null | undefined,
  album: LibraryAlbum | null | undefined,
  trackNumber: number | null | undefined,
  isPlaylistTrack: boolean,
): [string, unknown][] => {
  const file = firstFile(entity);
  return [
    ["Artist", entity.artistName || artist?.name],
    ["Album", album?.title || entity.albumName],
    ["Track number", trackNumber],
    ["Duration", formatDuration(durationMs(entity, file))],
    ["Format", file?.format || entity.streamFormat],
    ["Quality", resolveTrackQuality(entity, file)],
    ["Available", isTrackAvailable(entity, file, isPlaylistTrack) ? "Yes" : "No"],
  ];
};

const getKindRows = ({ kind, source, entity, artist, album, trackNumber }: LibraryInfoItem) => {
  if (kind === "artist") return getArtistRows(entity);
  if (kind === "album") return getAlbumRows(entity, artist);
  return getTrackRows(entity, artist, album, trackNumber, source === "playlist");
};

const getRows = (item: LibraryInfoItem) => {
  const { kind, source, entity } = item;
  const isPlaylistTrack = source === "playlist";
  const availableSources =
    kind === "track" && !isPlaylistTrack
      ? formatList(entity.files?.filter((file) => file.available).map((file) => file.source))
      : "";
  const rows: [string, unknown][] = [
    [TITLE_LABELS[kind], entityTitle(entity)],
    ...getKindRows(item),
    ["Genres", metadataGenres(entity)],
    ["Sources", availableSources || formatList(entity.sources || entity.downloadSource)],
    ["MusicBrainz ID", entity.mbid || entity.trackMbid],
    ...(kind === "album"
      ? [["Release group ID", entity.releaseGroupMbid] satisfies [string, unknown]]
      : []),
    [isPlaylistTrack ? "Job ID" : "Library ID", entity.id],
  ];
  return rows.filter(([, value]) => text(value));
};

const fetchTrackFiles = (
  source: string | null | undefined,
  trackId: string | number | null | undefined,
  signal: AbortSignal,
) => {
  const encodedId = encodeURIComponent(String(trackId ?? ""));
  return source === "playlist"
    ? parseResponse(
        playlistJobsClient.jobs[":jobId"].files.$get(
          { param: { jobId: encodedId } },
          { init: { signal } },
        ),
      )
    : parseResponse(
        libraryTracksClient.tracks[":id"].files.$get(
          { param: { id: encodedId } },
          { init: { signal } },
        ),
      );
};

const modalTitle = (entity: LibraryInfoEntity) =>
  text(entity.title || entity.trackName || entity.albumName || entity.name) ||
  "Library information";

const pathsLabel = (
  query: UseQueryResult<
    InferResponseType<(typeof libraryTracksClient.tracks)[":id"]["files"]["$get"], 200>
  >,
) => {
  if (query.isPending) return "Loading…";
  if (query.isError) return "Could not load file paths";
  return query.data.paths.length ? query.data.paths : "No file on disk";
};

export default function LibraryInfoModal({
  item,
  onClose,
}: {
  item: LibraryInfoItem | null | undefined;
  onClose: () => void;
}) {
  const titleId = useId();
  const { user } = useAuth();
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: Boolean(item),
    onClose,
  });
  const trackId = item?.kind === "track" ? item.entity.id : null;
  const showPaths = Boolean(trackId) && user?.role === "admin";
  const pathsQuery = useQuery({
    queryKey: ["track-files", item?.source || "library", trackId],
    queryFn: ({ signal }) => fetchTrackFiles(item?.source, trackId, signal),
    enabled: showPaths,
    staleTime: 30_000,
  });

  if (!item) return null;

  const title = modalTitle(item.entity);
  const rows = getRows(item);
  if (showPaths) {
    const paths = pathsLabel(pathsQuery);
    rows.push([Array.isArray(paths) && paths.length > 1 ? "Files" : "File", paths]);
  }

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <section
        ref={dialogRef}
        className="artist-modal activity-info-modal library-info-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="artist-modal__header">
          <div>
            <h2 id={titleId} className="artist-modal__title">
              {title}
            </h2>
            <p className="activity-info-modal__subtitle">{KIND_LABELS[item.kind]}</p>
          </div>
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            onClick={onClose}
            label="Close information"
          >
            <X className="artist-icon-md" aria-hidden="true" />
          </TooltipButton>
        </div>
        <dl className="activity-info-modal__rows">
          {rows.map(([label, value]) => (
            <div className="activity-info-modal__row" key={label}>
              <dt>{label}</dt>
              <dd>
                {Array.isArray(value)
                  ? toList(value)
                      .map(text)
                      .map((entry) => <div key={entry}>{entry}</div>)
                  : text(value)}
              </dd>
            </div>
          ))}
        </dl>
      </section>
    </ModalBackdrop>
  );
}
