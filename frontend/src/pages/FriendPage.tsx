import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { parseResponse, type InferResponseType } from "hono/client";
import { AlertCircle, ListMusic, Music, Pause, Play, User, Users } from "../components/icons";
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
import { SettingsLink } from "../navigation/settingsRoute";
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
import type { ProfileRange } from "../../../lib/profileTelemetry.ts";
import {
  ProfileOverlapStrip,
  ProfileRangeTabs,
  ProfileTelemetry,
  usePoolStats,
} from "./ProfileTelemetry";

const plays = (count: number) => `${count} ${count === 1 ? "play" : "plays"}`;
const searchPath = (query: string) => `/search?${new URLSearchParams({ q: query })}`;

type RankedPlay = { active: boolean; playing: boolean; loading: boolean; onPlay: () => void };

function ProfileMediaArt({
  src,
  round = false,
  fallback,
}: {
  src?: string | null;
  round?: boolean;
  fallback: ReactNode;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return (
    <span className={`profile-media-card__art${round ? " is-round" : ""}`} aria-hidden="true">
      {src && src !== failedSrc ? (
        <ArtworkImage
          src={friendArtSrc(src, 512)}
          thumbnail={false}
          alt=""
          loading="lazy"
          onError={() => setFailedSrc(src)}
        />
      ) : (
        <span className="profile-media-card__fallback">{fallback}</span>
      )}
    </span>
  );
}

function ProfileMediaRail({
  title,
  items,
  round = false,
  fallback,
}: {
  title: string;
  items: {
    key: string;
    to: string;
    name: string;
    subPrimary: string;
    subCount?: string;
    art?: string | null;
  }[];
  round?: boolean;
  fallback: ReactNode;
}) {
  if (!items.length) return null;
  return (
    <section className="friend-page__section">
      <div className="native-library-section-heading">
        <h2>{title}</h2>
      </div>
      <ul className="profile-media-rail">
        {items.map((item) => (
          <li key={item.key} className="profile-media-card">
            <Link className="profile-media-card__link" to={item.to}>
              <ProfileMediaArt src={item.art} round={round} fallback={fallback} />
              <span className="profile-media-card__text">
                <span className="profile-media-card__title">{item.name}</span>
                <span className="profile-media-card__sub">
                  <span className="profile-media-card__sub-primary">{item.subPrimary}</span>
                  {item.subCount ? (
                    <span className="profile-media-card__sub-count">{item.subCount}</span>
                  ) : null}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RankPlay({ rank, name, play }: { rank: number; name: string; play: RankedPlay }) {
  return (
    <TooltipButton
      className="friend-page__rank friend-page__rank-play"
      label={`${play.playing ? "Pause" : "Preview"} ${name}`}
      data-active={play.active ? "" : undefined}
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

function TopTracksSection({
  rows,
}: {
  rows: {
    key: string;
    to: string;
    name: string;
    artist: string;
    count: string;
    play?: RankedPlay | null;
  }[];
}) {
  if (!rows.length) return null;
  return (
    <section className="friend-page__section friend-page__section--tracks">
      <div className="native-library-section-heading">
        <h2>Top tracks</h2>
      </div>
      <ol className="friend-page__list">
        {rows.map((row, index) => {
          const content = (
            <>
              <span className="player-queue__copy">
                <span className="player-queue__name">{row.name}</span>
                <span className="player-queue__artist">{row.artist}</span>
              </span>
              <span className="friend-page__track-plays">{row.count}</span>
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

type Person = InferResponseType<(typeof peopleClient)[":username"]["$get"], 200>;
type TopPlays = Person["topPlays"];
type LocalPerson = InferResponseType<typeof peopleClient.$get>["people"][number];
type Listener = { [Key in "nowPlaying" | "lastPlayed"]?: LocalPerson[Key] | null };

export const hasTopPlays = (top: TopPlays | null | undefined): top is TopPlays =>
  !!top && top.artists.length + top.albums.length + top.tracks.length > 0;

function resolveListeningTrackPath(track: {
  artist: string;
  album?: string | null;
  title: string;
}) {
  return (
    resolveAlbumPath({ artistName: track.artist, albumName: track.album }) ??
    resolveArtistPath({ name: track.artist }) ??
    searchPath(track.title)
  );
}

function FriendListening({ listener }: { listener: Listener | null | undefined }) {
  const track = listener?.nowPlaying ?? listener?.lastPlayed;
  if (!track) return null;
  const playedAt = listener?.nowPlaying ? null : listener?.lastPlayed?.at;
  return (
    <Link className="friend-page__row friend-page__now" to={resolveListeningTrackPath(track)}>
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

export const isBlendPlaylist = (playlist: BrowseShelfPlaylist) =>
  [BLEND_MIX_PREFIX, FRIEND_BLEND_MIX_PREFIX].some((prefix) => playlist.id.startsWith(prefix));

export function splitBlendPlaylist(playlists: BrowseShelfPlaylist[]) {
  const blend = playlists.find(isBlendPlaylist) ?? null;
  const rest = blend ? playlists.filter((playlist) => playlist !== blend) : playlists;
  return { blend, rest };
}

export function ProfileBlendButton({ playlist }: { playlist: BrowseShelfPlaylist }) {
  return (
    <RouteLink
      className="btn btn-secondary btn-sm"
      to={browsePlaylistPath(playlist.provider, playlist.id)}
      state={{
        seed: {
          name: playlist.name,
          artworkUrl: playlist.artworkUrl,
          trackCount: playlist.trackCount,
        },
      }}
    >
      <ListMusic aria-hidden="true" />
      Open Blend
    </RouteLink>
  );
}

function ProfilePlaylistCard({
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
  const blend = isBlendPlaylist(playlist);
  const tracks = formatTrackTotal(playlist.trackCount);
  return (
    <li className="profile-media-card profile-media-card--playlist">
      <RouteLink
        className="profile-media-card__link"
        to={browsePlaylistPath(playlist.provider, playlist.id)}
        state={{
          seed: {
            name: playlist.name,
            artworkUrl: playlist.artworkUrl,
            trackCount: playlist.trackCount,
          },
        }}
      >
        <span className="profile-media-card__art">
          {artworkUrl && !failed ? (
            <ArtworkImage src={artworkUrl} alt="" loading="lazy" onError={() => setFailed(true)} />
          ) : (
            <span className="profile-media-card__fallback">
              <ListMusic aria-hidden="true" />
            </span>
          )}
          {claim ? <ClaimBadge claim={claim} /> : null}
        </span>
        <span className="profile-media-card__text">
          <span className="profile-media-card__title">{blend ? "Blend" : playlist.name}</span>
          <span className="profile-media-card__sub">
            <span className="profile-media-card__sub-primary">
              {blend ? `You and ${name} · ${tracks}` : tracks}
            </span>
          </span>
        </span>
      </RouteLink>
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
    <section className="friend-page__section">
      <div className="native-library-section-heading">
        <h2>{title}</h2>
      </div>
      <ul className="profile-media-rail">
        {playlists.map((playlist) => (
          <ProfilePlaylistCard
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

export function ProfileNotes({ notes }: { notes: (ReactNode | false | null)[] }) {
  const shown = notes.filter((note): note is ReactNode => Boolean(note));
  if (!shown.length) return null;
  return (
    <div className="friend-page__notes">
      {shown.map((note, index) => (
        <p key={typeof note === "string" ? note : index} className="friend-page__empty">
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
  return (
    <>
      <ProfileMediaRail
        title="Top artists"
        round
        fallback={<User aria-hidden="true" />}
        items={top.artists.map((artist) => ({
          key: artist.name,
          to: artist.mbid
            ? `/artist/${artist.mbid}`
            : (resolveArtistPath({ name: artist.name }) ?? searchPath(artist.name)),
          name: artist.name,
          subPrimary: plays(artist.plays),
          art: artist.artworkUrl,
        }))}
      />
      <ProfileMediaRail
        title="Top albums"
        fallback={<Music aria-hidden="true" />}
        items={top.albums.map((album) => ({
          key: `${album.artist}\u0000${album.title}`,
          to: album.mbid
            ? albumPath(album.mbid)
            : (resolveAlbumPath({ artistName: album.artist, albumName: album.title }) ??
              searchPath(album.title)),
          name: album.title,
          subPrimary: album.artist,
          subCount: `· ${album.plays}`,
          art: album.artworkUrl,
        }))}
      />
      <TopTracksSection
        rows={top.tracks.map((track, index) => ({
          key: `${track.artist}\u0000${track.title}`,
          to: track.albumMbid
            ? albumPath(track.albumMbid, { track: track.mbid })
            : searchPath(`${track.artist} ${track.title}`),
          name: track.title,
          artist: track.artist,
          count: plays(track.plays),
          play: previews[index],
        }))}
      />
    </>
  );
}

export function ProfileStatsSection({
  top,
  subjectLabel,
}: {
  top: TopPlays | null | undefined;
  subjectLabel: string;
}) {
  const stats = top?.stats;
  const poolStats = usePoolStats(Boolean(stats?.plays));
  if (!stats?.plays) return null;
  return (
    <ProfileTelemetry
      stats={stats}
      pool={poolStats.data?.pool ?? null}
      subjectLabel={subjectLabel}
    />
  );
}

export function ProfilePage({
  title,
  action,
  headerRight,
  headerNote,
  listener,
  top,
  busy,
  children,
}: {
  title: string;
  action: ReactNode;
  headerRight?: ReactNode;
  headerNote?: ReactNode;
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
        {headerNote ? (
          <p className="friend-page__empty friend-page__header-note">{headerNote}</p>
        ) : null}
      </header>
      <div className="native-library-content friend-page__sections">{children}</div>
    </div>
  );
}

export function useOwnTopPlays(enabled: boolean, range: ProfileRange = "30d") {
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

function buildFriendProfileNotes({
  hasFriend,
  self,
  name,
  sharing,
  playlistsCount,
  hasBlend,
  hasTop,
}: {
  hasFriend: boolean;
  self: boolean;
  name: string;
  sharing: boolean | undefined;
  playlistsCount: number;
  hasBlend: boolean;
  hasTop: boolean;
}) {
  if (!hasFriend && !self) {
    return [!playlistsCount && `No public playlists from ${name} yet.`];
  }
  return [
    !playlistsCount && !hasBlend && `No public playlists from ${name} yet.`,
    hasFriend &&
      Boolean(sharing) &&
      !hasBlend &&
      `Your Blend with ${name} shows up once your Library has a few more of the artists they play.`,
    hasFriend && !hasTop && `No top plays from ${name} yet.`,
  ];
}

function resolveFriendHeaderRight({
  self,
  hasFriend,
  topAvailable,
  range,
  onRangeChange,
}: {
  self: boolean;
  hasFriend: boolean;
  topAvailable: boolean;
  range: ProfileRange;
  onRangeChange: (next: ProfileRange) => void;
}) {
  if (self) return <ProfileRangeTabs value={range} onChange={onRangeChange} />;
  if (hasFriend && topAvailable) return <span className="profile-period-label">Last 30 days</span>;
  return null;
}

function resolveFriendHeaderNote({
  hasProfile,
  hasFriend,
  self,
  sharing,
  name,
}: {
  hasProfile: boolean;
  hasFriend: boolean;
  self: boolean;
  sharing: boolean | undefined;
  name: string;
}) {
  if (hasProfile && !hasFriend && !self) {
    return `Friends see what ${name} is playing and their top plays.`;
  }
  if (self && sharing === false) {
    return (
      <>
        Friends don&apos;t see your listening.{" "}
        <SettingsLink className="profile-overlap__link" to="profile">
          Share it in Profile
        </SettingsLink>
        .
      </>
    );
  }
  return null;
}

function resolveFriendShelf(
  hasFriend: boolean,
  self: boolean,
  blend: BrowseShelfPlaylist | null,
  publicPlaylists: BrowseShelfPlaylist[],
) {
  const blendInOverlap = hasFriend && !self && Boolean(blend);
  return {
    playlists: blendInOverlap || !blend ? publicPlaylists : [blend, ...publicPlaylists],
    title: blendInOverlap || !blend ? "Public playlists" : "Playlists",
  };
}

function FriendProfileContent({
  handle,
  name,
  hasFriend,
  self,
  sharing,
  blend,
  publicPlaylists,
  top,
  ownTopPlays,
}: {
  handle: string;
  name: string;
  hasFriend: boolean;
  self: boolean;
  sharing: boolean | undefined;
  blend: BrowseShelfPlaylist | null;
  publicPlaylists: BrowseShelfPlaylist[];
  top: TopPlays | null | undefined;
  ownTopPlays: TopPlays | null | undefined;
}) {
  const topAvailable = hasTopPlays(top);
  const showListening = (hasFriend || self) && topAvailable;
  const showOverlap = hasFriend && !self && (topAvailable || Boolean(blend));
  const shelf = resolveFriendShelf(hasFriend, self, blend, publicPlaylists);
  return (
    <>
      {showOverlap ? (
        <ProfileOverlapStrip
          viewer={ownTopPlays}
          friend={top}
          blendAction={blend ? <ProfileBlendButton playlist={blend} /> : undefined}
        />
      ) : null}
      {showListening ? <TopPlayLists id={`hub:${handle}`} name={name} top={top} /> : null}
      <ProfilePlaylists title={shelf.title} name={name} playlists={shelf.playlists} />
      {showListening ? <ProfileStatsSection top={top} subjectLabel={self ? "You" : name} /> : null}
      <ProfileNotes
        notes={buildFriendProfileNotes({
          hasFriend,
          self,
          name,
          sharing,
          playlistsCount: publicPlaylists.length,
          hasBlend: Boolean(blend),
          hasTop: topAvailable,
        })}
      />
    </>
  );
}

function FriendProfileBody({
  isError,
  error,
  isFetching,
  onRetry,
  hasProfile,
  handle,
  name,
  hasFriend,
  self,
  sharing,
  blend,
  publicPlaylists,
  top,
  ownTopPlays,
}: {
  isError: boolean;
  error: Error | null;
  isFetching: boolean;
  onRetry: () => void;
  hasProfile: boolean;
  handle: string;
  name: string;
  hasFriend: boolean;
  self: boolean;
  sharing: boolean | undefined;
  blend: BrowseShelfPlaylist | null;
  publicPlaylists: BrowseShelfPlaylist[];
  top: TopPlays | null | undefined;
  ownTopPlays: TopPlays | null | undefined;
}) {
  if (isError) {
    if (readApiError(error).status === 404) {
      return <StatePanel icon={<Users />} title={`No one on aurral.org is ${name}`} />;
    }
    return (
      <StatePanel
        icon={<AlertCircle />}
        title={`Couldn't load ${name}`}
        role="alert"
        onRetry={onRetry}
        retrying={isFetching}
      />
    );
  }
  if (!hasProfile) return null;
  return (
    <FriendProfileContent
      handle={handle}
      name={name}
      hasFriend={hasFriend}
      self={self}
      sharing={sharing}
      blend={blend}
      publicPlaylists={publicPlaylists}
      top={top}
      ownTopPlays={ownTopPlays}
    />
  );
}

function useFriendRelationship(handle: string, range: ProfileRange) {
  const friends = useFriends(true, true);
  const link = useHubLink();
  const linked = friends.data?.state === "linked" ? friends.data : null;
  const friend = linked?.friends.find((row) => row.handle === handle) ?? null;
  const self = link.data?.state === "linked" && link.data.handle === handle;
  const own = useOwnTopPlays(self || Boolean(friend), self ? range : "30d");
  const top = self ? own.data?.topPlays : friend?.topPlays;
  return { linked, friend, self, own, top };
}

export default function FriendPage() {
  const { handle: param = "" } = useParams();
  const handle = param.replace(/^@/, "").toLowerCase();
  const { user } = useAuth();
  const [range, setRange] = useState<ProfileRange>("30d");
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
  const { linked, friend, self, own, top } = useFriendRelationship(handle, range);
  const name = `@${handle}`;
  const blend = profile.data?.blend ? { ...profile.data.blend, curator: null } : null;
  const publicPlaylists = (profile.data?.playlists ?? []).map((playlist) => ({
    ...playlist,
    curator: null,
  }));
  const hasFriend = Boolean(friend);
  const topAvailable = hasTopPlays(top);

  const headerRight = resolveFriendHeaderRight({
    self,
    hasFriend,
    topAvailable,
    range,
    onRangeChange: setRange,
  });
  const headerNote = resolveFriendHeaderNote({
    hasProfile: Boolean(profile.data),
    hasFriend,
    self,
    sharing: linked?.sharing,
    name,
  });

  return (
    <ProfilePage
      title={name}
      action={profile.data ? <FriendButton handle={handle} /> : null}
      headerRight={headerRight}
      headerNote={headerNote}
      listener={friend}
      top={top}
      busy={profile.isPending}
    >
      <FriendProfileBody
        isError={profile.isError}
        error={profile.error}
        isFetching={profile.isFetching}
        onRetry={() => void profile.refetch()}
        hasProfile={Boolean(profile.data)}
        handle={handle}
        name={name}
        hasFriend={hasFriend}
        self={self}
        sharing={linked?.sharing}
        blend={blend}
        publicPlaylists={publicPlaylists}
        top={top}
        ownTopPlays={own.data?.topPlays}
      />
    </ProfilePage>
  );
}
