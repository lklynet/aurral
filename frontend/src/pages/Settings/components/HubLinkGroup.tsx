import { useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../components/ConfirmModal";
import PillToggle from "../../../components/PillToggle";
import { FriendsDialog } from "../../../components/PlayerFriends";
import { useAuth } from "../../../contexts/AuthContext";
import { useAurralAccount } from "../../../contexts/AurralAccountContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { hubLinkClient } from "../../../utils/api/clients/hubLink.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { isReauthRequiredError, promptReauth } from "../../../utils/reauth.ts";
import { SettingsGroup, SettingsNote, SettingsRow } from "../SettingsLayout";

type HubLink = InferResponseType<typeof hubLinkClient.$get, 200>;

const POLL_MS = 5000;

const clockTime = (time: number) =>
  new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

const shortDate = (time: number) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });

function useHubLinkStatus() {
  const { user } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const queryKey = queryKeys.hubLink(user?.id);
  const status = useQuery({
    queryKey,
    queryFn: ({ signal }) => parseResponse(hubLinkClient.$get({}, { init: { signal } })),
    refetchInterval: (query) => (query.state.data?.state === "pending" ? POLL_MS : false),
  });

  const duplicateError =
    status.data && "error" in status.data && status.data.error === "duplicate_account";
  useEffect(() => {
    if (duplicateError) {
      showError("That aurral.org account is already linked to another user on this server.");
    }
  }, [duplicateError, showError]);

  const settle = (next: HubLink) => {
    queryClient.setQueryData(queryKey, next);
    void queryClient.invalidateQueries({ queryKey: queryKeys.friends(user?.id) });
  };
  const cancel = useMutation({
    mutationFn: () => parseResponse(hubLinkClient.$delete()),
    onSuccess: settle,
    onError: (error) => {
      const apiErr = readApiError(error);
      showError(apiErr.message || apiErr.error || "Couldn't cancel.");
    },
  });
  return { status, settle, cancel, queryKey };
}

export function HubLinkStartRow({
  label,
  help,
  primary = false,
  showWizard = true,
}: {
  label: string;
  help: ReactNode;
  primary?: boolean;
  showWizard?: boolean;
}) {
  const { linkServerAccount } = useAurralAccount();
  const { status, cancel } = useHubLinkStatus();
  const [linking, setLinking] = useState(false);
  const link = status.data;

  const handleLink = async () => {
    if (linking) return;
    setLinking(true);
    try {
      await linkServerAccount({ hubOrigin: link?.origin, showWizard });
    } finally {
      setLinking(false);
    }
  };

  if (link?.state === "pending") {
    const host = new URL(link.origin).host;
    return (
      <SettingsRow
        label={link.code}
        help={`Waiting for approval on ${host}. Expires at ${clockTime(link.expiresAt)}.`}
      >
        <>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={linking}
            onClick={() => void handleLink()}
          >
            Sign in to Aurral
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate()}
          >
            Cancel
          </button>
        </>
      </SettingsRow>
    );
  }
  if (link?.state !== "none") return null;
  return (
    <SettingsRow label={label} help={help}>
      <button
        type="button"
        className={`btn ${primary ? "btn-primary" : "btn-secondary"} btn-sm`}
        disabled={linking}
        onClick={() => void handleLink()}
      >
        Sign in to Aurral
      </button>
    </SettingsRow>
  );
}

type LinkedHubStatus = Extract<
  NonNullable<ReturnType<typeof useHubLinkStatus>["status"]["data"]>,
  { state: "linked" | "broken" }
>;

function HubLinkConnectedRows({
  link,
  host,
  signInRequired,
  relinking,
  onRelink,
  onManageAccount,
  onConfirmUnlink,
  onEnableSignIn,
  enablingSignIn,
  onManageFriends,
  sharingChecked,
  sharingDisabled,
  onToggleSharing,
}: {
  link: LinkedHubStatus;
  host: string;
  signInRequired: boolean;
  relinking: boolean;
  onRelink: () => void;
  onManageAccount: () => void;
  onConfirmUnlink: () => void;
  onEnableSignIn: () => void;
  enablingSignIn: boolean;
  onManageFriends: () => void;
  sharingChecked: boolean;
  sharingDisabled: boolean;
  onToggleSharing: (shared: boolean) => void;
}) {
  const isLinkedAvailable = link.state === "linked" && link.available;
  return (
    <>
      <SettingsRow
        label={`@${link.handle}`}
        help={
          link.state === "broken"
            ? `${host} no longer accepts this link.`
            : `Linked ${shortDate(link.linkedAt)}`
        }
        tone={link.state === "broken" ? "error" : undefined}
      >
        <>
          {link.state === "broken" && link.available ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={relinking}
              onClick={onRelink}
            >
              Relink
            </button>
          ) : (
            <button type="button" className="btn btn-secondary btn-sm" onClick={onManageAccount}>
              Manage account
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={signInRequired}
            onClick={onConfirmUnlink}
          >
            Unlink
          </button>
        </>
      </SettingsRow>
      {signInRequired ? (
        <SettingsNote tone="warning">
          Set a password before unlinking. It&apos;s how you&apos;ll sign in here after.
        </SettingsNote>
      ) : null}
      {isLinkedAvailable && !link.allowSignIn ? (
        <SettingsRow
          label="Sign in to this server"
          help={`Off from an earlier link. Allow @${link.handle} to sign in to this server without a password.`}
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={enablingSignIn}
            onClick={onEnableSignIn}
          >
            Allow sign-in
          </button>
        </SettingsRow>
      ) : null}
      {isLinkedAvailable ? (
        <SettingsRow label="Friends" help="Add friends and answer requests.">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onManageFriends}>
            Manage
          </button>
        </SettingsRow>
      ) : null}
      <SettingsRow
        label="Share with friends"
        help="What you're playing and your top 100 tracks from the last 30 days, for your profile and Blends."
      >
        <PillToggle
          id="hub-share-listening"
          checked={sharingChecked}
          disabled={sharingDisabled}
          aria-label="Share with friends"
          onChange={(event) => onToggleSharing(event.target.checked)}
        />
      </SettingsRow>
    </>
  );
}

