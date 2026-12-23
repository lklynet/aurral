import { GUEST } from "../utils/server.ts";
import { favoriteActionLabel } from "./FavoriteButton";
import { useMemo, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Link } from "react-router";
import PlayerSubtitle from "./PlayerSubtitle";
import { skipToken, useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import ArtworkImage from "./ArtworkImage";
import { usePlayerContextMenu } from "./PlayerContextMenu";
import PlayerOriginLink from "./PlayerOriginLink";
import TooltipButton from "./TooltipButton";
import { Heart, Music, Play, Radio, Share } from "./icons";
import { useAudioQueue, useAudioQueueActions } from "../contexts/audioQueueContext";
import { usePlayerFavorite } from "../hooks/useTrackFavorites";
import { useStartRadio } from "../hooks/useQueueTrackActions";
import { useLibraryShareAction, useShareAction } from "../hooks/useShareAction";
import { useTrackLyrics } from "./PlayerLyrics";
import { radioSeedFor, type QueueEntry } from "../utils/audioQueue";
import { artistsClient } from "../utils/api/clients/artists";
import {
  extractYoutubeChannelId,
  getArtistCover,
  getArtistVideos,
} from "../utils/api/endpoints/artists";
import { queryKeys } from "../queryClient";
import { resolveArtistPath } from "../navigation/resolveLinks";
import { useArtistVideos } from "../pages/ArtistDetails/artistVideosSetting";
import { buildArtistTags, getCoverImage } from "../pages/ArtistDetails/utils";
import { UUID_REGEX } from "../../../lib/uuid.ts";
import type { PlayerPanelView } from "./PlayerRailShell";

const LYRICS_PREVIEW_COUNT = 3;
const ARTIST_TAG_LIMIT = 3;
const BIO_TOGGLE_LENGTH = 160;

function resolveTrackArtistPath(track: QueueEntry) {
  const libraryArtistId = String(track.libraryArtistId ?? "").trim();
  if (libraryArtistId) return `/library/artist/${encodeURIComponent(libraryArtistId)}`;
  const artistMbid = String(track.artistMbid ?? "").trim();
  if (artistMbid) return `/artist/${encodeURIComponent(artistMbid)}`;
  return resolveArtistPath({ name: track.artist }) ?? "";
}

function lyricStateClass(synced: boolean, index: number, active: number) {
  if (!synced) return "";
  if (index === active) return " is-active";
  if (active >= 0 && index === active + 1) return " is-next";
  return "";
}

function NowPlayingArtwork({
  src,
  onContextMenu,
}: {
  src?: string | null;
  onContextMenu?: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return (
    <PlayerOriginLink className="player-now__art" cover onContextMenu={onContextMenu}>
      {src && src !== failedSrc ? (
        <ArtworkImage
          src={src}
          sizes="340px"
          alt=""
          decoding="async"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <span className="player-now__art-fallback" aria-hidden="true">
          <Music />
        </span>
      )}
    </PlayerOriginLink>
  );
}

function TrackHero({
  track,
  artistLabel,
  artistPath,
  onStartRadio,
  onShareTrack,
  onCoverContextMenu,
  onTrackContextMenu,
  onArtistContextMenu,
}: {
  track: QueueEntry;
  artistLabel: string;
  artistPath: string;
  onStartRadio: () => void;
  onShareTrack: () => void;
  onCoverContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onTrackContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
  onArtistContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  const favorite = usePlayerFavorite(track);
  const canShareTrack = Boolean(track.title && artistLabel);

  return (
    <div className="player-now__hero">
      <NowPlayingArtwork src={track.artwork} onContextMenu={onCoverContextMenu} />
      <div className="player-now__track-row">
        <div className="player-now__track-meta">
          <h2 className="player-now__track-title" onContextMenu={onTrackContextMenu}>
            <PlayerOriginLink className="global-player__link">
              {track.title || "Track"}
            </PlayerOriginLink>
          </h2>
          <PlayerSubtitle
            className="player-now__track-artist"
            isPreview={track.isPreview}
            artistLabel={artistLabel}
            artistPath={artistPath}
            onArtistContextMenu={onArtistContextMenu}
          />
        </div>
        <div className="player-now__track-icons">
          {favorite ? (
            <TooltipButton
              label={favoriteActionLabel(favorite.active)}
              className={`btn btn-ghost btn-icon btn-xs player-now__like${favorite.active ? " is-active" : ""}`}
              onClick={() => void favorite.onToggle()}
              disabled={favorite.pending}
              aria-pressed={favorite.active}
            >
              <Heart
                className="artist-icon-sm"
                fill={favorite.active ? "currentColor" : "none"}
                aria-hidden="true"
              />
            </TooltipButton>
          ) : null}
          {!track.isPreview ? (
            <TooltipButton
              label="Start radio"
              className="btn btn-ghost btn-icon btn-xs"
              onClick={onStartRadio}
            >
              <Radio className="artist-icon-sm" aria-hidden="true" />
            </TooltipButton>
          ) : null}
          {canShareTrack ? (
            <TooltipButton
              label="Share"
              className="btn btn-ghost btn-icon btn-xs"
              onClick={onShareTrack}
            >
              <Share className="artist-icon-sm" aria-hidden="true" />
            </TooltipButton>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function LyricsPreviewCard({ track, onExpand }: { track: QueueEntry; onExpand: () => void }) {
  const { seek } = useAudioQueueActions();
  const { lines, synced, active } = useTrackLyrics(track);

  const preview = useMemo(() => {
    if (!lines.length) return [];
    const maxStart = Math.max(0, lines.length - LYRICS_PREVIEW_COUNT);
    const start = synced && active >= 0 ? Math.min(active, maxStart) : 0;
    return lines.slice(start, start + LYRICS_PREVIEW_COUNT).map((line, offset) => ({
      line,
      index: start + offset,
    }));
  }, [lines, synced, active]);

  if (!preview.length) return null;

  return (
    <section className="player-now__card" aria-label="Lyrics preview">
      <div className="player-now__card-head">
        <h3 className="player-now__card-title">Lyrics preview</h3>
        <button type="button" className="player-now__card-link" onClick={onExpand}>
          Expand
        </button>
      </div>
      <ol className={`player-now__lyrics${synced ? " is-synced" : ""}`}>
        {preview.map(({ line, index }) => {
          const stateClass = lyricStateClass(synced, index, active);
          const startMs = line.start;
          return (
            <li key={`${index}-${startMs ?? 0}`}>
              {synced && typeof startMs === "number" ? (
                <button
                  type="button"
                  className={`player-now__lyric-line${stateClass}`}
                  onClick={() => seek(startMs / 1000)}
                >
                  {line.value}
                </button>
              ) : (
                <span className={`player-now__lyric-line${stateClass}`}>{line.value}</span>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function AboutArtistBio({ bio }: { bio: string }) {
  const [expanded, setExpanded] = useState(false);
  if (!bio) return null;
  return (
    <div>
      <p className={`player-now__bio${expanded ? " is-expanded" : ""}`}>{bio}</p>
      {bio.length > BIO_TOGGLE_LENGTH ? (
        <button
          type="button"
          className="player-now__bio-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
    </div>
  );
}

function AboutArtistTags({ tags }: { tags: { key: string; name: string }[] }) {
  if (!tags.length) return null;
  return (
    <div className="player-now__tags">
      {tags.map((tag) => (
        <Link
          key={tag.key}
          to={`/search?q=${encodeURIComponent(`#${tag.name}`)}&type=tag`}
          className="player-now__tag"
        >
          {tag.name}
        </Link>
      ))}
    </div>
  );
}

function AboutArtistCard({
  artistName,
  artistPath,
  artistImage,
  bio,
  tags,
  onStartRadio,
  onArtistContextMenu,
}: {
  artistName: string;
  artistPath: string;
  artistImage: string | null;
  bio: string;
  tags: { key: string; name: string }[];
  onStartRadio: () => void;
  onArtistContextMenu: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  const [failedBanner, setFailedBanner] = useState<string | null>(null);
  const bannerSrc = artistImage && artistImage !== failedBanner ? artistImage : null;

  if (!artistName && !bio && !bannerSrc) return null;

  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest(".player-now__tag, button")) return;
    onArtistContextMenu(event);
  };

  return (
    <section
      className="player-now__card player-now__card--flush"
      aria-label="About the artist"
      onContextMenu={handleContextMenu}
    >
      {bannerSrc ? (
        <div className="player-now__artist-banner">
          <ArtworkImage
            src={bannerSrc}
            sizes="340px"
            alt=""
            decoding="async"
            onError={() => setFailedBanner(bannerSrc)}
          />
          <div className="player-now__artist-scrim">
            <h3 className="player-now__artist-name">{artistName}</h3>
          </div>
        </div>
      ) : null}
      <div className="player-now__card-pad">
        {!bannerSrc && artistName ? (
          <h3 className="player-now__artist-name">{artistName}</h3>
        ) : null}
        <AboutArtistTags tags={tags} />
        <AboutArtistBio bio={bio} />
        <div className="player-now__actions">
          {artistPath ? (
            <Link to={artistPath} className="btn btn-secondary player-now__action">
              Artist page
            </Link>
          ) : null}
          {!GUEST && (
            <button
              type="button"
              className="btn btn-secondary player-now__action"
              onClick={onStartRadio}
            >
              <Radio aria-hidden="true" />
              <span>Start radio</span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

function RelatedVideosCard({
  mbid,
  artistName,
  trackTitle,
  channelId,
}: {
  mbid: string;
  artistName: string;
  trackTitle: string;
  channelId?: string;
}) {
  const { isPlaying } = useAudioQueue();
  const { togglePlayPause } = useAudioQueueActions();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);

  const videosQuery = useQuery({
    queryKey: ["artists", "videos", mbid, artistName, trackTitle, channelId ?? ""],
    queryFn: ({ signal }) =>
      getArtistVideos(mbid, artistName, { trackTitle, channelId, limit: 3, signal }),
    enabled: Boolean(artistName.trim()),
    staleTime: 30 * 60_000,
  });

  const videos = videosQuery.data?.videos ?? [];
  const featured = videos.find((video) => video.videoId === selectedId) ?? videos[0];
  if (!featured) return null;

  const others = videos.filter((video) => video.videoId !== featured.videoId);

  const startVideo = (videoId: string) => {
    setSelectedId(videoId);
    setPlayingId(videoId);
    if (isPlaying) togglePlayPause();
  };

  return (
    <section className="player-now__card" aria-label="Related music videos">
      <div className="player-now__card-head">
        <h3 className="player-now__card-title">Related music videos</h3>
      </div>
      <div className="player-now__video-featured">
        <div className="player-now__video-frame">
          {playingId === featured.videoId ? (
            <iframe
              src={`${featured.embedUrl}?rel=0&autoplay=1`}
              title={`${artistName} - ${featured.trackTitle}`}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
            />
          ) : (
            <button
              type="button"
              className="player-now__video-poster"
              onClick={() => startVideo(featured.videoId)}
              aria-label={`Play ${featured.trackTitle} video`}
            >
              <img
                src={`https://i.ytimg.com/vi/${featured.videoId}/hqdefault.jpg`}
                alt=""
                loading="lazy"
                decoding="async"
              />
              <span className="player-now__video-play" aria-hidden="true">
                <Play />
              </span>
            </button>
          )}
        </div>
        <div className="player-now__video-meta">
          <span className="player-now__video-title">{featured.trackTitle}</span>
          <span className="player-now__video-artist">{artistName}</span>
        </div>
      </div>
      {others.length > 0 ? (
        <div className="player-now__video-list">
          {others.map((video) => (
            <button
              key={video.videoId}
              type="button"
              className="player-now__video-row"
              onClick={() => startVideo(video.videoId)}
            >
              <span className="player-now__video-row-thumb" aria-hidden="true">
                <img
                  src={`https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`}
                  alt=""
                  loading="lazy"
                  decoding="async"
                />
              </span>
              <span className="player-now__video-meta">
                <span className="player-now__video-title">{video.trackTitle}</span>
                <span className="player-now__video-artist">{artistName}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function fetchArtistCoreDetails(mbid: string, artistName: string, signal: AbortSignal) {
  return parseResponse(
    artistsClient[":mbid"].$get(
      {
        param: { mbid: encodeURIComponent(mbid) },
        query: { artistName: artistName || undefined, mode: "core" },
      },
      { init: { signal } },
    ),
  );
}

function extractArtistBio(bio: unknown) {
  return typeof bio === "string" ? bio.trim() : "";
}

function resolveArtistName(artistLabel: string, fallbackName?: string | null) {
  return artistLabel || fallbackName || "";
}

function resolveArtistImage(
  inlineImage: string | null | undefined,
  coverData?: { images?: readonly { image: string | null; front?: boolean }[] | null },
) {
  return inlineImage || getCoverImage(coverData?.images) || null;
}

function useNowPlayingArtist(artistMbid: string, artistLabel: string) {
  const validMbid = UUID_REGEX.test(artistMbid) ? artistMbid : undefined;
  const detailsQuery = useQuery({
    queryKey: queryKeys.artistDetails(validMbid, { mode: "core" }),
    queryFn: validMbid
      ? ({ signal }) => fetchArtistCoreDetails(validMbid, artistLabel, signal)
      : skipToken,
    staleTime: 5 * 60_000,
  });

  const details = detailsQuery.data;
  const inlineImage = getCoverImage(details?.images);
  const coverQuery = useQuery({
    queryKey: queryKeys.artistCover(validMbid),
    queryFn: validMbid ? () => getArtistCover(validMbid, artistLabel) : skipToken,
    enabled: Boolean(validMbid) && !detailsQuery.isPending && !inlineImage,
    staleTime: Infinity,
  });

  const tags = useMemo(
    () => (details ? buildArtistTags(details).slice(0, ARTIST_TAG_LIMIT) : []),
    [details],
  );
  const youtubeChannelId = useMemo(() => extractYoutubeChannelId(details), [details]);

  return {
    hasValidMbid: Boolean(validMbid),
    artistName: resolveArtistName(artistLabel, details?.name),
    artistImage: resolveArtistImage(inlineImage, coverQuery.data),
    bio: extractArtistBio(details?.bio),
    tags,
    youtubeChannelId,
  };
}

export default function PlayerNowPlaying({
  track,
  onSelectView,
}: {
  track: QueueEntry;
  onSelectView: (view: PlayerPanelView) => void;
}) {
  const startRadio = useStartRadio();
  const sharePlain = useShareAction();
  const shareLibrary = useLibraryShareAction();
  const videosEnabled = useArtistVideos();
  const contextMenu = usePlayerContextMenu(track);

  const artistMbid = String(track.artistMbid ?? "").trim();
  const artistLabel = track.artist || "";
  const artistPath = resolveTrackArtistPath(track);
  const artist = useNowPlayingArtist(artistMbid, artistLabel);

  const handleStartRadio = () => {
    void startRadio(radioSeedFor([track]), {
      label: track.title || "Track",
      first: track,
    });
  };

  const handleShareTrack = () => {
    const title = track.title || "";
    const shareFn = track.libraryTrackId ? shareLibrary : sharePlain;
    shareFn(
      {
        kind: "track",
        trackMbid: track.trackMbid,
        libraryTrackId: track.libraryTrackId,
        libraryAlbumId: track.libraryAlbumId,
        albumMbid: track.albumMbid,
        artistMbid: artistMbid || null,
        title,
        artistName: artistLabel,
        albumTitle: track.album || "",
      },
      title,
    );
  };

  return (
    <div className="player-now">
      <TrackHero
        track={track}
        artistLabel={artistLabel}
        artistPath={artistPath}
        onStartRadio={handleStartRadio}
        onShareTrack={handleShareTrack}
        onCoverContextMenu={contextMenu.onCoverContextMenu}
        onTrackContextMenu={contextMenu.onTrackContextMenu}
        onArtistContextMenu={contextMenu.onArtistContextMenu}
      />

      {!GUEST && (
        <LyricsPreviewCard
          key={`lyrics-${track.entryId}`}
          track={track}
          onExpand={() => onSelectView("lyrics")}
        />
      )}

      <AboutArtistCard
        key={`artist-${artistMbid || artistLabel}`}
        artistName={artist.artistName}
        artistPath={artistPath}
        artistImage={artist.artistImage}
        bio={artist.bio}
        tags={artist.tags}
        onStartRadio={handleStartRadio}
        onArtistContextMenu={contextMenu.onArtistContextMenu}
      />

      {videosEnabled && artist.hasValidMbid && artistLabel ? (
        <RelatedVideosCard
          key={`videos-${track.entryId}`}
          mbid={artistMbid}
          artistName={artistLabel}
          trackTitle={track.title || ""}
          channelId={artist.youtubeChannelId}
        />
      ) : null}

      {contextMenu.menu}
    </div>
  );
}
