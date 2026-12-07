import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useParams } from "react-router";
import { AlertCircle, Users } from "../components/icons";
import StatePanel from "../components/StatePanel";
import { FriendButton } from "../components/FriendButton";
import { useFriends, useLocalPeople } from "../components/PlayerFriends";
import { useAuth } from "../contexts/AuthContext";
import { queryKeys } from "../queryClient";
import { peopleClient } from "../utils/api/clients/people.ts";
import { readApiError } from "../utils/api/errors.ts";
import { BLEND_MIX_PREFIX } from "../../../lib/browsePlaylists.ts";
import type { ProfileRange } from "../../../lib/profileTelemetry.ts";
import {
  hasTopPlays,
  ProfileNotes,
  ProfilePage,
  ProfilePlaylists,
  TopPlayLists,
  useOwnTopPlays,
} from "./FriendPage";
import { ProfileOverlapStrip, ProfileRangeTabs } from "./ProfileTelemetry";

function resolvePersonNote({
  hasPerson,
  self,
  sharing,
  playlistsCount,
  hasBlend,
  name,
}: {
  hasPerson: boolean;
  self: boolean;
  sharing: boolean | undefined;
  playlistsCount: number;
  hasBlend: boolean;
  name: string;
}) {
  if (!hasPerson) return null;
  if (self) {
    return sharing === false
      ? "People on this server don't see your listening. Share it in Profile."
      : null;
  }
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
  const topAvailable = hasTopPlays(person.topPlays);
  return (
    <>
      {!self && topAvailable ? (
        <ProfileOverlapStrip viewer={ownTopPlays} friend={person.topPlays} />
      ) : null}
      {topAvailable ? (
        <TopPlayLists id={`local:${person.username}`} name={name} top={person.topPlays} />
      ) : null}
      <ProfilePlaylists title="Playlists" name={name} playlists={playlists} />
      <ProfileNotes notes={[note, !topAvailable && `No top plays from ${name} yet.`]} />
    </>
  );
}

function usePersonListener(personId: number | undefined) {
  const people = useLocalPeople(true, true);
  const listed = people.data?.people.find((each) => each.id === personId);
  const friends = useFriends(!!listed?.handle, true);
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
  sharing,
}: {
  person: PersonProfile | null;
  username: string;
  currentUserId: number | undefined;
  sharing: boolean | undefined;
}) {
  const name = person?.username ?? username;
  const playlists = person?.playlists ?? [];
  const self = Boolean(person && person.id === currentUserId);
  const hasBlend = playlists.some((playlist) => playlist.id.startsWith(BLEND_MIX_PREFIX));
  const note = resolvePersonNote({
    hasPerson: Boolean(person),
    self,
    sharing,
    playlistsCount: playlists.length,
    hasBlend,
    name,
  });
  return { name, playlists, self, note };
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
    retry: false,
  });
  const person = profile.data ?? null;
  const { listed, listener, sharing } = usePersonListener(person?.id);
  const { name, playlists, self, note } = buildPersonViewModel({
    person,
    username,
    currentUserId: user?.id,
    sharing,
  });
  const own = useOwnTopPlays(Boolean(person) && !self, range);

  return (
    <ProfilePage
      title={name}
      action={listed?.handle ? <FriendButton handle={listed.handle} local /> : null}
      headerRight={person ? <ProfileRangeTabs value={range} onChange={setRange} /> : null}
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
