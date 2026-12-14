import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { authClient } from "../../../utils/api/clients/auth.ts";
import { usersClient } from "../../../utils/api/clients/users.ts";
import { isReauthRequiredError, promptReauth } from "../../../utils/reauth.ts";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { SettingsGroup, SettingsNote, SettingsRow } from "../SettingsLayout";
import { readApiError } from "../../../utils/api/errors.ts";
import { continueOnServer, HOSTED } from "../../../utils/server.ts";

type Identity = InferResponseType<typeof usersClient.me.identities.$get, 200>["identities"][number];
type StartLink = () => Promise<{ authUrl: string }>;

const unlinkIdentity = (id: number) =>
  parseResponse(usersClient.me.identities[":id"].$delete({ param: { id: String(id) } }));

const PROVIDER_LABELS: Partial<Record<string, string>> = {
  oidc: "Single sign-on",
  google: "Google",
};

const providerLabel = (identity: Identity) =>
  PROVIDER_LABELS[identity.providerType] || identity.providerType;

export function useMyIdentities(enabled = true) {
  const { user } = useAuth();
  return useQuery({
    enabled,
    queryKey: queryKeys.myIdentities(user?.id),
    queryFn: ({ signal }) =>
      parseResponse(usersClient.me.identities.$get({}, { init: { signal } })),
  });
}

export function useSignInMethods(enabled = true) {
  const { bootstrap, user } = useAuth();
  const identities = useMyIdentities(enabled && !!user);
  const connectedCount = identities.data?.identities.length ?? 0;
  const showSignInMethods = Boolean(
    bootstrap?.oidcEnabled || bootstrap?.googleLoginEnabled || connectedCount > 0,
  );
  return { identities, connectedCount, showSignInMethods };
}

function ConnectProviderRows({
  canConnectOidc,
  canConnectGoogle,
  onConnect,
}: {
  canConnectOidc: boolean;
  canConnectGoogle: boolean;
  onConnect: (startLink: StartLink, label: string) => void;
}) {
  return (
    <>
      {canConnectOidc ? (
        <SettingsRow
          label="Single sign-on"
          help="Your identity provider sets your role when you sign in."
        >
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              onConnect(() => parseResponse(authClient.oidc.link.start.$post()), "single sign-on")
            }
          >
            Add
          </button>
        </SettingsRow>
      ) : null}
      {canConnectGoogle ? (
        <SettingsRow label="Google">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() =>
              onConnect(() => parseResponse(authClient.google.link.start.$post()), "Google")
            }
          >
            Add
          </button>
        </SettingsRow>
      ) : null}
    </>
  );
}

function ConnectedIdentityRows({
  identities,
  unlinkingId,
  onUnlink,
}: {
  identities: Identity[];
  unlinkingId: number | null;
  onUnlink: (identity: Identity) => void;
}) {
  return (
    <>
      {identities.map((identity) => (
        <SettingsRow key={identity.id} label={providerLabel(identity)} help={identity.displayName}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onUnlink(identity)}
            disabled={unlinkingId === identity.id}
          >
            {unlinkingId === identity.id ? "Removing…" : "Remove"}
          </button>
        </SettingsRow>
      ))}
    </>
  );
}

function deriveConnectedAccountState(
  identities: Identity[],
  bootstrap: ReturnType<typeof useAuth>["bootstrap"],
  isError: boolean,
) {
  const linkedTypes = new Set(identities.map((identity) => identity.providerType));
  const canConnectOidc = Boolean(bootstrap?.oidcEnabled) && !linkedTypes.has("oidc");
  const canConnectGoogle = Boolean(bootstrap?.googleLoginEnabled) && !linkedTypes.has("google");
  const hasContent = [isError, identities.length > 0, canConnectOidc, canConnectGoogle].some(
    Boolean,
  );
  return { canConnectOidc, canConnectGoogle, hasContent };
}

export function ConnectedAccountsSection(rawProps: { showTitle?: boolean } = {}) {
  const showTitle = rawProps.showTitle ?? true;
  const { bootstrap, user } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const identitiesQuery = useMyIdentities();
  const [unlinkingId, setUnlinkingId] = useState<number | null>(null);

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.myIdentities(user?.id) });

  const handleUnlink = async (identity: Identity) => {
    setUnlinkingId(identity.id);
    const unlink = async () => {
      await unlinkIdentity(identity.id);
      showSuccess(`Removed ${providerLabel(identity)}.`);
      await refresh();
    };
    try {
      try {
        await unlink();
      } catch (err) {
        if (!isReauthRequiredError(err)) throw err;
        if (await promptReauth(err)) await unlink();
      }
    } catch (err) {
      const failure = readApiError(err);
      showError(failure.message || failure.error || "Failed to disconnect");
    } finally {
      setUnlinkingId(null);
    }
  };

  const connectProvider = async (startLink: StartLink, label: string) => {
    if (HOSTED) return continueOnServer();
    try {
      let result;
      try {
        result = await startLink();
      } catch (err) {
        if (!isReauthRequiredError(err)) throw err;
        if (!(await promptReauth(err))) return;
        result = await startLink();
      }
      if (!result.authUrl) throw new Error(`${label} did not return an authorization URL`);
      window.location.assign(result.authUrl);
    } catch (err) {
      const failure = readApiError(err);
      showError(failure.message || failure.error || failure.text || `Failed to connect ${label}`);
    }
  };

  if (identitiesQuery.isPending) return null;

  const identities = identitiesQuery.data?.identities ?? [];
  const { canConnectOidc, canConnectGoogle, hasContent } = deriveConnectedAccountState(
    identities,
    bootstrap,
    identitiesQuery.isError,
  );

  if (!hasContent) {
    if (showTitle) return null;
    return (
      <SettingsGroup>
        <p className="settings-group__note">
          No external sign-in methods are enabled on this server.
        </p>
      </SettingsGroup>
    );
  }

  return (
    <SettingsGroup title={showTitle ? "Sign-in methods" : undefined}>
      {identitiesQuery.isError ? (
        <SettingsNote tone="warning">
          Couldn&apos;t load your sign-in methods.{" "}
          <button type="button" className="settings-link" onClick={() => refresh()}>
            Try again
          </button>
        </SettingsNote>
      ) : null}
      <ConnectedIdentityRows
        identities={identities}
        unlinkingId={unlinkingId}
        onUnlink={(identity) => void handleUnlink(identity)}
      />
      <ConnectProviderRows
        canConnectOidc={canConnectOidc}
        canConnectGoogle={canConnectGoogle}
        onConnect={(startLink, label) => void connectProvider(startLink, label)}
      />
    </SettingsGroup>
  );
}
