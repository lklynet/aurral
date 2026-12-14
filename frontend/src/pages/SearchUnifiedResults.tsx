import type { ComponentProps } from "react";
import { isBrowseProvider } from "../../../lib/browsePlaylists.ts";
import { DiscoverRail } from "../components/DiscoverRail";
import { FlowPlaylistCard, LibraryPlaylistCard } from "../components/PlaylistCard";
import { useQuery } from "@tanstack/react-query";
import { playlistStatusQueryOptions } from "../queryOptions";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { useSyncedPlaylists } from "./usePlaylistShelf";
import RouteLink from "../components/RouteLink";
import SearchAlbumResults, {
  SearchAlbumCard,
  isSearchAlbum,
  type SearchAlbum,
} from "../components/SearchAlbumResults";
import { SearchArtistCard } from "../components/SearchArtistResults";
import SearchLabelResults from "../components/SearchLabelResults";
import SearchSongList from "../components/SearchSongList";
import SearchTopResult from "../components/SearchTopResult";
import { usePlaylistArtwork } from "../hooks/usePlaylistArtwork.ts";
import { useCatalogPlayback, type CatalogPlayback } from "../hooks/useCatalogPlayback";
import { getArtistRecordId } from "../utils/artistTaste";
import {
  getPlaylistResultDetail,
  getSearchResultKey,
  isSameSearchResult,
  type SearchItem,
  type buildSearchSections,
} from "../utils/searchNavigation";
import type { UnifiedFilter } from "./searchPageUtils";

type Sections = ReturnType<typeof buildSearchSections<SearchItem>>;
type ArtistFeedback = Pick<
  ComponentProps<typeof SearchArtistCard>,
  "onArtistFeedback" | "artistFeedbackLookup"
>;

type SearchUnifiedResultsProps = ArtistFeedback & {
  sections: Sections;
  filter: UnifiedFilter;
  query: string;
  filterPath: (filter: UnifiedFilter) => string;
  canAddAlbum: boolean;
  pendingAlbumIds: Record<string, boolean | undefined>;
  onAlbumAction: (album: SearchAlbum) => void;
};

const HERO_SONGS = 4;
const RAIL_SHOW_ALL_AT = 7;
const UNIFIED_LABELS_LIMIT = 5;

export function hasUnifiedResults(sections: Sections, filter: UnifiedFilter) {
  const albums = sections.albums.filter(isSearchAlbum);
  const singles = sections.singles.filter(isSearchAlbum);
  if (filter === "all") {
    return Boolean(
      sections.top ||
      sections.songs.length ||
      albums.length ||
      singles.length ||
      sections.artists.length ||
      sections.playlists.length ||
      sections.labels.length,
    );
  }
  if (filter === "labels") return false;
  const items = {
    tracks: sections.songs,
    albums,
    singles,
    artists: sections.artists,
    playlists: sections.playlists,
  }[filter];
  return items.length > 0;
}

function SectionHeader({
  id,
  title,
  showAllTo,
}: {
  id: string;
  title: string;
  showAllTo?: string;
}) {
  return (
    <div className="artist-discover-rail__header">
      <h2 id={id} className="artist-section-title--discover">
        {title}
      </h2>
      {showAllTo ? (
        <RouteLink to={showAllTo} className="section-show-all">
          Show all
        </RouteLink>
      ) : null}
    </div>
  );
}

export function PlaylistCards({ playlists, row }: { playlists: SearchItem[]; row?: boolean }) {
  const { artworkUrlFor } = usePlaylistArtwork();
  const playbackFor = useCatalogPlayback();
  const { findSynced } = useSyncedPlaylists();
  const { data: status } = useQuery({
    ...playlistStatusQueryOptions(),
    enabled: playlists.some((playlist) => playlist.source === "library"),
  });
  const localCard = (playlist: SearchItem, item: { id: string; name: string }) => {
    const { id } = item;
    const key = playlist.key ?? id;
    const artworkUrl = playlist.coverUrl || artworkUrlFor(id);
    if (playlist.sourceFlowId) {
      return (
        <FlowPlaylistCard
          row={row}
          key={key}
          flow={status?.flows.find((flow) => flow.id === id) ?? item}
          stats={status?.flowStats[id]}
          playbackFor={playbackFor}
          artworkUrl={artworkUrl}
        />
      );
    }
    const stats = status?.staticPlaylistStats[id];
    return (
      <LibraryPlaylistCard
        row={row}
        key={key}
        playlist={status?.staticPlaylists.find((entry) => entry.id === id) ?? item}
        stats={stats}
        playbackFor={playbackFor}
        artworkUrl={artworkUrl}
        detail={getPlaylistResultDetail(playlist)}
      />
    );
  };
  return playlists.map((playlist) => {
    if (!playlist.id || !playlist.name) return null;
    const id = String(playlist.id);
    const item = { id, name: playlist.name, trackCount: playlist.trackCount ?? undefined };
    const provider = playlist.source;
    if (isBrowseProvider(provider)) {
      const entry = {
        ...item,
        provider,
        artworkUrl: playlist.coverUrl,
        curator: playlist.curator,
      } as const;
      return (
        <BrowsePlaylistCard
          row={row}
          key={playlist.key ?? id}
          playlist={entry}
          playbackFor={playbackFor}
          synced={findSynced(entry)}
        />
      );
    }
    return localCard(playlist, item);
  });
}

