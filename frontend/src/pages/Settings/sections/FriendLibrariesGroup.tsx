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
import { SettingsGroup, SettingsNote, SettingsRow } from "../SettingsLayout";

const errorMessage = (error: unknown, fallback: string) => {
  const failure = readApiError(error);
  return failure.message || failure.text || fallback;
};

const countLabel = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;

export function FriendLibrariesGroup() {
  const { hasFeature } = useAuth();
  const supported = hasFeature("friendLibraries");
  const { showError } = useServerSettings();
  const query = useFriendLibrariesOverview(supported);
  useWebSocketChannel("library", (message) => {
    if (supported && message?.type === "friend_libraries_updated") void refreshFriendLibraries();
  });
  const [selectedFriend, setSelectedFriend] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removing, setRemoving] = useState<{
    id: string;
    handle: string;
    kind: "connected" | "outgoing";
  } | null>(null);

  if (!supported) return null;

  const data = query.data;
  const eligible = data?.eligibleFriends ?? [];
  const activeSelection = eligible.some((friend) => friend.handle === selectedFriend)
    ? selectedFriend
    : (eligible[0]?.handle ?? "");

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

  const atConnectLimit =
    Boolean(data?.usingConnect) && (data?.outgoing.length ?? 0) >= (data?.connectShareLimit ?? 5);

  return (
    <>
      <SettingsGroup
        title="Friend libraries"
        note="Connect friends' libraries as read-only folders to stream or copy tracks. Offline servers hide automatically."
      >
        {query.isPending ? (
          <SettingsNote>
            <DotLoader size="xs" label="Loading friend libraries" />
          </SettingsNote>
        ) : query.isError ? (
          <SettingsNote tone="warning">
            Couldn&apos;t load friend libraries.{" "}
            <button type="button" className="settings-link" onClick={() => query.refetch()}>
              Try again
            </button>
          </SettingsNote>
        ) : !data ? null : !data.hubAvailable ? (
          <SettingsNote>
            Turn on aurral.org accounts in Settings &gt; Users to connect friend libraries.
          </SettingsNote>
        ) : !data.linked ? (
          <SettingsNote>
            Link your aurral.org account in Profile to share and connect libraries with friends.
          </SettingsNote>
        ) : (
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
                    onClick={() => acceptOffer(offer.id)}
                  >
                    {busyId === `accept:${offer.id}` ? <DotLoader size="xs" label={null} /> : null}
                    Accept
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={busyId !== null}
                    onClick={() => void removeShare(offer.id)}
                  >
                    Decline
                  </button>
                </div>
              </SettingsRow>
            ))}

            {data.connected.map((friend) => {
              const offline = friend.status === "offline";
              const help =
                friend.status === "syncing"
                  ? "Syncing catalog…"
                  : offline
                    ? "Offline · Hidden from Library"
                    : `${countLabel(friend.trackCount, "track")} · Online`;
              return (
                <SettingsRow
                  key={friend.id}
                  label={
                    <span className="friend-settings-label">
                      <FriendDot colorSlot={friend.colorSlot} dimmed={offline} />
                      <span>@{friend.handle}</span>
                    </span>
                  }
                  help={help}
                >
                  <div className="friend-settings-actions">
                    <TooltipButton
                      className="btn btn-ghost btn-icon"
                      label={`Sync @${friend.handle}`}
                      disabled={busyId !== null}
                      onClick={() => syncFriend(friend.id)}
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
                        setRemoving({ id: friend.id, handle: friend.handle, kind: "connected" })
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

            <SettingsRow
              label="Share your library"
              help={
                !data.canHostTunnel
                  ? "Install cloudflared or enable Aurral Connect so friends can reach this server."
                  : data.usingConnect
                    ? `Using Aurral Connect (${data.outgoing.length} / ${data.connectShareLimit} friends). Friends must accept before connecting.`
                    : "Friends you share with can stream or copy tracks once they accept."
              }
              stack
            >
              {eligible.length > 0 ? (
                <div className="friend-settings-add">
                  <Select
                    className="input friend-settings-select"
                    aria-label="Choose friend to share with"
                    value={activeSelection}
                    options={eligible.map((friend) => ({
                      value: friend.handle,
                      label: `@${friend.handle}`,
                    }))}
                    onChange={setSelectedFriend}
                    disabled={!data.canHostTunnel || atConnectLimit || busyId !== null}
                  />
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={
                      !activeSelection || !data.canHostTunnel || atConnectLimit || busyId !== null
                    }
                    onClick={offerShare}
                  >
                    {busyId === `offer:${activeSelection}` ? (
                      <DotLoader size="xs" label={null} />
                    ) : null}
                    Share library
                  </button>
                </div>
              ) : (
                <SettingsNote>
                  {data.outgoing.length > 0
                    ? "You're already sharing with all of your mutual friends."
                    : "Add mutual friends on your Profile page to share your library."}
                </SettingsNote>
              )}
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
                    setRemoving({ id: share.id, handle: share.handle, kind: "outgoing" })
                  }
                >
                  Stop sharing
                </button>
              </SettingsRow>
            ))}
          </>
        )}
      </SettingsGroup>

      <ConfirmModal
        open={Boolean(removing)}
        title={
          removing?.kind === "connected"
            ? `Remove @${removing.handle}'s library?`
            : `Stop sharing with @${removing?.handle ?? ""}?`
        }
        body={
          removing?.kind === "connected"
            ? `Tracks from @${removing.handle} will leave your Library. Anything you already copied stays.`
            : `@${removing?.handle ?? ""} will lose access to stream or copy from your Library immediately.`
        }
        confirmLabel={removing?.kind === "connected" ? "Remove" : "Stop sharing"}
        tone="danger"
        busyLabel={removing?.kind === "connected" ? "Removing…" : "Stopping…"}
        busy={removing ? busyId === `remove:${removing.id}` : false}
        onConfirm={() => {
          if (removing) void removeShare(removing.id);
        }}
        onCancel={() => setRemoving(null)}
      />
    </>
  );
}
