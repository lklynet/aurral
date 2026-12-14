import { type ReactNode, useMemo } from "react";
import { useActiveDownloads } from "../../../hooks/useActiveDownloads";
import { useCatalogPlayback } from "../../../hooks/useCatalogPlayback";
import { getPopularReleaseGroups, type LibraryReleaseGroup } from "../utils";
import type { ArtistDetails } from "../hooks/useArtistDetails";
import type { ArtistDetailsLibrary } from "../hooks/useArtistDetailsLibrary";
import type { LocalArtist } from "../../library/useLibraryArtist";
import { useArtistReleaseShelf } from "../../../hooks/useCatalogColumns";
import { CatalogShelf } from "../../../components/CatalogShelf";
import RouteLink from "../../../components/RouteLink";
import { matchesDiscographyTab } from "../releaseFilters.ts";
import { ArtistReleaseCard } from "./ArtistReleaseCard";
import {
  CollectionSectionHeading,
  collectionSectionView,
} from "../../../components/CollectionSectionHeading";
import { DotLoader } from "../../../components/DotLoader";

function catalogAvailable(
  mbid: string | undefined,
  artist: ArtistDetails,
  loading: boolean,
  owned: boolean,
) {
  return Boolean(
    mbid && (loading || owned || artist["release-groups"]?.length || artist.hasArchive),
  );
}

export function ArtistDetailsReleaseGroups({
  artist,
  mbid,
  local,
  loading,
  artistCoverImage,
  library,
  ownedReleases,
  canAddAlbum,
  owned,
  onChange,
}: {
  artist: ArtistDetails;
  mbid?: string;
  local?: LocalArtist;
  loading: boolean;
  artistCoverImage: string | null | undefined;
  library: ArtistDetailsLibrary;
  ownedReleases: LibraryReleaseGroup[];
  canAddAlbum: boolean;
  owned: boolean;
  onChange: (owned: boolean) => void;
}) {
  const playbackFor = useCatalogPlayback();
  const { isAlbumDownloading } = useActiveDownloads();
  const [releaseGridRef, previewLimit] = useArtistReleaseShelf();
  const releases = artist["release-groups"];
  const hasCatalog = catalogAvailable(mbid, artist, loading, owned);
  const hasLibrary = local ? Boolean(local.albums.length) : ownedReleases.length > 0;
  const view = collectionSectionView(
    owned,
    hasCatalog ? "Albums" : undefined,
    hasLibrary ? "In Library" : undefined,
  );
  const showOwned = view.owned;
  const albums = useMemo(
    () => releases?.filter((release) => matchesDiscographyTab(release, "albums")) ?? [],
    [releases],
  );
  const visible = useMemo(() => {
    if (showOwned) return ownedReleases;
    return getPopularReleaseGroups(albums.length ? albums : (releases ?? []), previewLimit);
  }, [albums, releases, ownedReleases, previewLimit, showOwned]);
  if (view.empty) return null;

  const cards = visible.map((release) => (
    <ArtistReleaseCard
      key={release.id}
      releaseGroup={release}
      artist={{ id: mbid, name: artist.name || "" }}
      playbackFor={playbackFor}
      fallbackCoverUrl={artistCoverImage}
      type={showOwned || !albums.length ? release["primary-type"] : null}
      status={library.getAlbumStatus(release.id)}
      busy={library.requestingAlbum === release.id || isAlbumDownloading(release.id)}
      onDownload={
        canAddAlbum ? () => library.handleRequestAlbum(release.id, release.title ?? "") : null
      }
    />
  ));
  let content: ReactNode = <CatalogShelf ref={releaseGridRef}>{cards}</CatalogShelf>;
  if (showOwned) content = local?.albums ?? <div className="native-library-grid">{cards}</div>;
  else if (loading)
    content = (
      <div className="artist-loading">
        <DotLoader size="xl" label={null} />
      </div>
    );
  return (
    <section className="artist-section">
      <CollectionSectionHeading {...view} onChange={onChange}>
        {!showOwned && mbid ? (
          <RouteLink
            to={`/artist/${mbid}/albums`}
            state={{ artistName: artist.name, inLibrary: hasLibrary }}
            className="section-show-all"
          >
            Show all
          </RouteLink>
        ) : null}
      </CollectionSectionHeading>
      {content}
    </section>
  );
}
