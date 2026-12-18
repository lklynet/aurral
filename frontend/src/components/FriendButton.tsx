import { useState } from "react";
import { ConfirmModal } from "./ConfirmModal";
import { Check, Clock, Plus, X } from "./icons";
import { useFriendActions, useHubLink } from "./PlayerFriends";
import { useFriends } from "../hooks/useFriends";
import TooltipButton from "./TooltipButton";
import { SettingsLink } from "../navigation/settingsRoute";

function FriendUnlinkButton({
  handle,
  local,
  remove,
}: {
  handle: string;
  local: boolean;
  remove: ReturnType<typeof useFriendActions>["remove"];
}) {
  const [confirming, setConfirming] = useState(false);
  const name = `@${handle}`;
  return (
    <>
      <TooltipButton
        label="Unfriend"
        tooltipPlacement="top"
        tooltipDelay={0}
        className="btn btn-ghost btn-icon friend-button__action--added friend-button__action--swap"
        onClick={() => setConfirming(true)}
      >
        <Check className="friend-button__icon--rest" aria-hidden="true" />
        <X className="friend-button__icon--hover" aria-hidden="true" />
      </TooltipButton>
      <ConfirmModal
        open={confirming}
        title={`Remove ${name}?`}
        body={
          local
            ? "You'll stop being friends on aurral.org. You still see each other on this server."
            : "You'll stop seeing each other's listening."
        }
        confirmLabel="Remove"
        busyLabel="Removing"
        busy={remove.isPending}
        onCancel={() => setConfirming(false)}
        onConfirm={() =>
          remove.mutate(
            { handle, done: `Removed ${name}.` },
            { onSuccess: () => setConfirming(false) },
          )
        }
      />
    </>
  );
}

function UnlinkedFriendAction({ state, local }: { state: "broken" | "none"; local: boolean }) {
  if (local) return null;
  return (
    <SettingsLink to="profile" className="btn btn-secondary btn-sm">
      {state === "broken" ? "Relink aurral.org to add" : "Link aurral.org to add"}
    </SettingsLink>
  );
}

export function FriendButton({ handle, local = false }: { handle: string; local?: boolean }) {
  const friends = useFriends();
  const link = useHubLink();
  const { add, remove, busy } = useFriendActions();
  const data = friends.data;
  if (!data || !link.data || data.state === "off") return null;
  if (data.state !== "linked") {
    return <UnlinkedFriendAction state={data.state} local={local} />;
  }
  if (link.data.state === "linked" && link.data.handle === handle) return null;
  const has = (rows: { handle: string }[]) => rows.some((row) => row.handle === handle);
  const name = `@${handle}`;

  if (has(data.friends)) {
    return <FriendUnlinkButton handle={handle} local={local} remove={remove} />;
  }
  if (has(data.incoming)) {
    return (
      <span className="friend-button">
        <span className="friend-button__note">Wants to be friends</span>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={busy}
          onClick={() => add.mutate(handle)}
        >
          Accept
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={() => remove.mutate({ handle, done: `Declined ${name}.` })}
        >
          Decline
        </button>
      </span>
    );
  }
  if (has(data.outgoing)) {
    return (
      <TooltipButton
        label="Cancel request"
        tooltipPlacement="top"
        tooltipDelay={0}
        className="btn btn-ghost btn-icon friend-button__action--swap"
        disabled={busy}
        onClick={() => remove.mutate({ handle, done: `Canceled your request to ${name}.` })}
      >
        <Clock className="friend-button__icon--rest" aria-hidden="true" />
        <X className="friend-button__icon--hover" aria-hidden="true" />
      </TooltipButton>
    );
  }
  return (
    <TooltipButton
      label="Add friend"
      tooltipPlacement="top"
      className="btn btn-ghost btn-icon"
      disabled={busy}
      onClick={() => add.mutate(handle)}
    >
      <Plus aria-hidden="true" />
    </TooltipButton>
  );
}
