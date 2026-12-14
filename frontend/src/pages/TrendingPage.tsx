import { TrackDownloadStatus } from "../components/TrackDownloadStatus";
import { useMemo } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ArrowDown, ArrowUp, Music } from "../components/icons";
import { ReleaseCoverImage } from "../components/ReleaseCoverImage";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import { DiscoverRail } from "../components/DiscoverRail";
import RouteLink from "../components/RouteLink";
import { Select, type SelectOption } from "../components/Select";
import { SkeletonRail, SkeletonStatus } from "../components/Skeletons";
import Tooltip from "../components/Tooltip";
import { useAuth } from "../contexts/AuthContext";
import { useToast } from "../contexts/ToastContext";
import { useAudioQueue } from "../contexts/audioQueueContext.ts";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { PlaylistSyncAction } from "./PlaylistSync";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { queryClient } from "../queryClient.ts";
import { trendingChartsQueryOptions } from "../queryOptions.ts";
import { discoveryClient } from "../utils/api/clients/discovery.ts";
import { normalizePlaylistQueueTrack } from "../utils/audioQueue.ts";
import { browsePlaylistPath } from "../navigation/playlistPaths.ts";
import { CollectionPlayButtons } from "../components/CollectionHeader";
import { mapPreviewTracks } from "./deezerPreviewTracks.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { TrendingArtistsRail } from "./TrendingArtistsRail";
import { TrackList, type TrackListRow } from "../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../components/TrackActions";
import { useTrackFavorites } from "../hooks/useTrackFavorites";
import { MusicItemMenu } from "../components/MusicItemMenu";
import { formatDuration } from "./library/libraryShared";
import { MusicCard } from "../components/MusicCard";
import { ChartAlbumsRail } from "./ChartCards";
import "./TrendingPage.css";
import StatePanel from "../components/StatePanel";
import {
  TRENDING_REGION_CHOICES,
  WORLDWIDE_REGION,
  type TrendingRegionChoice,
} from "../../../lib/trendingRegions.ts";

type TrendingCharts = InferResponseType<typeof discoveryClient.trending.$get, 200>;
type Songs = NonNullable<TrendingCharts["songs"]>;
type Spotlight = NonNullable<Songs["spotlight"]>;

const SONG_GRID_END = 10;

const SPARK_WIDTH = 220;
const SPARK_HEIGHT = 56;
const SPARK_PAD = 6;

const regionNames = new Intl.DisplayNames(undefined, { type: "region" });

const regionName = (region: string | null) => {
  if (!region) return null;
  if (region === WORLDWIDE_REGION) return "Worldwide";
  try {
    return regionNames.of(region) ?? region;
  } catch {
    return region;
  }
};

const REGION_OPTIONS: SelectOption<TrendingRegionChoice>[] = [
  { value: "auto", label: "Automatic" },
  { value: WORLDWIDE_REGION, label: "Worldwide" },
  ...TRENDING_REGION_CHOICES.filter((choice) => choice !== "auto" && choice !== WORLDWIDE_REGION)
    .map((value) => ({ value, label: regionName(value) ?? value }))
    .sort((left, right) => left.label.localeCompare(right.label)),
];

function Movement({ value }: { value: Songs["items"][number]["movement"] }) {
  if (value === "new") return <span className="trending-movement is-new">New</span>;
  if (!value) return <span className="trending-movement" />;
  const Icon = value > 0 ? ArrowUp : ArrowDown;
  const label = `${value > 0 ? "Up" : "Down"} ${Math.abs(value)}`;
  return (
    <span className={`trending-movement${value > 0 ? " is-up" : ""}`} aria-label={label}>
      <Icon aria-hidden="true" />
      {Math.abs(value)}
    </span>
  );
}

