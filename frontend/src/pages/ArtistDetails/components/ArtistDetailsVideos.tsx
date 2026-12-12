import { useEffect, useState } from "react";
import { Play } from "../../../components/icons";
import { DiscoverRail } from "../../../components/DiscoverRail";
import { getArtistVideos } from "../../../utils/api/endpoints/artists.ts";
import { DotLoader } from "../../../components/DotLoader";

interface ArtistVideo {
  videoId: string;
  embedUrl: string;
  trackTitle: string;
}

interface ArtistDetailsVideosProps {
  mbid: string;
  artistName: string;
  channelId?: string;
}

function useArtistVideosLoader({ mbid, artistName, channelId }: ArtistDetailsVideosProps) {
  const [videos, setVideos] = useState<ArtistVideo[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [prevDeps, setPrevDeps] = useState({ mbid, artistName, channelId, attempt });
  if (
    prevDeps.mbid !== mbid ||
    prevDeps.artistName !== artistName ||
    prevDeps.channelId !== channelId ||
    prevDeps.attempt !== attempt
  ) {
    setPrevDeps({ mbid, artistName, channelId, attempt });
    setVideos([]);
    setPlayingId(null);
    setFailed(false);
    setLoading(true);
  }

  useEffect(() => {
    const controller = new AbortController();
    getArtistVideos(mbid, artistName, { channelId, limit: 6, signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        setVideos(result.videos);
        setFailed(result.failed);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [mbid, artistName, channelId, attempt]);

  return { videos, loading, failed, setAttempt, playingId, setPlayingId };
}

export function ArtistDetailsVideos({ mbid, artistName, channelId }: ArtistDetailsVideosProps) {
  const { videos, loading, failed, setAttempt, playingId, setPlayingId } = useArtistVideosLoader({
    mbid,
    artistName,
    channelId,
  });

  if (!loading && !failed && videos.length === 0) return null;

  return (
    <DiscoverRail
      title="Videos"
      className="artist-section artist-videos"
      footer={
        failed ? (
          <div className="artist-video-status" role="status">
            <span>
              {videos.length ? "Some videos could not be loaded." : "Videos could not be loaded."}
            </span>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Try again
            </button>
          </div>
        ) : null
      }
    >
      {loading ? (
        <div className="artist-loading" role="status" aria-label="Finding videos">
          <DotLoader size="xl" label={null} />
        </div>
      ) : (
        videos.map((video) => (
          <div className="artist-video" key={video.videoId}>
            <div className="artist-video__frame">
              {playingId === video.videoId ? (
                <iframe
                  src={`${video.embedUrl}?rel=0&autoplay=1`}
                  title={`${artistName} - ${video.trackTitle}`}
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                  referrerPolicy="strict-origin-when-cross-origin"
                  allowFullScreen
                />
              ) : (
                <button
                  type="button"
                  className="artist-video__poster"
                  onClick={() => setPlayingId(video.videoId)}
                  aria-label={`Play ${video.trackTitle} video`}
                >
                  <img
                    src={`https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`}
                    alt=""
                    loading="lazy"
                    decoding="async"
                  />
                  <span className="artist-video__play" aria-hidden="true">
                    <Play />
                  </span>
                </button>
              )}
            </div>
            <p className="artist-video__title">{video.trackTitle}</p>
          </div>
        ))
      )}
    </DiscoverRail>
  );
}
