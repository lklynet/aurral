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

export function DevicesGroup({
  userId,
  showTitle = true,
}: {
  userId: number;
  showTitle?: boolean;
}) {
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
  const issueCode = () => parseResponse(authClient["pairing-codes"].$post());
  const rows = sessions.data?.sessions ?? [];
  const appOrigin = sessions.data?.appOrigin;
  const connectUrl = sessions.data?.connectUrl ?? null;
  const onHttps = window.location.protocol === "https:";
  const pairAddress = onHttps || !connectUrl ? serverUrl("") : connectUrl;
  const reachable = onHttps || Boolean(connectUrl) || appOrigin?.startsWith("http:");
  const openHosted = (appOrigin: string) => {
    const popup = window.open("", "_blank");
    issueCode().then(
      (issued) => {
        if (!popup) return;
        popup.opener = null;
        popup.location.href = `${appOrigin}/pair#${issued.code}.${pairAddress}`;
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
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => openHosted(appOrigin)}
            >
              Open
            </button>
          ) : null}
        </SettingsRow>
      ) : null}
      {connectUrl ? (
        <AddressRow
          label="Connect address"
          address={connectUrl}
          help={
            !identities.isPending && !hasLocalPassword ? (
              <>
                For Subsonic apps away from home
                {user?.username ? ` (username: ${user.username})` : ""}.{" "}
                <SettingsLink to="profile/password" className="settings-link">
                  Set a password first
                </SettingsLink>
                .
              </>
            ) : user?.username ? (
              `For Subsonic apps away from home. Username: ${user.username}, with your password.`
            ) : (
              "For Subsonic apps away from home, with your username and password."
            )
          }
        />
      ) : null}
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
              disabled={signOut.isPending && signOut.variables === session.id}
              onClick={() => signOut.mutate(session.id)}
            >
              Sign out
            </button>
          )}
        </SettingsRow>
      ))}
    </SettingsGroup>
  );
}
