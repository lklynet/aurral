import { playlistHighlights } from "../../../lib/browsePlaylists";
import { useQuery } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { ReleaseCoverImage } from "../components/ReleaseCoverImage";
import RouteLink from "../components/RouteLink";
import { DiscoverRail } from "../components/DiscoverRail";
import { ChartAlbumsRail } from "./ChartCards";
import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { ArtistCard } from "../components/ArtistCard";
import { ArrowLeft, Play } from "../components/icons";
import { useLounge } from "../contexts/LoungeContext";
import { useStartRadio } from "../hooks/useQueueTrackActions";
import { normalizeStreamQueueTrack, radioSeedFor } from "../utils/audioQueue";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import { exploreQueryOptions } from "../queryOptions";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import type { discoveryClient } from "../utils/api/clients/discovery";
import { DiscoverPlaylistSection, type BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { explorePath } from "./usePlaylistShelf";
import "./DiscoverPage.css";
import "./Explore.css";

export type ExploreData = NonNullable<
  InferResponseType<typeof discoveryClient.playlists.explore.$get, 200>
>;
type Topic = Pick<ExploreData["genres"][number], "name" | "id"> & { image?: string | null };

export function TopicTiles({ topics, decades = false }: { topics: Topic[]; decades?: boolean }) {
  return (
    <div className={decades ? "explore-tiles explore-tiles--years" : "explore-tiles"}>
      {topics.map(({ id, name, image }) => (
        <RouteLink key={id} to={explorePath(id)} className="explore-tile">
          <span>{name}</span>
          {image && (
            <ReleaseCoverImage
              placeholder={null}
              src={resolveAuthenticatedApiAssetUrl(image)}
              alt=""
              thumbnail
              sizes={decades ? "180px" : "56px"}
            />
          )}
        </RouteLink>
      ))}
    </div>
  );
}

export function Topics({
  title,
  topics,
  decades,
  more,
  label = "Show all",
}: {
  title: string;
  topics: Topic[];
  decades?: boolean;
  more?: string;
  label?: string;
}) {
  if (!topics.length) return null;
  return (
    <section>
      <div className="artist-discover-rail__header">
        <h2 className="artist-section-title--discover">{title}</h2>
        {more && (
          <RouteLink className="section-show-all" to={more}>
            {label}
          </RouteLink>
        )}
      </div>
      <TopicTiles topics={topics} decades={decades} />
    </section>
  );
}

export function ExploreHeading({
  title,
  parent = "Explore",
  to = explorePath(),
}: {
  title: string;
  parent?: string;
  to?: string;
}) {
  return (
    <header className="explore-heading">
      <RouteLink className="section-show-all" to={to}>
        <ArrowLeft aria-hidden="true" />
        {parent}
      </RouteLink>
      <h1 className="page-title">{title}</h1>
    </header>
  );
}

function Shortcut({ name, to, images }: { name: string; to: string; images: (string | null)[] }) {
  const covers = [...new Set(images.filter(Boolean))].slice(0, 3);
  return (
    <RouteLink to={to} className="explore-shortcut">
      <span>{name}</span>
      <div className="explore-shortcut__covers">
        {covers.map((image) => (
          <ReleaseCoverImage
            key={image}
            placeholder={null}
            src={resolveAuthenticatedApiAssetUrl(image)}
            alt=""
            sizes="72px"
          />
        ))}
      </div>
    </RouteLink>
  );
}

export function ExploreShortcuts({ data }: { data?: ExploreData | null }) {
  if (data?.hasEditorialCatalog) {
    return (
      <nav aria-label="Browse music" className="explore-shortcuts explore-shortcuts--rich">
        <Shortcut name="Moods" to={explorePath("moods")} images={data.moods.map((m) => m.image)} />
        <Shortcut
          name="Genres"
          to={explorePath("genres")}
          images={data.genres.map((g) => g.image)}
        />
        <Shortcut
          name="Scenes"
          to={explorePath("scenes")}
          images={data.scenes.map((s) => s.image)}
        />
        <Shortcut
          name="Labels"
          to={explorePath("labels")}
          images={data.labels.map((l) => l.image)}
        />
        <Shortcut
          name="Decades"
          to={explorePath("decades")}
          images={data.decades.map((d) => d.image)}
        />
      </nav>
    );
  }
  return (
    <nav aria-label="Browse music" className="explore-shortcuts">
      <Shortcut
        name="Playlists"
        to="/discover/playlists"
        images={data ? playlistHighlights(data.sections, data.forYou).map((p) => p.artworkUrl) : []}
      />
      <Shortcut
        name="Genres"
        to={explorePath("genres")}
        images={data?.genres.map((g) => g.image) ?? []}
      />
      <Shortcut
        name="Decades"
        to={explorePath("decades")}
        images={data?.decades.map((d) => d.image) ?? []}
      />
    </nav>
  );
}

export function EditorialRail({
  data,
  id,
  exclude = [],
  category,
}: {
  data: ExploreData;
  id: string;
  exclude?: BrowseShelfPlaylist[];
  category?: string;
}) {
  const row = data.sections.find((s) => s.id === id);
  if (!row) return null;
  const more = category ? explorePath(category, id) : "?section=" + encodeURIComponent(id);
  const entries = row.playlists.filter(
    (p) => !exclude.some((x) => x.id === p.id && x.provider === p.provider),
  );
  return (
    <DiscoverPlaylistSection
      title={row.name}
      playlists={entries}
      viewAllTo={row.total > entries.length ? more : undefined}
    />
  );
}

export function ChannelAlbums({ data }: { data: ExploreData }) {
  const albums = [...new Map(data.music.map((entry) => [entry.albumId, entry])).values()];
  return (
    <ChartAlbumsRail
      title="Albums to explore"
      albums={albums.map(({ albumId, albumTitle, artistId, artistName, cover }) => ({
        key: albumId,
        name: albumTitle,
        mbid: albumId,
        artistMbid: artistId,
        artistName,
        artworkUrl: resolveAuthenticatedApiAssetUrl(cover),
      }))}
    />
  );
}

export function ChannelArtists({ data }: { data: ExploreData }) {
  const playbackFor = useCatalogPlayback();
  const { lookup, submitFeedback } = useArtistTasteFeedback();
  const artists = data.music.map(({ artistId, artistName, image, cover }) => ({
    id: artistId,
    name: artistName,
    image: resolveAuthenticatedApiAssetUrl(image ?? cover),
  }));
  const inLibrary = useArtistLibraryLookup(artists);
  if (!artists.length) return null;
  return (
    <DiscoverRail title="Artists to know">
      {artists.map((artist) => (
        <ArtistCard
          key={artist.id}
          artist={artist}
          playbackFor={playbackFor}
          isInLibrary={inLibrary(artist)}
          artistFeedbackLookup={lookup}
          onFeedback={submitFeedback}
        />
      ))}
    </DiscoverRail>
  );
}

export function SongPicks({ data }: { data: ExploreData }) {
  const { hasFeature } = useAuth();
  const { role } = useLounge();
  const startRadio = useStartRadio();
  if (!hasFeature("discoverSongRadio") || role === "listener" || !data.songs.length) return null;
  return (
    <section>
      <h2 className="artist-section-title--discover">Start with a song</h2>
      <div className="explore-songs">
        {data.songs.map(({ track, image }) => (
          <button
            className="btn btn-secondary"
            key={track.libraryTrackId}
            type="button"
            aria-label={`Start radio with ${track.title} by ${track.artist}`}
            onClick={() => {
              const first = normalizeStreamQueueTrack(track);
              void startRadio(radioSeedFor([first]), { label: track.title, first });
            }}
          >
            <ReleaseCoverImage
              placeholder={null}
              src={resolveAuthenticatedApiAssetUrl(image)}
              alt=""
              thumbnail
              sizes="48px"
            />
            <span>
              <strong>{track.title}</strong>
              <small>{track.artist}</small>
            </span>
            <Play aria-hidden="true" />
          </button>
        ))}
      </div>
    </section>
  );
}

export function RelatedPlaylists({ id }: { id: string }) {
  const { user } = useAuth();
  const category = "playlist-" + id;
  const { data } = useQuery(exploreQueryOptions(user?.id, category));
  if (!data) return null;
  const era = data.decades.find((d) => d.year === data.decade);
  return (
    <div className="discover-home explore-related">
      {data.sections.map((s) => (
        <EditorialRail key={s.id} data={data} id={s.id} category={category} />
      ))}
      <Topics
        title="Keep exploring"
        topics={era ? [era, ...data.genres] : data.genres}
        more={explorePath()}
        label="Explore"
      />
    </div>
  );
}