function SearchHeroSection({
  top,
  playbackFor,
  songs,
  heroSongs,
  query,
  filterPath,
  albumProps,
  artistFeedback,
}: {
  top: Sections["top"];
  playbackFor: CatalogPlayback;
  songs: SearchItem[];
  heroSongs: SearchItem[];
  query: string;
  filterPath: (filter: UnifiedFilter) => string;
  albumProps: {
    canAddAlbum: boolean;
    pendingAlbumIds: Record<string, boolean | undefined>;
    onAlbumAction: (album: SearchAlbum) => void;
  };
  artistFeedback: ArtistFeedback;
}) {
  if (!top && heroSongs.length === 0) return null;
  return (
    <div className={`search-hero${top && heroSongs.length ? "" : " search-hero--single"}`}>
      {top ? (
        <section className="search-hero__top" aria-labelledby="search-top-heading">
          <SectionHeader id="search-top-heading" title="Top result" />
          <SearchTopResult
            item={top}
            playbackFor={playbackFor}
            query={query}
            {...albumProps}
            {...artistFeedback}
          />
        </section>
      ) : null}
      {heroSongs.length ? (
        <section aria-labelledby="search-songs-heading">
          <SectionHeader
            id="search-songs-heading"
            title="Songs"
            showAllTo={songs.length > HERO_SONGS ? filterPath("tracks") : undefined}
          />
          <SearchSongList songs={heroSongs} label="Songs" query={query} />
        </section>
      ) : null}
    </div>
  );
}

export default function SearchUnifiedResults({
  sections,
  filter,
  query,
  filterPath,
  canAddAlbum,
  pendingAlbumIds,
  onAlbumAction,
  onArtistFeedback,
  artistFeedbackLookup,
}: SearchUnifiedResultsProps) {
  const playbackFor = useCatalogPlayback();
  const albumProps = { canAddAlbum, pendingAlbumIds, onAlbumAction };
  const artistCard = (artist: SearchItem, index: number) => (
    <SearchArtistCard
      key={getArtistRecordId(artist) || `artist-${index}`}
      artist={artist}
      playbackFor={playbackFor}
      isInLibrary={Boolean(artist.inLibrary)}
      onArtistFeedback={onArtistFeedback}
      artistFeedbackLookup={artistFeedbackLookup}
    />
  );

  if (filter === "tracks") {
    return <SearchSongList songs={sections.songs} label="Songs" query={query} />;
  }
  if (filter === "albums" || filter === "singles") {
    return (
      <SearchAlbumResults
        albums={sections[filter].filter(isSearchAlbum)}
        {...albumProps}
        viewMode="grid"
      />
    );
  }
  if (filter === "artists") {
    return <div className="catalog-grid">{sections.artists.map(artistCard)}</div>;
  }
  if (filter === "playlists") {
    return (
      <div className="catalog-grid">
        <PlaylistCards playlists={sections.playlists} />
      </div>
    );
  }
  if (filter === "labels") return null;

  const { top } = sections;
  const notTop = (items: SearchItem[]) =>
    top ? items.filter((item) => !isSameSearchResult(top, item)) : items;
  const songs = notTop(sections.songs);
  const heroSongs = songs.slice(0, HERO_SONGS);
  const rails = [
    { filter: "albums", title: "Albums", items: notTop(sections.albums).filter(isSearchAlbum) },
    {
      filter: "singles",
      title: "Singles and EPs",
      items: notTop(sections.singles).filter(isSearchAlbum),
    },
  ] as const;
  const artists = notTop(sections.artists);
  const showAllTo = (items: unknown[], tab: UnifiedFilter) =>
    items.length >= RAIL_SHOW_ALL_AT ? filterPath(tab) : undefined;

  return (
    <>
      <SearchHeroSection
        top={top}
        playbackFor={playbackFor}
        songs={songs}
        heroSongs={heroSongs}
        query={query}
        filterPath={filterPath}
        albumProps={albumProps}
        artistFeedback={{ onArtistFeedback, artistFeedbackLookup }}
      />

      {rails.map((rail) =>
        rail.items.length ? (
          <DiscoverRail
            key={rail.filter}
            title={rail.title}
            viewAllTo={showAllTo(rail.items, rail.filter)}
          >
            {rail.items.map((album) => (
              <div key={getSearchResultKey(album)} className="artist-discover-shelf-card">
                <SearchAlbumCard
                  playbackFor={playbackFor}
                  album={album}
                  isPending={Boolean(album.id && pendingAlbumIds[album.id])}
                  canAddAlbum={canAddAlbum}
                  onAlbumAction={onAlbumAction}
                />
              </div>
            ))}
          </DiscoverRail>
        ) : null,
      )}

      {artists.length ? (
        <DiscoverRail title="Artists" viewAllTo={showAllTo(artists, "artists")}>
          {artists.map((artist, index) => (
            <div key={getSearchResultKey(artist, index)} className="artist-discover-shelf-card">
              {artistCard(artist, index)}
            </div>
          ))}
        </DiscoverRail>
      ) : null}

      {sections.playlists.length ? (
        <DiscoverRail title="Playlists" viewAllTo={showAllTo(sections.playlists, "playlists")}>
          <PlaylistCards playlists={sections.playlists} />
        </DiscoverRail>
      ) : null}

      {sections.labels.length ? (
        <section aria-labelledby="search-labels-heading">
          <SectionHeader
            id="search-labels-heading"
            title="Labels"
            showAllTo={
              sections.labels.length > UNIFIED_LABELS_LIMIT ? filterPath("labels") : undefined
            }
          />
          <SearchLabelResults labels={sections.labels.slice(0, UNIFIED_LABELS_LIMIT)} />
        </section>
      ) : null}
    </>
  );
}
