import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { authClient } from "../../../utils/api/clients/auth.ts";
import { readApiError } from "../../../utils/api/errors.ts";
import { formatRelativeTime } from "../../../utils/dateTime.ts";
import { HOSTED, serverUrl } from "../../../utils/server.ts";
import { SettingsLink } from "../../../navigation/settingsRoute";
import { SettingsGroup, SettingsRow } from "../SettingsLayout";
import { AddressRow } from "./AddressRow";
import { useMyIdentities } from "./ConnectedAccountsSection";

const HTTPS_DOCS = "https://docs.aurral.org/using/music-aurral-org/";

const BROWSERS = [
  ["AurralTv/", "Aurral for TV"],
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

const issueCode = () => parseResponse(authClient["pairing-codes"].$post());

function TvCodeRow() {
  const { showError } = useToast();
  const { data, mutate } = useMutation({
    mutationFn: issueCode,
    onError: (error) => showError(readApiError(error).error || "Couldn't make a code"),
  });
  const code = data?.code;
  return (
    <SettingsRow
      label="Sign in on a TV"
      help={
        code
          ? "Choose Sign in with a code on the TV, then enter this. It works once, for 10 minutes."
          : "Get a code for Aurral on Android TV instead of typing your password."
      }
    >
      {code ? (
        <code className="settings-code">{`${code.slice(0, 5)}-${code.slice(5)}`}</code>
      ) : (
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => mutate()}>
          Get a code
        </button>
      )}
    </SettingsRow>
  );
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
  sessionsData: { appOrigin?: string | null; connectUrl?: string | null } | undefined,
) {
  const appOrigin = sessionsData?.appOrigin;
  const connectUrl = sessionsData?.connectUrl ?? null;
  const onHttps = window.location.protocol === "https:";
  const pairAddress = onHttps || !connectUrl ? serverUrl("") : connectUrl;
  const reachable = [onHttps, Boolean(connectUrl), Boolean(appOrigin?.startsWith("http:"))].some(
    Boolean,
  );
  return { appOrigin, connectUrl, pairAddress, reachable };
}

export function DevicesGroup(rawProps: { userId: number; showTitle?: boolean }) {
  const { userId, showTitle } = { showTitle: true, ...rawProps };
  const { user } = useAuth();
  const { showError } = useToast();
  const identities = useMyIdentities();
  const hasLocalPassword = identities.data?.hasLocalPassword !== false;
  const queryClient = useQueryClient();
  const queryKey = queryKeys.mySessions(userId);
  const sessions = useQuery({
    queryKey,
    queryFn: ({ signal }) => parseResponse(authClient.sessions.$get({}, { init: { signal } })),
  });
  const signOut = useMutation({
    mutationFn: (id: number) =>
      parseResponse(authClient.sessions[":id"].$delete({ param: { id: String(id) } })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: (error) => showError(readApiError(error).error || "Couldn't sign that device out"),
  });
  const rows = sessions.data?.sessions ?? [];
  const { appOrigin, connectUrl, pairAddress, reachable } = resolvePairingDetails(sessions.data);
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
      <TvCodeRow />
      <DeviceSessionRows
        rows={rows}
        signingOutId={signOut.isPending ? signOut.variables : null}
        onSignOut={(id) => signOut.mutate(id)}
      />
    </SettingsGroup>
  );
}
