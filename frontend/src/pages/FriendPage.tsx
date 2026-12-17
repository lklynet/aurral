import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { parseResponse, type InferResponseType } from "hono/client";
import { AlertCircle, ListMusic, Play, Users } from "../components/icons";
import { BrowsePlaylistCard } from "./DiscoverPlaylistSection";
import { DiscoverRail } from "../components/DiscoverRail";
import { useCatalogPlayback } from "../hooks/useCatalogPlayback";
import RelativeTime from "../components/RelativeTime";
import RouteLink from "../components/RouteLink";
import StatePanel from "../components/StatePanel";
import ArtworkImage from "../components/ArtworkImage";
import { useAudioQueue, useAudioQueueActions } from "../contexts/audioQueueContext";
import { LibraryPlaylistCard } from "../components/PlaylistCard";
import { getStaticPlaylistTrackCount } from "../utils/playlistStats";
import { FriendButton } from "../components/FriendButton";
import { FriendArt, friendArtSrc, useHubLink } from "../components/PlayerFriends";
import { useFriends } from "../hooks/useFriends";
import { TrackList, type TrackListRow } from "../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../components/TrackActions";
import { ChartArtistCard, ChartAlbumsRail } from "./ChartCards";
import { useArtistLibraryLookup } from "../hooks/useArtistLibraryLookup";
import { useArtistTasteFeedback } from "../hooks/useArtistTasteFeedback";
import { useTrackPlayback } from "../hooks/useTrackPlayback";
import { useAuth } from "../contexts/AuthContext";
import { queryKeys } from "../queryClient";
import { browsePlaylistPath } from "../navigation/playlistPaths.ts";
import { SettingsLink } from "../navigation/settingsRoute";
import {
  fullQueueTracks,
  normalizePreviewTrack,
  normalizeStreamQueueTrack,
} from "../utils/audioQueue";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";
import { peopleClient } from "../utils/api/clients/people.ts";
import { readApiError } from "../utils/api/errors.ts";
import type { BrowseShelfPlaylist } from "./DiscoverPlaylistSection";
import { formatTrackTotal } from "./playlists/playlistPageUtils";
import { useSyncedPlaylists } from "./usePlaylistShelf";
import { resolveAlbumPath, resolveArtistPath } from "../navigation/resolveLinks.ts";
import { albumPath } from "../../../lib/albumPath.ts";
import { deezerPreviewSearchPath } from "../../../lib/deezerPreview.ts";
import { BLEND_MIX_PREFIX, FRIEND_BLEND_MIX_PREFIX } from "../../../lib/browsePlaylists.ts";
import type { ProfileRange } from "../../../lib/profileTelemetry.ts";
import {
  ProfileOverlapStrip,
  ProfileRangeTabs,
  ProfileTelemetry,
  ProfileTotals,
} from "./ProfileTelemetry";

const plays = (count: number) => `${count} ${count === 1 ? "play" : "plays"}`;
const searchPath = (query: string) => `/search?${new URLSearchParams({ q: query })}`;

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

function SelfListening() {
  const { currentTrack, isPlaying } = useAudioQueue();
  if (!currentTrack?.title || !isPlaying || currentTrack.isPreview) return null;
  return (
    <ListeningTrack
      track={{
        title: currentTrack.title,
        album: currentTrack.album,
        artist: currentTrack.artist ?? "",
      }}
      art={
        <span className="player-queue__art">
          {currentTrack.artwork && <ArtworkImage src={currentTrack.artwork} alt="" />}
        </span>
      }
    />
  );
}

function FriendListening({ listener }: { listener: Listener | null | undefined }) {
  const track = listener?.nowPlaying ?? listener?.lastPlayed;
  if (!track) return null;
  return (
    <ListeningTrack
      track={track}
      playedAt={listener?.nowPlaying ? undefined : listener?.lastPlayed?.at}
      art={<FriendArt src={track.artworkUrl} />}
    />
  );
}

