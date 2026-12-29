import type { InferResponseType } from "hono/client";
import { useAuth } from "../contexts/AuthContext";
import { useLounge } from "../contexts/LoungeContext";
import { ReleaseCoverImage } from "../components/ReleaseCoverImage";
import { Play } from "../components/icons";
import { useStartRadio } from "../hooks/useQueueTrackActions";
import type { discoveryClient } from "../utils/api/clients/discovery";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { normalizeStreamQueueTrack, radioSeedFor } from "../utils/audioQueue";

type ExploreSong = NonNullable<
  InferResponseType<typeof discoveryClient.playlists.explore.$get, 200>
>["songs"][number];

export function SongPicks({ data }: { data: { songs: readonly ExploreSong[] } }) {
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
