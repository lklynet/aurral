import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { parseResponse, type InferResponseType } from "hono/client";
import { AlertCircle, ListMusic, Pause, Play, Users } from "../components/icons";
import ArtworkImage from "../components/ArtworkImage";
import { ClaimBadge } from "../components/PlaylistCard";
import RelativeTime from "../components/RelativeTime";
import RouteLink from "../components/RouteLink";
import StatePanel from "../components/StatePanel";
import { useCollectionTint } from "../hooks/useCollectionTint.ts";
import { FriendButton } from "../components/FriendButton";
import { FriendArt, friendArtSrc, useFriends, useHubLink } from "../components/PlayerFriends";
import { PlayingIndicator } from "../components/TrackList";
import TooltipButton from "../components/TooltipButton";
import { useAudioQueue } from "../contexts/audioQueueContext";
import { useAuth } from "../contexts/AuthContext";
import { queryKeys } from "../queryClient";
import { browsePlaylistPath } from "../navigation/playlistPaths.ts";
import { normalizePreviewTrack, normalizeStreamQueueTrack } from "../utils/audioQueue";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";
import { peopleClient } from "../utils/api/clients/people.ts";
import { readApiError } from "../utils/api/errors.ts";
import type { BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import { usePlaylistClaims } from "./usePlaylistShelf";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { albumPath } from "../../../lib/albumPath.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { BLEND_MIX_PREFIX, FRIEND_BLEND_MIX_PREFIX } from "../../../lib/browsePlaylists.ts";
import { ProfileOverlapStrip, ProfileTelemetry, usePoolStats } from "./ProfileTelemetry";

const plays = (count: number) => `${count} ${count === 1 ? "play" : "plays"}`;
const searchPath = (query: string) => `/search?${new URLSearchParams({ q: query })}`;

type RankedPlay = { active: boolean; playing: boolean; loading: boolean; onPlay: () => void };

function Ranked({
  title,
  className = "friend-page__section",
  rows,
}: {
  title: string;
  className?: string;
  rows: {
    key: string;
    to: string;
    name: string;
    note: string;
    art?: string | null;
    round?: boolean;
    play?: RankedPlay | null;
  }[];
}) {
  if (!rows.length) return null;
  return (
    <section className={className}>
      <div className="native-library-section-heading">
        <h2>{title}</h2>
      </div>
      <ol className="friend-page__list">
        {rows.map((row, index) => {
          const content = (
            <>
              {row.art === undefined ? null : <FriendArt src={row.art} round={row.round} />}
              <span className="player-queue__copy">
                <span className="player-queue__name">{row.name}</span>
                <span className="player-queue__artist">{row.note}</span>
              </span>
            </>
          );
          return (
            <li key={row.key}>
              {row.play ? (
                <div className="friend-page__row friend-page__row--play">
                  <RankPlay rank={index + 1} name={row.name} play={row.play} />
                  <Link className="friend-page__row-link" to={row.to}>
                    {content}
                  </Link>
                </div>
              ) : (
                <Link className="friend-page__row" to={row.to}>
                  <span className="friend-page__rank">{index + 1}</span>
                  {content}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function RankPlay({ rank, name, play }: { rank: number; name: string; play: RankedPlay }) {
  return (
    <TooltipButton
      className="friend-page__rank friend-page__rank-play"
      label={`${play.playing ? "Pause" : "Preview"} ${name}`}
      aria-busy={play.loading || undefined}
      onClick={play.onPlay}
    >
      <span className="friend-page__rank-number" aria-hidden="true">
        {play.active ? <PlayingIndicator row={play} /> : rank}
      </span>
      <span className="friend-page__rank-icon" aria-hidden="true">
        {play.playing ? <Pause /> : <Play />}
      </span>
    </TooltipButton>
  );
}

type Person = InferResponseType<(typeof peopleClient)[":username"]["$get"], 200>;
type TopPlays = Person["topPlays"];
type LocalPerson = InferResponseType<typeof peopleClient.$get>["people"][number];
type Listener = { [Key in "nowPlaying" | "lastPlayed"]?: LocalPerson[Key] | null };

export const hasTopPlays = (top: TopPlays | null | undefined): top is TopPlays =>
  !!top && top.artists.length + top.albums.length + top.tracks.length > 0;

function FriendListening({ listener }: { listener: Listener | null | undefined }) {
  const track = listener?.nowPlaying ?? listener?.lastPlayed;
  if (!track) return null;
  const playedAt = listener?.nowPlaying ? null : listener?.lastPlayed?.at;
  return (
    <Link
      className="friend-page__row friend-page__now"
      to={
        resolveAlbumPath({ artistName: track.artist, albumName: track.album }) ??
        resolveArtistPath({ name: track.artist }) ??
        searchPath(track.title)
      }
    >
      <FriendArt src={track.artworkUrl} />
      <span className="player-queue__copy">
        <span className="player-queue__name">
          {playedAt ? null : (
            <span className="track-playing-indicator" role="img" aria-label="Playing now">
              <span />
              <span />
              <span />
            </span>
          )}
          <span className="friend-page__now-title">{track.title}</span>
        </span>
        <span className="player-queue__artist">
          {playedAt ? (
            <>
              {track.artist} · <RelativeTime value={playedAt} />
            </>
          ) : (
            [track.artist, track.album].filter(Boolean).join(" · ")
          )}
        </span>
      </span>
    </Link>
  );
}

const isBlend = (playlist: BrowseShelfPlaylist) =>
  [BLEND_MIX_PREFIX, FRIEND_BLEND_MIX_PREFIX].some((prefix) => playlist.id.startsWith(prefix));

function ProfilePlaylist({
  playlist,
  name,
  claim,
}: {
  playlist: BrowseShelfPlaylist;
  name: string;
  claim: ReturnType<ReturnType<typeof usePlaylistClaims>>;
}) {
  const [failed, setFailed] = useState(false);
  const artworkUrl = resolveAuthenticatedApiAssetUrl(playlist.artworkUrl);
  const blend = isBlend(playlist);
  const tracks = formatTrackTotal(playlist.trackCount);
  return (
    <li className="discover-feed-tile discover-feed-tile--list">
      <RouteLink
        className="discover-feed-tile__body"
        to={browsePlaylistPath(playlist.provider, playlist.id)}
        state={{
          seed: {
            name: playlist.name,
            artworkUrl: playlist.artworkUrl,
            trackCount: playlist.trackCount,
          },
        }}
      >
        <span className="discover-feed-tile__art">
          {artworkUrl && !failed ? (
            <ArtworkImage src={artworkUrl} alt="" loading="lazy" onError={() => setFailed(true)} />
          ) : (
            <ListMusic aria-hidden="true" />
          )}
        </span>
        <span className="discover-feed-tile__text">
          <span className="discover-feed-tile__title">{blend ? "Blend" : playlist.name}</span>
          <span className="discover-feed-tile__meta">
            {blend ? `You and ${name} · ${tracks}` : tracks}
          </span>
        </span>
      </RouteLink>
      {claim ? <ClaimBadge claim={claim} /> : null}
    </li>
  );
}

export function ProfilePlaylists({
  title,
  name,
  playlists,
}: {
  title: string;
  name: string;
  playlists: BrowseShelfPlaylist[];
}) {
  const claimOf = usePlaylistClaims();
  if (!playlists.length) return null;
  return (
    <section>
      <div className="native-library-section-heading">
        <h2>{title}</h2>
      </div>
      <ul className="friend-page__playlists">
        {playlists.map((playlist) => (
          <ProfilePlaylist
            key={`${playlist.provider}:${playlist.id}`}
            playlist={playlist}
            name={name}
            claim={claimOf(playlist)}
          />
        ))}
      </ul>
    </section>
  );
}

export function ProfileNotes({ notes }: { notes: (string | false | null)[] }) {
  const shown = notes.filter((note) => typeof note === "string");
  if (!shown.length) return null;
  return (
    <div className="friend-page__notes">
      {shown.map((note) => (
        <p key={note} className="friend-page__empty">
          {note}
        </p>
      ))}
    </div>
  );
}

function useTopTrackPreviews(id: string, name: string, tracks: TopPlays["tracks"]) {
  const { currentTrack, isPlaying, isStarting, isLoading, playTrack, togglePlayPause } =
    useAudioQueue();
  const source = { type: "friend-top-tracks", id, label: `${name}'s top tracks` };
  const previews = tracks.map((track) => {
    const rowId = `friend-top:${JSON.stringify([id, track.artist, track.title])}`;
    if (track.owned) {
      return normalizeStreamQueueTrack({ ...track.owned, id: rowId });
    }
    return track.artist.trim() && track.title.trim()
      ? normalizePreviewTrack(
          {
            id: rowId,
            title: track.title,
            preview_url: deezerPreviewSearchPath(track.artist, track.title),
            albumMbid: track.albumMbid,
            trackMbid: track.mbid,
          },
          track.artist,
        )
      : null;
  });
  const queue = previews.filter((track) => track !== null);
  return previews.map((track): RankedPlay | null => {
    if (!track) return null;
    const active = currentTrack?.id === track.id;
    return {
      active,
      playing: active && (isPlaying || isStarting),
      loading: active && isLoading,
      onPlay: () => (active ? togglePlayPause() : playTrack(track, { source, queue })),
    };
  });
}

export function TopPlayLists({ id, name, top }: { id: string; name: string; top: TopPlays }) {
  const previews = useTopTrackPreviews(id, name, top.tracks);
  const poolStats = usePoolStats(!!top.stats?.plays);
  const pool = poolStats.data?.pool ?? null;
  return (
    <>
      {top.stats?.plays ? <ProfileTelemetry stats={top.stats} pool={pool} /> : null}
      <div className="friend-page__lists">
        <Ranked
          title="Top artists"
          rows={top.artists.map((artist) => ({
            key: artist.name,
            to: artist.mbid
              ? `/artist/${artist.mbid}`
              : (resolveArtistPath({ name: artist.name }) ?? searchPath(artist.name)),
            name: artist.name,
            note: plays(artist.plays),
            art: artist.artworkUrl,
            round: true,
          }))}
        />
        <Ranked
          title="Top albums"
          rows={top.albums.map((album) => ({
            key: `${album.artist}\u0000${album.title}`,
            to: album.mbid
              ? albumPath(album.mbid)
              : (resolveAlbumPath({ artistName: album.artist, albumName: album.title }) ??
                searchPath(album.title)),
            name: album.title,
            note: `${album.artist} · ${plays(album.plays)}`,
            art: album.artworkUrl,
          }))}
        />
        <Ranked
          title="Top tracks"
          className="friend-page__section friend-page__section--tracks"
          rows={top.tracks.map((track, index) => ({
            key: `${track.artist}\u0000${track.title}`,
            to: track.albumMbid
              ? albumPath(track.albumMbid, { track: track.mbid })
              : searchPath(`${track.artist} ${track.title}`),
            name: track.title,
            note: `${track.artist} · ${plays(track.plays)}`,
            play: previews[index],
          }))}
        />
      </div>
    </>
  );
}

export function ProfilePage({
  title,
  action,
  headerRight,
  listener,
  top,
  busy,
  children,
}: {
  title: string;
  action: ReactNode;
  headerRight?: ReactNode;
  listener: Listener | null | undefined;
  top: TopPlays | null | undefined;
  busy: boolean;
  children: ReactNode;
}) {
  const track = listener?.nowPlaying ?? listener?.lastPlayed;
  const art = top?.artists[0]?.artworkUrl ?? track?.artworkUrl;
  const tint = useCollectionTint(art && friendArtSrc(art));
  return (
    <div
      className="library-page native-library-page collection-page"
      style={tint ? { "--collection-tint": tint } : undefined}
      aria-busy={busy}
    >
      <header className="native-library-header friend-page__header">
        <div className="friend-page__top-bar">
          <div className="native-library-title-row friend-page__title">
            <h1 className="page-title">{title}</h1>
            {action}
          </div>
          {headerRight}
        </div>
        <FriendListening listener={listener} />
      </header>
      <div className="native-library-content friend-page__sections">{children}</div>
    </div>
  );
}

export function useOwnTopPlays(enabled: boolean, range: "30d" | "6m" | "all" = "30d") {
  const { user } = useAuth();
  const username = user?.username ?? "";
  return useQuery({
    queryKey: queryKeys.person(user?.id, username, range),
    queryFn: ({ signal }) =>
      parseResponse(
        peopleClient[":username"].$get(
          { param: { username: encodeURIComponent(username) }, query: { range } },
          { init: { signal } },
        ),
      ),
    enabled: enabled && !!username,
  });
}

export default function FriendPage() {
  const { handle: param = "" } = useParams();
  const handle = param.replace(/^@/, "").toLowerCase();
  const { user } = useAuth();
  const profile = useQuery({
    queryKey: queryKeys.hubProfile(user?.id, handle),
    queryFn: ({ signal }) =>
      parseResponse(
        hubLinkClient.profiles[":handle"].$get(
          { param: { handle: encodeURIComponent(handle) } },
          { init: { signal } },
        ),
      ),
    retry: false,
  });
  const friends = useFriends(true, true);
  const link = useHubLink();
  const friend =
    friends.data?.state === "linked"
      ? friends.data.friends.find((row) => row.handle === handle)
      : null;
  const self = link.data?.state === "linked" && link.data.handle === handle;
  const own = useOwnTopPlays(self || !!friend);
  const top = self ? own.data?.topPlays : friend?.topPlays;
  const name = `@${handle}`;

  const blend = profile.data?.blend ?? null;
  const playlists = [...(blend ? [blend] : []), ...(profile.data?.playlists ?? [])];
  const linked = friends.data?.state === "linked" ? friends.data : null;

  return (
    <ProfilePage
      title={name}
      action={profile.data ? <FriendButton handle={handle} /> : null}
      listener={friend}
      top={top}
      busy={profile.isPending}
    >
      {profile.isError ? (
        readApiError(profile.error).status === 404 ? (
          <StatePanel icon={<Users />} title={`No one on aurral.org is ${name}`} />
        ) : (
          <StatePanel
            icon={<AlertCircle />}
            title={`Couldn't load ${name}`}
            role="alert"
            onRetry={() => profile.refetch()}
            retrying={profile.isFetching}
          />
        )
      ) : profile.data ? (
        <>
          <ProfilePlaylists
            title={blend ? "Playlists" : "Public playlists"}
            name={name}
            playlists={playlists.map((playlist) => ({ ...playlist, curator: null }))}
          />
          <ProfileNotes
            notes={[
              !friend && !self && `Friends see what ${name} is playing and their top plays.`,
              self &&
                linked?.sharing === false &&
                "Friends don't see your listening. Share it in Profile.",
              !playlists.length && `No public playlists from ${name} yet.`,
              !!friend &&
                !!linked?.sharing &&
                !blend &&
                `Your Blend with ${name} shows up once your Library has a few more of the artists they play.`,
              !!friend && !hasTopPlays(top) && `No top plays from ${name} yet.`,
            ]}
          />
          {friend && !self && hasTopPlays(top) ? (
            <ProfileOverlapStrip viewer={own.data?.topPlays} friend={top} />
          ) : null}
          {(friend || self) && hasTopPlays(top) ? (
            <TopPlayLists id={`hub:${handle}`} name={name} top={top} />
          ) : null}
        </>
      ) : null}
    </ProfilePage>
  );
}
