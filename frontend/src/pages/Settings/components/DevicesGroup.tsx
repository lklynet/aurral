import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { authClient } from "../../../utils/api/clients/auth.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { formatRelativeTime } from "../../../utils/dateTime.ts";
import { HOSTED, serverUrl } from "../../../utils/server.ts";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { SettingsGroup, SettingsRow } from "../SettingsLayout";
import { AddressRow } from "./AddressRow";
import { mySessionsQuery } from "./mySessionsQuery.ts";
import { PhoneSignInRow } from "./PhoneSignInRow";
import { useMyIdentities } from "./ConnectedAccountsSection";

const HTTPS_DOCS = "https://docs.aurral.org/using/music-aurral-org/";

const BROWSERS = [
  ["Edg/", "Edge"],
  ["Firefox/", "Firefox"],
  ["Chrome/", "Chrome"],
  ["CriOS/", "Chrome"],
  ["Safari/", "Safari"],
] as const;

const SYSTEMS = [
  ["iPhone", "iPhone"],
  ["iPad", "iPad"],
  ["Android", "Android"],
  ["Macintosh", "macOS"],
  ["Windows", "Windows"],
  ["Linux", "Linux"],
] as const;

const deviceName = (userAgent: string | null) => {
  if (!userAgent) return "Unknown device";
  const browser = BROWSERS.find(([marker]) => userAgent.includes(marker))?.[1];
  const system = SYSTEMS.find(([marker]) => userAgent.includes(marker))?.[1];
  const app = browser ?? userAgent.split(/[\s/(]/)[0];
  return system ? `${app} on ${system}` : app;
};

function HostedAppRow({
  appOrigin,
  reachable,
  onOpen,
}: {
  appOrigin: string;
  reachable: boolean;
  onOpen: (origin: string) => void;
}) {
  return (
    <SettingsRow
      label={new URL(appOrigin).host}
      help={
        reachable ? (
          "Use Aurral from any browser, signed in to this server."
        ) : (
          <>
            Needs this server on an HTTPS address.{" "}
            <a href={HTTPS_DOCS} target="_blank" rel="noopener noreferrer">
              How to get one
            </a>
          </>
        )
      }
    >
      {reachable ? (
        <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpen(appOrigin)}>
          Open
        </button>
      ) : null}
    </SettingsRow>
  );
}

function ConnectAddressHelp({
  needsPassword,
  username,
}: {
  needsPassword: boolean;
  username?: string;
}) {
  if (needsPassword) {
    return (
      <>
        For Subsonic apps away from home
        {username ? ` (username: ${username})` : ""}.{" "}
        <SettingsLink to="profile/password" className="settings-link">
          Set a password first
        </SettingsLink>
        .
      </>
    );
  }
  if (username) {
    return `For Subsonic apps away from home. Username: ${username}, with your password.`;
  }
  return "For Subsonic apps away from home, with your username and password.";
}

type SessionRowItem = {
  id: number;
  userAgent: string | null;
  current: boolean;
  lastUsedAt: number | string;
};

function DeviceSessionRows({
  rows,
  signingOutId,
  onSignOut,
}: {
  rows: SessionRowItem[];
  signingOutId: number | null;
  onSignOut: (id: number) => void;
}) {
  return (
    <>
      {rows.map((session) => (
        <SettingsRow
          key={session.id}
          label={deviceName(session.userAgent)}
          help={
            session.current
              ? "This device"
              : `Active ${formatRelativeTime(new Date(session.lastUsedAt), { unit: "day" })}`
          }
        >
          {session.current ? null : (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={signingOutId === session.id}
              onClick={() => onSignOut(session.id)}
            >
              Sign out
            </button>
          )}
        </SettingsRow>
      ))}
    </>
  );
}

function resolvePairingDetails(
  sessionsData:
    | { appOrigin?: string | null; connectUrl?: string | null; sessions: { current: boolean }[] }
    | undefined,
) {
  const appOrigin = sessionsData?.appOrigin;
  const connectUrl = sessionsData?.connectUrl ?? null;
  const onHttps = window.location.protocol === "https:";
  const pairAddress = onHttps || !connectUrl ? serverUrl("") : connectUrl;
  const reachable = [onHttps, Boolean(connectUrl), Boolean(appOrigin?.startsWith("http:"))].some(
    Boolean,
  );
  // Codes come from a signed-in session, which a server with sign-in turned off doesn't have.
  const canPair = sessionsData?.sessions.some((session) => session.current) ?? false;
  return { appOrigin, connectUrl, pairAddress, reachable, canPair };
}

export function DevicesGroup(rawProps: { userId: number; showTitle?: boolean }) {
  const { userId, showTitle } = { showTitle: true, ...rawProps };
  const { user } = useAuth();
  const { showError } = useToast();
  const identities = useMyIdentities();
  const hasLocalPassword = identities.data?.hasLocalPassword !== false;
  const queryClient = useQueryClient();
  const sessions = useQuery(mySessionsQuery(userId));
  const signOut = useMutation({
    mutationFn: (id: number) =>
      parseResponse(authClient.sessions[":id"].$delete({ param: { id: String(id) } })),
    onSuccess: () => queryClient.invalidateQueries(mySessionsQuery(userId)),
    onError: (error) => showError(readApiError(error).error || "Couldn't sign that device out"),
  });
  const issueCode = () => parseResponse(authClient["pairing-codes"].$post());
  const rows = sessions.data?.sessions ?? [];
  const { appOrigin, connectUrl, pairAddress, reachable, canPair } = resolvePairingDetails(
    sessions.data,
  );
  const openHosted = (origin: string) => {
    const popup = window.open("", "_blank");
    issueCode().then(
      (issued) => {
        if (!popup) return;
        popup.opener = null;
        popup.location.href = `${origin}/pair#${issued.code}.${pairAddress}`;
      },
      (error) => {
        popup?.close();
        showError(readApiError(error).error || "Couldn't make a code");
      },
    );
  };
  return (
    <SettingsGroup title={showTitle ? "Devices" : undefined}>
      {canPair ? (
        <PhoneSignInRow userId={userId} appOrigin={appOrigin} connectUrl={connectUrl} />
      ) : null}
      {appOrigin && !HOSTED ? (
        <HostedAppRow appOrigin={appOrigin} reachable={reachable} onOpen={openHosted} />
      ) : null}
      {connectUrl ? (
        <AddressRow
          label="Connect address"
          address={connectUrl}
          help={
            <ConnectAddressHelp
              needsPassword={!identities.isPending && !hasLocalPassword}
              username={user?.username}
            />
          }
        />
      ) : null}
      <DeviceSessionRows
        rows={rows}
        signingOutId={signOut.isPending ? signOut.variables : null}
        onSignOut={(id) => signOut.mutate(id)}
      />
    </SettingsGroup>
  );
}
