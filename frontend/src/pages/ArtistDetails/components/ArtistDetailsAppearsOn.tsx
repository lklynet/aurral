import { useMemo } from "react";
import { DotLoader } from "../../../components/DotLoader";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import { useCatalogPlayback } from "../../../hooks/useCatalogPlayback";
import { getReleaseMetric, type ReleaseGroup } from "../utils";
import type { ArtistDetailsResponse } from "../../../utils/api/endpoints/artists.ts";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import { useArtistReleaseShelf } from "../../../hooks/useCatalogColumns";
import { CatalogShelf } from "../../../components/CatalogShelf";
import RouteLink from "../../../components/RouteLink";
import { ArtistReleaseCard } from "./ArtistReleaseCard";

const sortLatest = <T extends ReleaseGroup>(items: T[]): T[] =>
  [...items].sort((a, b) =>
    String(b["first-release-date"] || "").localeCompare(String(a["first-release-date"] || "")),
  );

export function ArtistDetailsAppearsOn({
  artist,
  loadingAppearsOn = false,
  artistCoverImage,
  getAlbumStatus,
  canAddAlbum,
  handleRequestAlbum,
  requestingAlbum,
  artistName,
  viewAllLink,
}: {
  artist: Partial<ArtistDetailsResponse>;
  loadingAppearsOn?: boolean;
  artistCoverImage: string | null | undefined;
  getAlbumStatus: ArtistDetailsLibrary["getAlbumStatus"];
  canAddAlbum: boolean;
  handleRequestAlbum: ArtistDetailsLibrary["handleRequestAlbum"];
  requestingAlbum: string | null;
  artistName: string;
  viewAllLink?: { to: string; state?: object } | null;
}) {
  const playbackFor = useCatalogPlayback();
  const { isAlbumDownloading } = useActiveDownloads();
  const [releaseGridRef, previewLimit] = useArtistReleaseShelf();
  const releaseGroups = useMemo(() => artist["appears-on-release-groups"] || [], [artist]);
  const visibleReleaseGroups = useMemo(
    () => sortLatest(releaseGroups).slice(0, previewLimit),
    [previewLimit, releaseGroups],
  );

  if (releaseGroups.length === 0 && !loadingAppearsOn) return null;

  return (
    <section className="artist-section">
      <div className="artist-section-head">
        <h2 className="artist-section-title">
          Appears on
          {loadingAppearsOn && <DotLoader size="sm" label={null} />}
        </h2>
        {viewAllLink ? (
          <RouteLink to={viewAllLink.to} state={viewAllLink.state} className="section-show-all">
            Show all
          </RouteLink>
        ) : null}
      </div>

      <CatalogShelf ref={releaseGridRef}>
        {visibleReleaseGroups.map((releaseGroup) => {
          return (
            <ArtistReleaseCard
              key={releaseGroup.id}
              releaseGroup={releaseGroup}
              artist={{ id: artist.id, name: artistName || artist.name || "" }}
              playbackFor={playbackFor}
              fallbackCoverUrl={artistCoverImage}
              credit={releaseGroup["artist-credit"][0]?.name}
              type={releaseGroup["primary-type"]}
              metric={getReleaseMetric(releaseGroup)}
              status={getAlbumStatus(releaseGroup.id)}
              busy={requestingAlbum === releaseGroup.id || isAlbumDownloading(releaseGroup.id)}
              onDownload={
                canAddAlbum ? () => handleRequestAlbum(releaseGroup.id, releaseGroup.title) : null
              }
            />
          );
        })}
      </CatalogShelf>
    </section>
  );
}