export function HubLinkGroup() {
  const { user } = useAuth();
  const { linkServerAccount, openManageAccount } = useAurralAccount();
  const { showError, showSuccess } = useToast();
  const queryClient = useQueryClient();
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [managingFriends, setManagingFriends] = useState(false);
  const [relinking, setRelinking] = useState(false);
  const { status, settle, queryKey } = useHubLinkStatus();
  const share = useMutation({
    mutationFn: (shared: boolean) =>
      parseResponse(hubLinkClient.sharing.$put({ json: { shared } })),
    onSuccess: (next) => queryClient.setQueryData(queryKey, next),
    onError: (error) => showError(readApiError(error).error || "Couldn't reach aurral.org."),
  });
  const enableSignIn = useMutation({
    mutationFn: async () => {
      try {
        return await parseResponse(hubLinkClient["sign-in"].$put({ json: { allowSignIn: true } }));
      } catch (err) {
        if (!isReauthRequiredError(err)) throw err;
        if (!(await promptReauth(err))) return null;
        return parseResponse(hubLinkClient["sign-in"].$put({ json: { allowSignIn: true } }));
      }
    },
    onSuccess: (next) => {
      if (next) queryClient.setQueryData(queryKey, next);
    },
    onError: (error) => {
      const apiErr = readApiError(error);
      showError(apiErr.message || apiErr.error || "Couldn't update sign-in setting.");
    },
  });
  const unlink = useMutation({
    mutationFn: (_handle: string | null) => parseResponse(hubLinkClient.$delete()),
    onSuccess: (next, handle) => {
      settle(next);
      void queryClient.invalidateQueries({ queryKey: queryKeys.publicPlaylists(user?.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.communityPlaylists(user?.id) });
      setConfirmUnlink(false);
      if (handle) showSuccess(`Unlinked @${handle}.`);
    },
    onError: (error) => {
      const apiErr = readApiError(error);
      showError(apiErr.message || apiErr.error || "Couldn't unlink.");
    },
  });

  const link = status.data;
  if (!link) return null;
  const linkedLink = link.state === "linked" || link.state === "broken" ? link : null;
  if (!link.available && !linkedLink) return null;
  const host = new URL(link.origin).host;
  const signInRequired = link.state === "linked" && link.allowSignIn && !link.canRemoveSignIn;

  return (
    <SettingsGroup title="Aurral account">
      <HubLinkStartRow
        label="Not linked"
        help="Free and optional. Separate from your local server login — lets you sign in with Aurral, add friends, and turn on Aurral Connect."
      />
      {linkedLink ? (
        <HubLinkConnectedRows
          link={linkedLink}
          host={host}
          signInRequired={signInRequired}
          relinking={relinking}
          onRelink={() => {
            setRelinking(true);
            void linkServerAccount({ hubOrigin: linkedLink.origin, forceFresh: true }).finally(() =>
              setRelinking(false),
            );
          }}
          onManageAccount={() => openManageAccount({ hubOrigin: linkedLink.origin })}
          onConfirmUnlink={() => setConfirmUnlink(true)}
          onEnableSignIn={() => enableSignIn.mutate()}
          enablingSignIn={enableSignIn.isPending}
          onManageFriends={() => setManagingFriends(true)}
          sharingChecked={share.isPending ? share.variables : linkedLink.sharing}
          sharingDisabled={share.isPending}
          onToggleSharing={(shared) => share.mutate(shared)}
        />
      ) : null}
      <FriendsDialog open={managingFriends} onClose={() => setManagingFriends(false)} />
      <ConfirmModal
        open={confirmUnlink}
        title={linkedLink ? `Unlink @${linkedLink.handle}?` : "Unlink?"}
        body={buildUnlinkConfirmBody(link.publicPlaylists)}
        confirmLabel="Unlink"
        busyLabel="Unlinking…"
        tone="danger"
        busy={unlink.isPending}
        onCancel={() => setConfirmUnlink(false)}
        onConfirm={() => unlink.mutate(linkedLink ? linkedLink.handle : null)}
      />
    </SettingsGroup>
  );
}

function buildUnlinkConfirmBody(publicPlaylists: number) {
  let playlistsNote = "";
  if (publicPlaylists === 1) {
    playlistsNote = " Your public playlist stops being public.";
  } else if (publicPlaylists > 1) {
    playlistsNote = ` Your ${publicPlaylists} public playlists stop being public.`;
  }
  return `This server can no longer publish as you on aurral.org.${playlistsNote} You can link again anytime.`;
}
