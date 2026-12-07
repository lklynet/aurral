import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertCircle, RefreshCw } from "../../../components/icons";
import { DotLoader } from "../../../components/DotLoader";
import { SkeletonReleaseCard, SkeletonStatus } from "../../../components/Skeletons";
import StatePanel from "../../../components/StatePanel";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import { getReleaseGroupLink } from "../../../utils/searchNavigation";
import {
  getReleaseMetric,
  getPopularReleaseGroups,
  getReleaseGroupCoverUrl,
  getReleaseTypeLabel,
  type LibraryReleaseGroup,
  type ReleaseGroup,
} from "../utils";
import {
  artistArchiveQueryOptions,
  type ArtistDetailsResponse,
} from "../../../utils/api/endpoints/artists.ts";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import { useArtistReleaseShelf } from "../hooks/useResponsiveReleaseLimit";
import RouteLink from "../../../components/RouteLink";
import { albumPath } from "../../../../../lib/albumPath.ts";
import { matchesDiscographyTab } from "../releaseFilters.ts";
import { ArtistReleaseCard } from "./ArtistReleaseCard";

const viewModes = [
  { value: "popular", label: "Popular" },
  { value: "albums", label: "Albums" },
  { value: "singles", label: "Singles & EPs" },
  { value: "compilations", label: "Compilations" },
  { value: "archive", label: "Live & more" },
  { value: "library", label: "In Library" },
] as const;

type ReleaseViewMode = (typeof viewModes)[number]["value"];

const sortLatest = <T extends ReleaseGroup>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    String(b["first-release-date"] || "").localeCompare(String(a["first-release-date"] || "")),
  );

const releasesForMode = (
  releaseGroups: LibraryReleaseGroup[],
  libraryReleaseGroups: LibraryReleaseGroup[],
  viewMode: ReleaseViewMode,
) => {
  if (viewMode === "library") return libraryReleaseGroups;
  if (viewMode === "popular") return releaseGroups;
  return releaseGroups.filter((release) => matchesDiscographyTab(release, viewMode));
};

function resolveDefaultReleaseViewMode(
  loadingReleases: boolean | undefined,
  releaseCount: number,
  hasArchive: boolean | undefined,
  hasLibrary: boolean,
): ReleaseViewMode {
  if (loadingReleases || releaseCount > 0) return "popular";
  if (hasArchive) return "archive";
  if (hasLibrary) return "library";
  return "popular";
}

function resolveActiveReleaseViewMode(
  selectedViewMode: ReleaseViewMode | null,
  hasArchive: boolean | undefined,
  counts: Record<ReleaseViewMode, number>,
  defaultMode: ReleaseViewMode,
): ReleaseViewMode {
  if (!selectedViewMode) return defaultMode;
  const available =
    selectedViewMode === "archive" ? Boolean(hasArchive) : counts[selectedViewMode] > 0;
  return available ? selectedViewMode : defaultMode;
}

function DiscographyHeader({
  loadingReleases,
  missingDownloadCount,
  reSearchingMissingAlbums,
  onReSearchMissingDownloads,
  viewMode,
  viewAllLink,
}: {
  loadingReleases?: boolean;
  missingDownloadCount: number;
  reSearchingMissingAlbums: boolean;
  onReSearchMissingDownloads: (() => void) | null;
  viewMode: ReleaseViewMode;
  viewAllLink: { to: string; state?: object };
}) {
  const showFindMissing =
    onReSearchMissingDownloads && (missingDownloadCount > 0 || reSearchingMissingAlbums);
  const missingLabel = `Find ${missingDownloadCount} missing album${missingDownloadCount === 1 ? "" : "s"}`;
  const viewAllTo =
    viewMode === "library" || viewMode === "archive"
      ? `${viewAllLink.to}?tab=${viewMode}`
      : viewAllLink.to;

  return (
    <div className="artist-section-head">
      <h2 className="artist-section-title">
        Discography
        {loadingReleases && <DotLoader size="sm" label={null} />}
      </h2>
      <div className="artist-section-head__tools">
        {showFindMissing ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm artist-find-missing"
            onClick={onReSearchMissingDownloads}
            disabled={reSearchingMissingAlbums}
            aria-label={missingLabel}
          >
            {reSearchingMissingAlbums ? (
              <DotLoader size="sm" label={null} />
            ) : (
              <RefreshCw aria-hidden="true" />
            )}
            <span className="artist-find-missing__long">{missingLabel}</span>
            <span className="artist-find-missing__short">Find missing</span>
          </button>
        ) : null}
        <RouteLink to={viewAllTo} state={viewAllLink.state} className="section-show-all">
          Show all
        </RouteLink>
      </div>
    </div>
  );
}

