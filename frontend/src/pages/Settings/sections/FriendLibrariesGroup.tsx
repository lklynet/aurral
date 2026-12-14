import { useState } from "react";
import { parseResponse } from "hono/client";
import { RefreshCw, Trash2 } from "../../../components/icons";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { DotLoader } from "../../../components/DotLoader";
import { FriendDot } from "../../../components/FriendSourceDot";
import { Select } from "../../../components/Select";
import TooltipButton from "../../../components/TooltipButton";
import { useAuth } from "../../../contexts/AuthContext";
import {
  refreshFriendLibraries,
  useFriendLibrariesOverview,
} from "../../../hooks/useFriendLibraries.ts";
import { useWebSocketChannel } from "../../../hooks/useWebSocket";
import { friendLibrariesClient } from "../../../utils/api/clients/friendLibraries.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { useServerSettings } from "../SettingsProviders";
import { SettingsGroup, SettingsNote, SettingsRow, SettingsServiceRow } from "../SettingsLayout";

const errorMessage = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.message || failure.text || fallback;
};

const countLabel = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

type FriendOverviewData = NonNullable<ReturnType<typeof useFriendLibrariesOverview>["data"]>;
type RemovingShare = {
  id: string;
  handle: string;
  kind: "connected" | "outgoing";
};

function formatConnectedFriendHelp(friend: FriendOverviewData["connected"][number]) {
  if (friend.status === "syncing") return "Syncing catalog…";
  if (friend.status === "offline") return "Offline · Hidden from Library";
  return `${countLabel(friend.trackCount, "track")} · Online`;
}

function formatShareLibraryHelp(data: FriendOverviewData) {
  if (!data.canHostTunnel) {
    return "Install cloudflared or enable Aurral Connect so friends can reach this server.";
  }
  if (data.usingConnect) {
    return `Using Aurral Connect (${data.outgoing.length} / ${data.connectShareLimit} friends). Friends must accept before connecting.`;
  }
  return "Friends you share with can stream or copy tracks once they accept.";
}

function ShareLibraryControl({
  data,
  eligible,
  activeSelection,
  atConnectLimit,
  busyId,
  onSelectFriend,
  onOfferShare,
}: {
  data: FriendOverviewData;
  eligible: FriendOverviewData["eligibleFriends"];
  activeSelection: string;
  atConnectLimit: boolean;
  busyId: string | null;
  onSelectFriend: (handle: string) => void;
  onOfferShare: () => void;
}) {
  if (eligible.length === 0) {
    return (
      <SettingsNote>
        {data.outgoing.length > 0
          ? "You're already sharing with all of your mutual friends."
          : "Add mutual friends on your Profile page to share your library."}
      </SettingsNote>
    );
  }
  const controlsDisabled = !data.canHostTunnel || atConnectLimit || busyId !== null;
  return (
    <div className="friend-settings-add">
      <Select
        className="input friend-settings-select"
        aria-label="Choose friend to share with"
        value={activeSelection}
        options={eligible.map((friend) => ({
          value: friend.handle,
          label: `@${friend.handle}`,
        }))}
        onChange={onSelectFriend}
        disabled={controlsDisabled}
      />
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={!activeSelection || controlsDisabled}
        onClick={onOfferShare}
      >
        {busyId === `offer:${activeSelection}` ? <DotLoader size="xs" label={null} /> : null}
        Share library
      </button>
    </div>
  );
}