function RankSparkline({ ranks }: { ranks: Spotlight["ranks"] }) {
  const lowest = Math.max(10, ...ranks.map((rank) => rank ?? 0));
  const x = (index: number) =>
    SPARK_PAD + ((SPARK_WIDTH - SPARK_PAD * 2) * index) / (ranks.length - 1);
  const y = (rank: number) =>
    SPARK_PAD + ((SPARK_HEIGHT - SPARK_PAD * 2) * (rank - 1)) / (lowest - 1);
  const path = ranks
    .map((rank, index) => {
      if (rank === null) return "";
      const command = index > 0 && ranks[index - 1] !== null ? "L" : "M";
      return `${command}${x(index).toFixed(1)},${y(rank).toFixed(1)}`;
    })
    .join(" ");
  const lastIndex = ranks.findLastIndex((rank) => rank !== null);
  const last = ranks[lastIndex];
  const charted = ranks.filter((rank) => rank !== null).length;
  return (
    <svg
      className="trending-spark"
      viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
      role="img"
      aria-label={`Charted ${charted} of the last ${ranks.length} days`}
    >
      <line
        className="trending-spark__grid"
        x1={SPARK_PAD}
        x2={SPARK_WIDTH - SPARK_PAD}
        y1={SPARK_PAD}
        y2={SPARK_PAD}
      />
      <path className="trending-spark__line" d={path} />
      {ranks.map((rank, index) =>
        rank === null ? null : (
          <circle key={index} className="trending-spark__hit" cx={x(index)} cy={y(rank)} r={8}>
            <title>{`${ranks.length - 1 - index === 0 ? "Today" : `${ranks.length - 1 - index}d ago`}: No. ${rank}`}</title>
          </circle>
        ),
      )}
      {last ? (
        <circle className="trending-spark__dot" cx={x(lastIndex)} cy={y(last)} r={4} />
      ) : null}
    </svg>
  );
}

function GenreBars({ share }: { share: TrendingCharts["genreShare"] }) {
  if (!share?.genres.length) return null;
  const top = share.genres[0]?.count || 1;
  return (
    <section className="trending-genres" aria-labelledby="trending-genres-title">
      <div className="artist-discover-rail__header">
        <h2 id="trending-genres-title" className="artist-section-title--discover">
          Genres in the top {share.total} albums
        </h2>
      </div>
      <ul className="trending-genres__list">
        {share.genres.map((genre) => (
          <li key={genre.name} className="trending-genres__row">
            <span className="trending-genres__name">{genre.name}</span>
            <Tooltip content={`${genre.count} of ${share.total} albums`} placement="top">
              <span className="trending-genres__track" tabIndex={0}>
                <span
                  className="trending-genres__bar"
                  style={{ width: `${Math.max(2, (100 * genre.count) / top)}%` }}
                />
              </span>
            </Tooltip>
            <span className="trending-genres__count">{genre.count}</span>
          </li>
        ))}
      </ul>
      {share.other > 0 ? (
        <p className="trending-genres__other">Other genres: {share.other}</p>
      ) : null}
    </section>
  );
}

function TrendingSkeleton() {
  return (
    <SkeletonStatus label="Loading charts">
      <SkeletonRail kind="album" />
      <SkeletonRail kind="album" />
      <SkeletonRail kind="artist" />
    </SkeletonStatus>
  );
}

type PreviewTracks = ReturnType<typeof mapPreviewTracks>;

function queueSong(track: PreviewTracks[number]) {
  return track.streamUrl ? normalizePlaylistQueueTrack(track) : null;
}