function ListeningTrack({
  track,
  playedAt,
  art,
}: {
  track: Parameters<typeof resolveListeningTrackPath>[0];
  playedAt?: number;
  art: ReactNode;
}) {
  return (
    <Link className="friend-page__row friend-page__now" to={resolveListeningTrackPath(track)}>
      {art}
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

const isBlendPlaylist = (playlist: BrowseShelfPlaylist) =>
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

function PlaylistRows({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="friend-page__section">
      <div className="native-library-section-heading">
        <h2>{title}</h2>
      </div>
      <div className="profile-playlists">{children}</div>
    </section>
  );
}

export function OwnProfilePlaylists() {
  const { user } = useAuth();
  const { library, artworkUrlFor } = useSyncedPlaylists();
  const playbackFor = useCatalogPlayback();
  const playlists = library?.staticPlaylists.filter(
    (playlist) => playlist.ownerUserId === user?.id,
  );
  if (!playlists?.length) return null;
  return (
    <PlaylistRows title="Playlists">
      {playlists.map((playlist) => {
        const stats = library?.staticPlaylistStats[playlist.id];
        return (
          <LibraryPlaylistCard
            row
            key={playlist.id}
            playlist={playlist}
            stats={stats}
            artworkUrl={artworkUrlFor(playlist.id)}
            playbackFor={playbackFor}
            detail={formatTrackTotal(getStaticPlaylistTrackCount(playlist, stats))}
          />
        );
      })}
    </PlaylistRows>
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
  const { findSynced } = useSyncedPlaylists();
  const playbackFor = useCatalogPlayback();
  if (!playlists.length) return null;
  return (
    <PlaylistRows title={title}>
      {playlists.map((playlist) => (
        <BrowsePlaylistCard
          row
          key={`${playlist.provider}:${playlist.id}`}
          playlist={playlist}
          playbackFor={playbackFor}
          synced={findSynced(playlist)}
          detail={
            isBlendPlaylist(playlist)
              ? `You and ${name} · ${formatTrackTotal(playlist.trackCount)}`
              : undefined
          }
        />
      ))}
    </PlaylistRows>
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

function profileSong(track: TopPlays["tracks"][number], id: string) {
  return {
    ...track.owned,
    id,
    artistName: track.artist,
    trackName: track.title,
    albumName: track.owned?.album,
    albumMbid: track.owned?.albumMbid || track.albumMbid,
    trackMbid: track.owned?.trackMbid || track.mbid,
  };
}

function ProfileTracks({
  id,
  name,
  tracks,
}: {
  id: string;
  name: string;
  tracks: TopPlays["tracks"];
}) {
  const songMenu = useSongMenu();
  const selectSongs = useSongSelectionMenu();
  const source = { type: "friend-top-tracks", id, label: `${name}'s top tracks` };
  const queueTracks = tracks.map((track) => {
    const rowId = `friend-top:${JSON.stringify([id, track.artist, track.title])}`;
    if (track.owned) {
      return normalizeStreamQueueTrack(track.owned);
    }
    return track.artist.trim() && track.title.trim()
      ? normalizePreviewTrack(
          {
            id: rowId,
            title: track.title,
            artworkUrl:
              track.artworkUrl ??
              (track.albumMbid
                ? `/api/artists/release-group/${track.albumMbid}/cover/image`
                : null),
            preview_url: deezerPreviewSearchPath(track.artist, track.title),
            albumMbid: track.albumMbid,
            trackMbid: track.mbid,
          },
          track.artist,
        )
      : null;
  });
  const queue = fullQueueTracks(queueTracks.filter((track) => track !== null));
  const { playQueue } = useAudioQueueActions();
  const { playback } = useTrackPlayback(source, () => queue);
  const picks = tracks.map((track, index) => {
    const playable = queueTracks[index];
    const key = JSON.stringify([track.artist, track.title]);
    return {
      key,
      track,
      song: profileSong(track, String(playable?.id ?? key)),
      queueTrack: playable,
    };
  });
  const rows = picks.map(({ key, track, song, queueTrack: playable }, index): TrackListRow => {
    const albumId = song.libraryAlbumId || song.albumMbid;
    return {
      key,
      number: index + 1,
      title: track.title,
      subtitle: track.owned ? track.artist : track.artist + " · " + plays(track.plays),
      time: plays(track.plays),
      titleLink: {
        to: albumId
          ? albumPath(albumId, {
              track: song.libraryTrackId || song.trackMbid,
            })
          : searchPath(`${track.artist} ${track.title}`),
      },
      cover: { src: playable?.artwork, label: track.title },
      previewOnly: !track.owned,
      libraryTrackId: track.owned?.libraryTrackId,
      ...playback(playable),
      ...songMenu(song, playable, source),
    };
  });
  return (
    <section className="friend-page__section friend-page__section--tracks">
      <div className="native-library-section-heading">
        <h2>Top tracks</h2>
        {queue.length > 0 && (
          <button
            type="button"
            className="section-show-all profile-play-all"
            onClick={() => playQueue(queue, { source })}
          >
            <Play aria-hidden="true" /> Play all
          </button>
        )}
      </div>
      <TrackList
        label="Top tracks"
        rows={rows}
        variant="compact"
        selectionMenu={selectSongs(picks, source)}
      />
    </section>
  );
}

function ProfileAlbums({ albums }: { albums: TopPlays["albums"] }) {
  const [byTempo, setByTempo] = useState(false);
  const canSort = albums.length > 1 && albums.some((album) => album.bpm);
  const ranked =
    byTempo && canSort
      ? [...albums].sort((a, b) => (a.bpm ?? Infinity) - (b.bpm ?? Infinity))
      : albums;
  return (
    <ChartAlbumsRail
      className="friend-page__section"
      headerActions={
        canSort && (
          <div className="profile-sort" role="group" aria-label="Sort top albums">
            <button
              type="button"
              className="section-show-all"
              aria-pressed={!byTempo}
              onClick={() => setByTempo(false)}
            >
              Plays
            </button>
            <button
              type="button"
              className="section-show-all"
              aria-pressed={byTempo}
              onClick={() => setByTempo(true)}
            >
              Tempo
            </button>
          </div>
        )
      }
      albums={ranked.map((album) => ({
        key: album.libraryKey || album.mbid || JSON.stringify([album.artist, album.title]),
        mbid: album.mbid,
        libraryKey: album.libraryKey,
        name: album.title,
        artistName: album.artist,
        artworkUrl: album.artworkUrl && friendArtSrc(album.artworkUrl, 512),
        detail: (
          <>
            <span className="profile-album-artist">{album.artist}</span>
            {plays(album.plays)}
            {album.bpm && ` · ${album.bpm} BPM`}
          </>
        ),
      }))}
    />
  );
}

export function TopPlayLists({ id, name, top }: { id: string; name: string; top: TopPlays }) {
  const playbackFor = useCatalogPlayback();
  const inLibrary = useArtistLibraryLookup(top.artists);
  const feedback = useArtistTasteFeedback();
  return (
    <>
      {top.artists.length > 0 && (
        <DiscoverRail title="Top artists" className="friend-page__section">
          {top.artists.map((artist) => (
            <ChartArtistCard
              key={artist.name}
              artist={{
                key: artist.name,
                name: artist.name,
                mbid: artist.mbid,
                imageUrl: artist.artworkUrl && friendArtSrc(artist.artworkUrl, 512),
              }}
              subtitle={plays(artist.plays)}
              playbackFor={playbackFor}
              isInLibrary={inLibrary(artist)}
              feedback={feedback}
            />
          ))}
        </DiscoverRail>
      )}
      {top.albums.length > 0 && <ProfileAlbums albums={top.albums} />}
      {top.tracks.length > 0 && <ProfileTracks id={id} name={name} tracks={top.tracks} />}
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
  const { hasFeature } = useAuth();
  if (!stats?.plays) return null;
  return (
    <ProfileTelemetry
      stats={stats}
      listening={hasFeature("profileListening") ? top?.listening : undefined}
      subjectLabel={subjectLabel}
    />
  );
}

function ProfileBanner({ listener, top }: { listener?: Listener | null; top?: TopPlays | null }) {
  const track = listener?.nowPlaying ?? listener?.lastPlayed;
  const art = top?.artists[0]?.artworkUrl ?? track?.artworkUrl;
  const banner = art && friendArtSrc(art, 1024);
  return banner ? (
    <ArtworkImage
      key={banner}
      className="friend-page__banner"
      src={banner}
      loading="eager"
      thumbnail={false}
      alt=""
      onError={(event) => {
        event.currentTarget.hidden = true;
      }}
    />
  ) : null;
}

export function ProfilePage({
  self,
  title,
  action,
  headerRight,
  headerNote,
  listener,
  top,
  busy,
  children,
}: {
  self: boolean;
  title: string;
  action: ReactNode;
  headerRight?: ReactNode;
  headerNote?: ReactNode;
  listener: Listener | null | undefined;
  top: TopPlays | null | undefined;
  busy: boolean;
  children: ReactNode;
}) {
  return (
    <div className="library-page native-library-page friend-page" aria-busy={busy}>
      <header className="native-library-header friend-page__header">
        <ProfileBanner listener={listener} top={top} />
        <div className="native-library-title-row friend-page__title">
          <h1 className="page-title">{title}</h1>
          {action}
        </div>
        {self ? <SelfListening /> : <FriendListening listener={listener} />}
        {headerRight}
        {top?.stats?.plays ? (
          <ProfileTotals stats={top.stats} medianBpm={top.listening?.medianBpm} />
        ) : null}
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
      {showListening ? <ProfileStatsSection top={top} subjectLabel={self ? "You" : name} /> : null}
      <ProfilePlaylists title={shelf.title} name={name} playlists={shelf.playlists} />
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
  const friends = useFriends();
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
      self={self}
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