function FriendLibrariesBody({
  query,
  busyId,
  activeSelection,
  atConnectLimit,
  onSelectFriend,
  onOfferShare,
  onAcceptOffer,
  onDeclineOffer,
  onSyncFriend,
  onRequestRemove,
}: {
  query: ReturnType<typeof useFriendLibrariesOverview>;
  busyId: string | null;
  activeSelection: string;
  atConnectLimit: boolean;
  onSelectFriend: (handle: string) => void;
  onOfferShare: () => void;
  onAcceptOffer: (grantId: string) => void;
  onDeclineOffer: (grantId: string) => void;
  onSyncFriend: (grantId: string) => void;
  onRequestRemove: (target: RemovingShare) => void;
}) {
  if (query.isPending) {
    return (
      <SettingsNote>
        <DotLoader size="xs" label="Loading friend libraries" />
      </SettingsNote>
    );
  }
  if (query.isError) {
    return (
      <SettingsNote tone="warning">
        Couldn&apos;t load friend libraries.{" "}
        <button type="button" className="settings-link" onClick={() => query.refetch()}>
          Try again
        </button>
      </SettingsNote>
    );
  }
  const data = query.data;
  if (!data.hubAvailable) {
    return (
      <SettingsNote>
        Turn on Aurral accounts in Settings &gt; Users to connect friend libraries.
      </SettingsNote>
    );
  }
  if (!data.linked) {
    return (
      <SettingsNote>
        Link your Aurral account in Profile to share and connect libraries with friends.
      </SettingsNote>
    );
  }

  return (
    <>
      {data.pendingIncoming.map((offer) => (
        <SettingsRow
          key={offer.id}
          label={`@${offer.handle}`}
          help="Shared their library with you. Accept to mount it as a read-only folder."
        >
          <div className="friend-settings-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busyId !== null}
              onClick={() => onAcceptOffer(offer.id)}
            >
              {busyId === `accept:${offer.id}` ? <DotLoader size="xs" label={null} /> : null}
              Accept
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busyId !== null}
              onClick={() => onDeclineOffer(offer.id)}
            >
              Decline
            </button>
          </div>
        </SettingsRow>
      ))}

      {data.connected.map((friend) => {
        const offline = friend.status === "offline";
        return (
          <SettingsRow
            key={friend.id}
            label={
              <span className="friend-settings-label">
                <FriendDot colorSlot={friend.colorSlot} dimmed={offline} />
                <span>@{friend.handle}</span>
              </span>
            }
            help={formatConnectedFriendHelp(friend)}
          >
            <div className="friend-settings-actions">
              <TooltipButton
                className="btn btn-ghost btn-icon"
                label={`Sync @${friend.handle}`}
                disabled={busyId !== null}
                onClick={() => onSyncFriend(friend.id)}
              >
                {busyId === `sync:${friend.id}` ? (
                  <DotLoader size="xs" label={null} />
                ) : (
                  <RefreshCw aria-hidden="true" />
                )}
              </TooltipButton>
              <TooltipButton
                className="btn btn-ghost btn-icon"
                label={`Remove @${friend.handle}`}
                disabled={busyId !== null}
                onClick={() =>
                  onRequestRemove({ id: friend.id, handle: friend.handle, kind: "connected" })
                }
              >
                <Trash2 aria-hidden="true" />
              </TooltipButton>
            </div>
          </SettingsRow>
        );
      })}

      {data.connected.length === 0 && data.pendingIncoming.length === 0 ? (
        <SettingsNote>No friend libraries connected yet.</SettingsNote>
      ) : null}

      <SettingsRow label="Share your library" help={formatShareLibraryHelp(data)} stack>
        <ShareLibraryControl
          data={data}
          eligible={data.eligibleFriends}
          activeSelection={activeSelection}
          atConnectLimit={atConnectLimit}
          busyId={busyId}
          onSelectFriend={onSelectFriend}
          onOfferShare={onOfferShare}
        />
      </SettingsRow>

      {data.outgoing.map((share) => (
        <SettingsRow
          key={share.id}
          label={`Shared with @${share.handle}`}
          help={share.accepted ? "Connected" : "Pending acceptance"}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busyId !== null}
            onClick={() =>
              onRequestRemove({ id: share.id, handle: share.handle, kind: "outgoing" })
            }
          >
            Stop sharing
          </button>
        </SettingsRow>
      ))}
    </>
  );
}

function FriendLibraryRemoveModal({
  removing,
  busyId,
  onConfirm,
  onCancel,
}: {
  removing: RemovingShare | null;
  busyId: string | null;
  onConfirm: (id: string) => void;
  onCancel: () => void;
}) {
  const isConnected = removing?.kind === "connected";
  const handle = removing?.handle ?? "";
  return (
    <ConfirmModal
      open={Boolean(removing)}
      title={isConnected ? `Remove @${handle}'s library?` : `Stop sharing with @${handle}?`}
      body={
        isConnected
          ? `Tracks from @${handle} will leave your Library. Anything you already copied stays.`
          : `@${handle} will lose access to stream or copy from your Library immediately.`
      }
      confirmLabel={isConnected ? "Remove" : "Stop sharing"}
      tone="danger"
      busyLabel={isConnected ? "Removing…" : "Stopping…"}
      busy={removing ? busyId === `remove:${removing.id}` : false}
      onConfirm={() => {
        if (removing) onConfirm(removing.id);
      }}
      onCancel={onCancel}
    />
  );
}