function TrendingSpotlightSection({
  lead,
  leadTrack,
  leadArtwork,
  leadPlaying,
  spotlight,
  favorite,
  menu,
  onPlayLead,
}: {
  lead: Songs["items"][number];
  leadTrack: PreviewTracks[number];
  leadArtwork: string | null | undefined;
  leadPlaying: boolean;
  spotlight: Spotlight | null;
  favorite: TrackListRow["favorite"];
  menu: ReturnType<ReturnType<typeof useSongMenu>>;
  onPlayLead: () => void;
}) {
  const leadAlbumPath = resolveAlbumPath({
    artistName: lead.artistName,
    albumName: lead.albumName,
    deezerAlbumId: lead.deezerAlbumId,
    trackName: lead.trackName,
  });
  const leadArtistPath = resolveArtistPath({ name: lead.artistName });
  const showAlbum = Boolean(lead.albumName && lead.albumName !== lead.trackName);

  return (
    <section className="trending-spotlight" aria-label="No. 1 song">
      <ReleaseCoverImage
        src={leadArtwork}
        alt=""
        className="trending-spotlight__cover"
        loading="eager"
        placeholder={
          <span className="trending-spotlight__cover trending-cover-placeholder">
            <Music aria-hidden="true" />
          </span>
        }
      />
      <div className="trending-spotlight__main">
        <h2 className="trending-spotlight__title">{lead.trackName}</h2>
        <p className="trending-spotlight__by">
          No. 1 ·{" "}
          {leadArtistPath ? (
            <RouteLink to={leadArtistPath}>{lead.artistName}</RouteLink>
          ) : (
            lead.artistName
          )}
          {showAlbum ? (
            <>
              {" · "}
              {leadAlbumPath ? (
                <RouteLink to={leadAlbumPath}>{lead.albumName}</RouteLink>
              ) : (
                lead.albumName
              )}
            </>
          ) : null}
          <TrackDownloadStatus status={menu.downloadStatus} />
        </p>
        <div className="trending-spotlight__actions">
          <CollectionPlayButtons
            label={lead.trackName}
            previewOnly={leadTrack.isPreview}
            isPlaying={leadPlaying}
            onPlay={onPlayLead}
            disabled={!leadTrack.streamUrl}
          />
          <MusicItemMenu label={lead.trackName} favorite={favorite} {...menu.menu} />
        </div>
      </div>
      {spotlight ? (
        <div className="trending-spotlight__trend">
          <p className="trending-spotlight__stat">
            {spotlight.daysAtTop} {spotlight.daysAtTop === 1 ? "day" : "days"}
            <span>at No. 1</span>
          </p>
          <RankSparkline ranks={spotlight.ranks} />
          <p className="trending-spotlight__caption">Rank, last 14 days</p>
        </div>
      ) : null}
    </section>
  );
}

function TrendingTopSongsSection({
  songs,
  tracks,
  currentId,
  isTrackPlaying,
  onPlayFrom,
  favoriteFor,
  menuFor,
}: {
  songs: Songs;
  tracks: PreviewTracks;
  currentId: string;
  isTrackPlaying: (index: number) => boolean;
  onPlayFrom: (index: number) => void;
  favoriteFor: ReturnType<typeof useTrackFavorites>;
  menuFor: ReturnType<typeof useSongMenu>;
}) {
  const selectSongs = useSongSelectionMenu();
  if (songs.items.length <= 1) return null;
  const picks = songs.items.slice(1, SONG_GRID_END).flatMap((song, offset) => {
    const index = offset + 1;
    const track = tracks[index];
    return track ? [{ song, track, index }] : [];
  });
  return (
    <section className="trending-section" aria-labelledby="trending-songs-title">
      <div className="artist-discover-rail__header">
        <h2 id="trending-songs-title" className="artist-section-title--discover">
          Top songs
        </h2>
        <div className="artist-discover-rail__actions">
          <PlaylistSyncAction
            key={songs.playlistId}
            provider="deezer"
            playlistId={songs.playlistId}
            playlist={{
              name: songs.playlistName,
              tracks: songs.items,
            }}
          />
          <RouteLink
            to={browsePlaylistPath("deezer", songs.playlistId)}
            className="section-show-all"
          >
            Show all {songs.items.length}
          </RouteLink>
        </div>
      </div>
      <div className="trending-songs">
        <TrackList
          variant="compact"
          label="Top songs"
          rows={picks.map(({ song, track, index }) => ({
            key: song.key,
            number: song.position,
            title: song.trackName,
            subtitle: song.artistName,
            cover: { src: track.artworkUrl, label: track.albumName || track.trackName },
            previewOnly: track.isPreview,
            time: formatDuration(track.durationMs),
            active: currentId === track.id,
            playing: isTrackPlaying(index),
            onPlay: track.streamUrl ? () => onPlayFrom(index) : null,
            trailing: <Movement value={song.movement} />,
            favorite: favoriteFor({
              libraryTrackId: track.libraryTrackId,
              title: track.trackName,
            }),
            ...menuFor(track, queueSong(track)),
          }))}
          selectionMenu={selectSongs(
            picks.map(({ song, track }) => ({
              key: song.key,
              song: track,
              queueTrack: queueSong(track),
            })),
          )}
        />
      </div>
    </section>
  );
}

