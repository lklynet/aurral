import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useParams } from "react-router";
import { AlertCircle, Users } from "../components/icons";
import StatePanel from "../components/StatePanel";
import { FriendButton } from "../components/FriendButton";
import { useLocalPeople } from "../components/PlayerFriends";
import { useFriends } from "../hooks/useFriends";
import { useAuth } from "../contexts/AuthContext";
import { SettingsLink } from "../navigation/settingsRoute";
import { queryKeys } from "../queryClient";
import { peopleClient } from "../utils/api/clients/people.ts";
import { readApiError } from "../utils/api/errors.ts";
import type { ProfileRange } from "../../../lib/profileTelemetry.ts";
import {
  hasTopPlays,
  ProfileBlendButton,
  ProfileNotes,
  OwnProfilePlaylists,
  ProfilePage,
  ProfilePlaylists,
  ProfileStatsSection,
  splitBlendPlaylist,
  TopPlayLists,
  useOwnTopPlays,
} from "./FriendPage";
import { ProfileOverlapStrip, ProfileRangeTabs } from "./ProfileTelemetry";

function resolvePersonNote({
  hasPerson,
  self,
  playlistsCount,
  hasBlend,
  name,
}: {
  hasPerson: boolean;
  self: boolean;
  playlistsCount: number;
  hasBlend: boolean;
  name: string;
}) {
  if (!hasPerson || self) return null;
  if (!playlistsCount) {
    return `Playlists from ${name}'s listening fill in once they play a few more tracks.`;
  }
  if (!hasBlend) {
    return `Your Blend with ${name} fills in once you both play a few more tracks.`;
  }
  if (playlistsCount === 1) {
    return `${name}'s tracks fills in once they play a few more tracks.`;
  }
  return null;
}

type PersonProfile = Awaited<
  ReturnType<typeof parseResponse<Awaited<ReturnType<(typeof peopleClient)[":username"]["$get"]>>>>
>;

function PersonProfileContent({
  person,
  self,
  name,
  ownTopPlays,
  playlists,
  note,
}: {
  person: PersonProfile;
  self: boolean;
  name: string;
  ownTopPlays: Parameters<typeof hasTopPlays>[0];
  playlists: Parameters<typeof ProfilePlaylists>[0]["playlists"];
  note: string | null;
}) {
  const topAvailable = hasTopPlays(person.topPlays);
  const { blend, rest } = splitBlendPlaylist(playlists);
  const shelfPlaylists = !self && blend ? rest : playlists;
  return (
    <>
      {!self && (topAvailable || blend) ? (
        <ProfileOverlapStrip
          viewer={ownTopPlays}
          friend={person.topPlays}
          blendAction={blend ? <ProfileBlendButton playlist={blend} /> : undefined}
        />
      ) : null}
      {topAvailable ? (
        <TopPlayLists id={`local:${person.username}`} name={name} top={person.topPlays} />
      ) : null}
      {topAvailable ? (
        <ProfileStatsSection top={person.topPlays} subjectLabel={self ? "You" : name} />
      ) : null}
      {self ? (
        <OwnProfilePlaylists />
      ) : (
        <ProfilePlaylists title="Playlists" name={name} playlists={shelfPlaylists} />
      )}
      <ProfileNotes notes={[note, !topAvailable && `No top plays from ${name} yet.`]} />
    </>
  );
}

function PersonProfileBody({
  isError,
  error,
  username,
  isFetching,
  onRetry,
  person,
  self,
  name,
  ownTopPlays,
  playlists,
  note,
}: {
  isError: boolean;
  error: Error | null;
  username: string;
  isFetching: boolean;
  onRetry: () => void;
  person: PersonProfile | null;
  self: boolean;
  name: string;
  ownTopPlays: Parameters<typeof hasTopPlays>[0];
  playlists: Parameters<typeof ProfilePlaylists>[0]["playlists"];
  note: string | null;
}) {
  if (isError) {
    if (readApiError(error).status === 404) {
      return <StatePanel icon={<Users />} title={`${username} isn't sharing listening with you`} />;
    }
    return (
      <StatePanel
        icon={<AlertCircle />}
        title={`Couldn't load ${username}`}
        role="alert"
        onRetry={onRetry}
        retrying={isFetching}
      />
    );
  }
  if (!person) return null;
  return (
    <PersonProfileContent
      person={person}
      self={self}
      name={name}
      ownTopPlays={ownTopPlays}
      playlists={playlists}
      note={note}
    />
  );
}

function usePersonListener(personId: number | undefined) {
  const people = useLocalPeople(true, true);
  const listed = people.data?.people.find((each) => each.id === personId);
  const friends = useFriends(!!listed?.handle);
  const hubFriend =
    friends.data?.state === "linked"
      ? friends.data.friends.find((friend) => friend.handle === listed?.handle)
      : null;
  const listener = listed?.nowPlaying || !hubFriend?.nowPlaying ? listed : hubFriend;
  return { listed, listener, sharing: people.data?.sharing };
}

function buildPersonViewModel({
  person,
  username,
  currentUserId,
}: {
  person: PersonProfile | null;
  username: string;
  currentUserId: number | undefined;
}) {
  const name = person?.username ?? username;
  const playlists = person?.playlists ?? [];
  const self = Boolean(person && person.id === currentUserId);
  const { blend } = splitBlendPlaylist(playlists);
  const note = resolvePersonNote({
    hasPerson: Boolean(person),
    self,
    playlistsCount: playlists.length,
    hasBlend: Boolean(blend),
    name,
  });
  return { name, playlists, self, note };
}

function resolvePersonHeaderNote(self: boolean, sharing: boolean | undefined) {
  if (!self || sharing !== false) return null;
  return (
    <>
      People on this server don&apos;t see your listening.{" "}
      <SettingsLink className="profile-overlap__link" to="profile">
        Share it in Profile
      </SettingsLink>
      .
    </>
  );
}

export default function PersonPage() {
  const { username = "" } = useParams();
  const { user } = useAuth();
  const [range, setRange] = useState<ProfileRange>("30d");
  const profile = useQuery({
    queryKey: queryKeys.person(user?.id, username, range),
    queryFn: ({ signal }) =>
      parseResponse(
        peopleClient[":username"].$get(
          { param: { username: encodeURIComponent(username) }, query: { range } },
          { init: { signal } },
        ),
      ),
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === username ? previous : undefined,
    retry: false,
  });
  const person = profile.data ?? null;
  const { listed, listener, sharing } = usePersonListener(person?.id);
  const { name, playlists, self, note } = buildPersonViewModel({
    person,
    username,
    currentUserId: user?.id,
  });
  const own = useOwnTopPlays(Boolean(person) && !self, range);

  return (
    <ProfilePage
      self={self}
      title={name}
      action={listed?.handle ? <FriendButton handle={listed.handle} local /> : null}
      headerRight={person ? <ProfileRangeTabs value={range} onChange={setRange} /> : null}
      headerNote={resolvePersonHeaderNote(self, sharing)}
      listener={listener}
      top={person?.topPlays}
      busy={profile.isPending}
    >
      <PersonProfileBody
        isError={profile.isError}
        error={profile.error}
        username={username}
        isFetching={profile.isFetching}
        onRetry={() => void profile.refetch()}
        person={person}
        self={self}
        name={name}
        ownTopPlays={own.data?.topPlays}
        playlists={playlists}
        note={note}
      />
    </ProfilePage>
  );
}