function resolveActiveFriendSelection(
  eligible: FriendOverviewData["eligibleFriends"],
  selectedFriend: string,
) {
  return eligible.some((friend) => friend.handle === selectedFriend)
    ? selectedFriend
    : (eligible[0]?.handle ?? "");
}

function isAtConnectShareLimit(data: FriendOverviewData | undefined) {
  if (!data?.usingConnect) return false;
  return data.outgoing.length >= data.connectShareLimit;
}

function useFriendSettings() {
  const { hasFeature } = useAuth();
  const supported = hasFeature("friendLibraries");
  const query = useFriendLibrariesOverview(supported);
  useWebSocketChannel("library", (message) => {
    if (supported && message.type === "friend_libraries_updated") void refreshFriendLibraries();
  });
  return { supported, query };
}

export function FriendLibrariesRow() {
  const { supported, query } = useFriendSettings();
  if (!supported) return null;
  const data = query.data;
  const pending = data?.pendingIncoming.length;
  const connected = data?.connected.length;
  const count = connected ? `${connected} connected` : null;
  const label = pending ? countLabel(pending, "invitation") : count;
  return (
    <SettingsServiceRow
      to="library/friends"
      name="Friend libraries"
      status={label ? { label } : null}
    />
  );
}

export function FriendLibrariesGroup() {
  const { query } = useFriendSettings();
  const { showError } = useServerSettings();
  const [selectedFriend, setSelectedFriend] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<RemovingShare | null>(null);

  const data = query.data;
  const eligible = data?.eligibleFriends ?? [];
  const activeSelection = resolveActiveFriendSelection(eligible, selectedFriend);

  const runAction = async (id: string, work: () => Promise<void>, fallback: string) => {
    setBusyId(id);
    try {
      await work();
      await refreshFriendLibraries();
    } catch (error) {
      showError(errorMessage(error, fallback));
    } finally {
      setBusyId(null);
    }
  };

  const offerShare = () => {
    if (!activeSelection) return;
    void runAction(
      `offer:${activeSelection}`,
      async () => {
        await parseResponse(
          friendLibrariesClient.share[":handle"].$put({ param: { handle: activeSelection } }),
        );
        setSelectedFriend("");
      },
      "Could not share your library with this friend.",
    );
  };

  const acceptOffer = (grantId: string) => {
    void runAction(
      `accept:${grantId}`,
      async () => {
        await parseResponse(friendLibrariesClient[":grantId"].accept.$post({ param: { grantId } }));
      },
      "Could not accept this friend's library.",
    );
  };

  const syncFriend = (grantId: string) => {
    void runAction(
      `sync:${grantId}`,
      async () => {
        await parseResponse(friendLibrariesClient[":grantId"].sync.$post({ param: { grantId } }));
      },
      "Could not refresh this friend's library.",
    );
  };

  const removeShare = async (grantId: string) => {
    await runAction(
      `remove:${grantId}`,
      async () => {
        await parseResponse(friendLibrariesClient[":grantId"].$delete({ param: { grantId } }));
      },
      "Could not remove this friend library.",
    );
    setRemoving(null);
  };

  const atConnectLimit = isAtConnectShareLimit(data);

  return (
    <>
      <SettingsGroup note="Connect friends' libraries as read-only folders to stream or copy tracks. Offline servers hide automatically.">
        <FriendLibrariesBody
          query={query}
          busyId={busyId}
          activeSelection={activeSelection}
          atConnectLimit={atConnectLimit}
          onSelectFriend={setSelectedFriend}
          onOfferShare={offerShare}
          onAcceptOffer={acceptOffer}
          onDeclineOffer={(id) => void removeShare(id)}
          onSyncFriend={syncFriend}
          onRequestRemove={setRemoving}
        />
      </SettingsGroup>

      <FriendLibraryRemoveModal
        removing={removing}
        busyId={busyId}
        onConfirm={(id) => void removeShare(id)}
        onCancel={() => setRemoving(null)}
      />
    </>
  );
}