function TrendingGenreChartsRail({ genres }: { genres: TrendingCharts["genres"] }) {
  if (!genres.length) return null;
  return (
    <DiscoverRail title="Charts by genre">
      {genres.map((genre) => (
        <MusicCard
          key={genre.id}
          kind="playlist"
          name={`Top ${genre.name}`}
          link={{ to: `/discover/trending/genres/${genre.id}` }}
          detail={genre.artists.length > 0 ? `${genre.artists.join(", ")} and more` : null}
          artwork={
            <div className="trending-genre-card__cover">
              {genre.covers.map((cover) => (
                <ReleaseCoverImage
                  placeholder={<span />}
                  key={cover}
                  src={cover}
                  alt=""
                  loading="lazy"
                />
              ))}
            </div>
          }
        />
      ))}
    </DiscoverRail>
  );
}

function TrendingHeader({
  data,
  pendingRegion,
  onSelectRegion,
}: {
  data: TrendingCharts | undefined;
  pendingRegion?: TrendingRegionChoice;
  onSelectRegion?: (choice: TrendingRegionChoice) => void;
}) {
  const region = regionName(data?.region ?? null);
  const pendingLabel = REGION_OPTIONS.find((option) => option.value === pendingRegion)?.label;
  return (
    <header className="trending-page__header">
      <h1 className="page-title">Trending</h1>
      {onSelectRegion ? (
        <Select
          className="trending-page__region"
          aria-label="Chart country"
          value={data?.regionChoice ?? "auto"}
          options={REGION_OPTIONS}
          triggerLabel={pendingLabel ?? region ?? "Automatic"}
          disabled={Boolean(pendingRegion)}
          onChange={onSelectRegion}
          searchable
        />
      ) : (
        region && <span className="trending-page__region">{region}</span>
      )}
    </header>
  );
}

function TrendingUnavailableState({
  error,
  isFetching,
  onRetry,
}: {
  error: Error | null;
  isFetching: boolean;
  onRetry: () => void;
}) {
  return (
    <StatePanel
      role={error ? "alert" : "status"}
      title={error ? "Charts didn’t load" : "Charts are on the way"}
      message={
        error
          ? getApiErrorMessage(error, "Aurral couldn't load the charts. Try again.")
          : "Aurral fetches the charts from Deezer and Apple Music a few minutes after it starts."
      }
      onRetry={onRetry}
      retrying={isFetching}
    />
  );
}

function TrendingChartsBody({
  data,
  error,
  isPending,
  isFetching,
  songs,
  tracks,
  leadArtwork,
  currentId,
  isTrackPlaying,
  playFrom,
  onRetry,
}: {
  data: TrendingCharts | undefined;
  error: Error | null;
  isPending: boolean;
  isFetching: boolean;
  songs: Songs | null;
  tracks: PreviewTracks;
  leadArtwork: string | null | undefined;
  currentId: string;
  isTrackPlaying: (index: number) => boolean;
  playFrom: (index: number) => void;
  onRetry: () => void;
}) {
  const favoriteFor = useTrackFavorites(tracks.slice(0, SONG_GRID_END));
  const menuFor = useSongMenu();
  if (isPending) return <TrendingSkeleton />;
  if (error || !data || !hasAnyTrendingCharts(data)) {
    return <TrendingUnavailableState error={error} isFetching={isFetching} onRetry={onRetry} />;
  }
  const lead = songs?.items.at(0);
  const leadTrack = tracks.at(0);

  return (
    <>
      {songs && lead && leadTrack ? (
        <TrendingSpotlightSection
          lead={lead}
          leadTrack={leadTrack}
          leadArtwork={leadArtwork}
          leadPlaying={isTrackPlaying(0)}
          spotlight={songs.spotlight}
          favorite={favoriteFor({
            libraryTrackId: leadTrack.libraryTrackId,
            title: leadTrack.trackName,
          })}
          menu={menuFor(leadTrack, queueSong(leadTrack))}
          onPlayLead={() => playFrom(0)}
        />
      ) : null}
      {songs ? (
        <TrendingTopSongsSection
          songs={songs}
          tracks={tracks}
          currentId={currentId}
          isTrackPlaying={isTrackPlaying}
          onPlayFrom={playFrom}
          favoriteFor={favoriteFor}
          menuFor={menuFor}
        />
      ) : null}
      {data.albums ? <ChartAlbumsRail albums={data.albums} /> : null}
      {data.artists ? <TrendingArtistsRail title="Top artists" artists={data.artists} /> : null}
      <TrendingGenreChartsRail genres={data.genres} />
      <GenreBars share={data.genreShare} />
    </>
  );
}