export function ArtistDetailsReleaseGroups({
  artist,
  loadingReleases,
  artistCoverImage,
  getAlbumStatus,
  libraryReleaseGroups,
  missingDownloadCount,
  reSearchingMissingAlbums,
  onReSearchMissingDownloads,
  canAddAlbum,
  handleRequestAlbum,
  requestingAlbum,
  artistName,
  viewAllLink,
}: {
  artist: Partial<ArtistDetailsResponse>;
  loadingReleases?: boolean;
  artistCoverImage: string | null | undefined;
  getAlbumStatus: ArtistDetailsLibrary["getAlbumStatus"];
  libraryReleaseGroups: LibraryReleaseGroup[];
  missingDownloadCount: number;
  reSearchingMissingAlbums: boolean;
  onReSearchMissingDownloads: (() => void) | null;
  canAddAlbum: boolean;
  handleRequestAlbum: ArtistDetailsLibrary["handleRequestAlbum"];
  requestingAlbum: string | null;
  artistName: string;
  viewAllLink: { to: string; state?: object };
}) {
  const { isAlbumDownloading } = useActiveDownloads();
  const [selectedViewMode, setViewMode] = useState<ReleaseViewMode | null>(null);
  const [releaseGridRef, previewLimit] = useArtistReleaseShelf();
  const releaseGroups = useMemo(() => artist["release-groups"] || [], [artist]);
  const hasLibrary = libraryReleaseGroups.length > 0;
  const hasArchive = artist.hasArchive;
  const counts = useMemo((): Record<ReleaseViewMode, number> => {
    const countFor = (mode: ReleaseViewMode) =>
      releasesForMode(releaseGroups, libraryReleaseGroups, mode).length;
    return {
      popular: countFor("popular"),
      albums: countFor("albums"),
      singles: countFor("singles"),
      compilations: countFor("compilations"),
      library: countFor("library"),
      archive: countFor("archive"),
    };
  }, [libraryReleaseGroups, releaseGroups]);
  const defaultMode = resolveDefaultReleaseViewMode(
    loadingReleases,
    releaseGroups.length,
    hasArchive,
    hasLibrary,
  );
  const viewMode = resolveActiveReleaseViewMode(selectedViewMode, hasArchive, counts, defaultMode);
  const archiveMode = viewMode === "archive";
  const archive = useQuery({
    ...artistArchiveQueryOptions(artist.id ?? ""),
    enabled: archiveMode && Boolean(artist.id),
  });
  const visibleReleaseGroups = useMemo<LibraryReleaseGroup[]>(() => {
    if (archiveMode) return (archive.data?.items ?? []).slice(0, previewLimit);
    const releases = releasesForMode(releaseGroups, libraryReleaseGroups, viewMode);
    return viewMode === "popular"
      ? getPopularReleaseGroups(releases, previewLimit)
      : sortLatest(releases).slice(0, previewLimit);
  }, [archive.data, archiveMode, libraryReleaseGroups, previewLimit, releaseGroups, viewMode]);

  const isEmpty = [releaseGroups.length === 0, !hasLibrary, !hasArchive, !loadingReleases].every(
    Boolean,
  );
  if (isEmpty) return null;

  return (
    <section className="artist-section">
      <DiscographyHeader
        loadingReleases={loadingReleases}
        missingDownloadCount={missingDownloadCount}
        reSearchingMissingAlbums={reSearchingMissingAlbums}
        onReSearchMissingDownloads={onReSearchMissingDownloads}
        viewMode={viewMode}
        viewAllLink={viewAllLink}
      />

      <div className="artist-filters" role="group" aria-label="Release types">
        {viewModes.map((mode) =>
          (
            mode.value === "archive"
              ? !hasArchive
              : mode.value !== "popular" && counts[mode.value] === 0
          ) ? null : (
            <button
              key={mode.value}
              type="button"
              onClick={() => setViewMode(mode.value)}
              className="artist-filter"
              aria-pressed={viewMode === mode.value}
            >
              {mode.label}
              {mode.value === "popular" || mode.value === "archive" ? null : (
                <span className="artist-filter__count">{counts[mode.value]}</span>
              )}
            </button>
          ),
        )}
      </div>

      {archiveMode && archive.isError ? (
        <StatePanel
          role="alert"
          icon={<AlertCircle />}
          title="Couldn't load live releases and extras"
          onRetry={archive.refetch}
        />
      ) : (
        <div
          ref={releaseGridRef}
          className="artist-release-row"
          style={{ "--artist-release-columns": previewLimit }}
        >
          {archiveMode && archive.isPending && (
            <SkeletonStatus label="Loading live releases and extras">
              <div className="artist-release-row">
                {Array.from({ length: previewLimit }, (_, index) => (
                  <SkeletonReleaseCard key={index} index={index} />
                ))}
              </div>
            </SkeletonStatus>
          )}
          {visibleReleaseGroups.map((releaseGroup) => {
            const coverUrl = getReleaseGroupCoverUrl(releaseGroup);
            return (
              <ArtistReleaseCard
                key={releaseGroup.id}
                releaseGroup={releaseGroup}
                coverUrl={coverUrl}
                fallbackCoverUrl={artistCoverImage}
                link={
                  releaseGroup.libraryAlbumId
                    ? { to: albumPath(releaseGroup.libraryAlbumId) }
                    : getReleaseGroupLink(releaseGroup, {
                        artistMbid: artist.id,
                        artistName: artistName || artist.name || "",
                        coverUrl: coverUrl || artistCoverImage || "",
                      })
                }
                type={
                  archiveMode ? getReleaseTypeLabel(releaseGroup) : releaseGroup["primary-type"]
                }
                metric={getReleaseMetric(releaseGroup)}
                status={getAlbumStatus(releaseGroup.id)}
                busy={requestingAlbum === releaseGroup.id || isAlbumDownloading(releaseGroup.id)}
                onDownload={
                  canAddAlbum
                    ? () => handleRequestAlbum(releaseGroup.id, releaseGroup.title ?? "")
                    : null
                }
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
