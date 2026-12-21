import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { CollectionPlayButtons } from "../components/CollectionHeader";
import { useAuth } from "../contexts/AuthContext";
import { useTrackSaveActions } from "../hooks/useTrackSaveActions";
import { queryKeys } from "../queryClient";
import { discoveryClient } from "../utils/api/clients/discovery";
import {
  getPreviewAlbumLink,
  getPreviewArtistLink,
  mapPreviewTracks,
  type PreviewTrack,
} from "./deezerPreviewTracks";
import {
  PlaylistTracksPanel,
  usePlaylistTrackPlayback,
} from "./playlists/components/playlistTrackComponents";
import listenBrainz from "../../images/logos/listenbrainz-color.svg";

const loadNeighbor = (signal: AbortSignal) =>
  parseResponse(discoveryClient["music-neighbor"].$get({}, { init: { signal } }));

export function MusicNeighbor() {
  const { user, hasFeature } = useAuth();
  const { data } = useQuery({
    queryKey: [...queryKeys.listenBrainz(user?.id), "neighbor"],
    queryFn: ({ signal }) => loadNeighbor(signal),
    enabled: !!user && hasFeature("listenBrainzPicks"),
    staleTime: (query) => (query.state.data?.neighbor ? 60 * 60 * 1000 : 60_000),
  });
  return data?.neighbor ? <Neighbor key={data.neighbor.username} neighbor={data.neighbor} /> : null;
}

function Neighbor({
  neighbor,
}: {
  neighbor: NonNullable<Awaited<ReturnType<typeof loadNeighbor>>["neighbor"]>;
}) {
  const { username, sharedArtists } = neighbor;
  const navigate = useNavigate();
  const [expanded, setExpanded] = useState(false);
  const tracks = useMemo(
    () => mapPreviewTracks(neighbor.tracks, "neighbor-" + username),
    [neighbor, username],
  );
  const openLink = (link: { to: string; state?: unknown } | null) => {
    if (link) navigate(link.to, link.state ? { state: link.state } : undefined);
  };
  const label = "@" + username + "’s top tracks";
  const playbackSource = { type: "music-neighbor", id: username, label, href: "/" };
  const playback = usePlaylistTrackPlayback({ tracks, playbackSource });
  const save = useTrackSaveActions();
  return (
    <section className="music-neighbor">
      <div className="music-neighbor__row">
        <h2 className="artist-section-title--discover">Music neighbors</h2>
        <a
          href={"https://listenbrainz.org/user/" + encodeURIComponent(username) + "/"}
          target="_blank"
          rel="noreferrer"
        >
          <img src={listenBrainz} alt="" width="15" height="17" />
          ListenBrainz
        </a>
      </div>
      {sharedArtists.length > 0 && (
        <p>
          You and @{username} both play {new Intl.ListFormat().format(sharedArtists)}.
        </p>
      )}
      <div className="music-neighbor__row">
        <div className="music-neighbor__profile">
          <span className="music-neighbor__avatar" aria-hidden="true">
            {Array.from(username)[0]}
          </span>
          <div>
            <strong>{label}</strong>
            <p>
              {tracks.length} {tracks.length === 1 ? "song" : "songs"} new to you
            </p>
          </div>
        </div>
        <CollectionPlayButtons
          label={label}
          previewOnly={playback.previewOnly}
          disabled={playback.disabled}
          isPlaying={playback.isListPlaying}
          firstTrack={playback.firstTrack}
          onPlay={playback.handlePlayAll}
        />
      </div>
      <PlaylistTracksPanel
        compactLimit={expanded ? tracks.length : 2}
        label={label}
        tracks={tracks}
        loading={false}
        playbackSource={playbackSource}
        onNavigateArtist={(track: PreviewTrack) => openLink(getPreviewArtistLink(track))}
        onNavigateAlbum={(track: PreviewTrack) => openLink(getPreviewAlbumLink(track))}
        getArtistLink={getPreviewArtistLink}
        getAlbumLink={getPreviewAlbumLink}
        {...save}
      />
      {tracks.length > 2 && (
        <button
          type="button"
          className="section-show-all"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show all"}
        </button>
      )}
    </section>
  );
}