function useTrendingPlayback(songs: Songs | null) {
  const { playQueue, togglePlayPause, currentTrack, isPlaying, matchesSource } = useAudioQueue();
  const tracks = useMemo(
    () => mapPreviewTracks(songs?.items, songs?.playlistId ?? "trending"),
    [songs],
  );
  const playbackSource = useMemo(
    () => ({
      type: "trending-songs",
      id: songs?.playlistId ?? "trending",
      label: songs?.playlistName ?? "Top songs",
      recordHistory: true,
    }),
    [songs?.playlistId, songs?.playlistName],
  );
  const queueTracks = useMemo(
    () =>
      tracks.filter((track) => track.streamUrl).map((track) => normalizePlaylistQueueTrack(track)),
    [tracks],
  );
  const currentId = matchesSource(playbackSource) ? String(currentTrack?.id ?? "") : "";
  const isTrackPlaying = (index: number) => currentId === tracks[index]?.id && isPlaying;
  const playFrom = (index: number) => {
    const track = tracks[index];
    if (!track?.streamUrl) return;
    if (currentId === track.id) {
      togglePlayPause();
      return;
    }
    playQueue(queueTracks, { startTrackId: track.id, source: playbackSource });
  };
  return { tracks, currentId, isTrackPlaying, playFrom };
}

function resolveLeadArtwork(songs: Songs | null) {
  const lead = songs?.items.at(0);
  return lead?.largeArtworkUrl || lead?.artworkUrl;
}

function hasAnyTrendingCharts(data: TrendingCharts) {
  return Boolean(data.songs || data.albums || data.artists || data.genres.length > 0);
}

export default function TrendingPage() {
  useDocumentTitle("Trending");
  const { user } = useAuth();
  const { showError } = useToast();
  const chartsQuery = trendingChartsQueryOptions(user?.id);
  const { data, error, isPending, isFetching, refetch } = useQuery(chartsQuery);
  const regionMutation = useMutation({
    mutationFn: (region: TrendingRegionChoice) =>
      parseResponse(discoveryClient.trending.region.$put({ json: { region } })),
    onSuccess: (charts) => queryClient.setQueryData(chartsQuery.queryKey, charts),
    onError: (err) => {
      showError(getApiErrorMessage(err, "Couldn't change the chart country. Try again."));
      void refetch();
    },
  });

  const songs = data?.songs ?? null;
  const leadArtwork = resolveLeadArtwork(songs);
  const tint = useCollectionTint(leadArtwork);
  const { tracks, currentId, isTrackPlaying, playFrom } = useTrendingPlayback(songs);
  return (
    <div className="trending-page" style={tint ? { "--collection-tint": tint } : undefined}>
      <TrendingHeader
        data={data}
        pendingRegion={regionMutation.isPending ? regionMutation.variables : undefined}
        onSelectRegion={user?.role === "admin" ? regionMutation.mutate : undefined}
      />
      <TrendingChartsBody
        data={data}
        error={error}
        isPending={isPending}
        isFetching={isFetching}
        songs={songs}
        tracks={tracks}
        leadArtwork={leadArtwork}
        currentId={currentId}
        isTrackPlaying={isTrackPlaying}
        playFrom={playFrom}
        onRetry={() => void refetch()}
      />
    </div>
  );
}
