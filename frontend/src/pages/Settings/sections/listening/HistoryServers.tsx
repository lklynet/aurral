import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../../components/ConfirmModal";
import { useAuth } from "../../../../contexts/AuthContext";
import { useToast } from "../../../../contexts/ToastContext";
import { queryKeys } from "../../../../queryClient.ts";
import { historyServersClient } from "../../../../utils/api/clients/historyServers.ts";
import {
  clearLibraryFavoritesCache,
  clearLibraryPageCache,
} from "../../../../utils/api/endpoints/library.ts";
import { formatDateTime } from "../../../../utils/dateTime.ts";
import { SettingsInput } from "../../components/SettingsField";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  type ServiceStatus,
} from "../../SettingsLayout";
import { readApiError } from "../../../../utils/api/errors.ts";

export const HISTORY_SERVERS = ["navidrome", "plex", "jellyfin"] as const;
export type HistoryServerProvider = (typeof HISTORY_SERVERS)[number];
type LoginHistoryServer = Exclude<HistoryServerProvider, "plex">;
export type HistoryServer = InferResponseType<
  typeof historyServersClient.$get,
  200
>["servers"][number];

const LABELS: Record<HistoryServerProvider, string> = {
  navidrome: "Navidrome",
  plex: "Plex",
  jellyfin: "Jellyfin",
};

const FIELDS: Record<
  LoginHistoryServer,
  { label: string; url: string; username: string; secret: string; help: string }
> = {
  navidrome: {
    label: "Navidrome",
    url: "http://navidrome:4533",
    username: "Username",
    secret: "Password",
    help: "Imports the plays Navidrome records for this user.",
  },
  jellyfin: {
    label: "Jellyfin",
    url: "http://jellyfin:8096",
    username: "Username",
    secret: "API key",
    help: "Needs the Playback Reporting plugin. Create the API key in Dashboard, API Keys.",
  },
};

export const historyServerLabel = (provider: HistoryServerProvider) => LABELS[provider];

export function useHistoryServers() {
  const { user } = useAuth();
  return useQuery({
    queryKey: queryKeys.historyServers(user?.id),
    queryFn: ({ signal }) => parseResponse(historyServersClient.$get({}, { init: { signal } })),
    refetchInterval: ({ state }) =>
      state.data?.servers.some((server) => !server.lastSyncedAt) ? 2000 : false,
  });
}

export function historyServerStatus(server: HistoryServer | undefined): ServiceStatus {
  if (!server) return { label: "Not set up", tone: "muted" };
  if (server.lastError) return { label: "Sync failed", tone: "error" };
  return { label: "History" };
}

export const historyNote = (server: HistoryServer) =>
  [
    `${server.plays.toLocaleString()} ${server.plays === 1 ? "play" : "plays"} imported`,
    server.lastSyncedAt
      ? `Last synced ${formatDateTime(new Date(server.lastSyncedAt))}`
      : "Importing",
  ].join(". ");

function HistoryServerBody({
  canConnect,
  server,
  fields,
  url,
  username,
  secret,
  busy,
  disconnecting,
  onUrlChange,
  onUsernameChange,
  onSecretChange,
  onConnect,
  onSync,
  onImportFavorites,
  onDisconnect,
}: {
  canConnect: boolean;
  server: HistoryServer | undefined;
  fields: (typeof FIELDS)[LoginHistoryServer];
  url: string;
  username: string;
  secret: string;
  busy: boolean;
  disconnecting: boolean;
  onUrlChange: (url: string) => void;
  onUsernameChange: (username: string) => void;
  onSecretChange: (secret: string) => void;
  onConnect: () => void;
  onSync: () => void;
  onImportFavorites?: () => void;
  onDisconnect: (deletePlays: boolean) => void;
}) {
  if (!canConnect) {
    if (server) {
      return (
        <SettingsActions>
          <HistoryServerActions
            busy={busy}
            disconnecting={disconnecting}
            onSync={onSync}
            onImportFavorites={onImportFavorites}
            onDisconnect={onDisconnect}
            label={fields.label}
          />
        </SettingsActions>
      );
    }
    return <SettingsNote>Only admins can connect {fields.label}.</SettingsNote>;
  }
  const canSubmit =
    !busy && Boolean(url.trim()) && Boolean(username.trim()) && Boolean(server || secret);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onConnect();
      }}
    >
      <SettingsRow label="Server URL" htmlFor="history-server-url">
        <SettingsInput
          id="history-server-url"
          type="url"
          placeholder={fields.url}
          autoComplete="off"
          value={url}
          onChange={(event) => onUrlChange(event.target.value)}
        />
      </SettingsRow>
      <SettingsRow label={fields.username} htmlFor="history-server-username">
        <SettingsInput
          id="history-server-username"
          type="text"
          autoComplete="off"
          value={username}
          onChange={(event) => onUsernameChange(event.target.value)}
        />
      </SettingsRow>
      <SettingsRow label={fields.secret} htmlFor="history-server-secret">
        <SettingsInput
          id="history-server-secret"
          type="password"
          autoComplete="off"
          placeholder={server ? "••••••••••••" : undefined}
          value={secret}
          onChange={(event) => onSecretChange(event.target.value)}
        />
      </SettingsRow>
      <SettingsActions>
        <button type="submit" className="btn btn-secondary btn-sm" disabled={!canSubmit}>
          {server ? `Update ${fields.label}` : `Connect ${fields.label}`}
        </button>
        {server ? (
          <HistoryServerActions
            busy={busy}
            disconnecting={disconnecting}
            onSync={onSync}
            onImportFavorites={onImportFavorites}
            onDisconnect={onDisconnect}
            label={fields.label}
          />
        ) : null}
      </SettingsActions>
    </form>
  );
}

function HistoryServerNotices({
  isError,
  label,
  lastError,
}: {
  isError: boolean;
  label: string;
  lastError?: string | null;
}) {
  return (
    <>
      {isError ? <SettingsNote tone="warning">Couldn&apos;t load {label}.</SettingsNote> : null}
      {lastError ? <SettingsNote tone="warning">{lastError}</SettingsNote> : null}
    </>
  );
}

export function HistoryServerDetail({ provider }: { provider: LoginHistoryServer }) {
  const { user, hasPermission } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const servers = useHistoryServers();
  const server = servers.data?.servers.find((entry) => entry.provider === provider);
  const fields = FIELDS[provider];
  const canConnect = hasPermission("accessSettings");
  const [draft, setDraft] = useState<{ url?: string; username?: string; secret: string }>({
    secret: "",
  });
  const url = draft.url ?? server?.url ?? "";
  const username = draft.username ?? server?.username ?? "";
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.historyServers(user?.id) });
  const fail = (fallback: string) => (error: unknown) => {
    const failure = readApiError(error);
    showError(failure.error || failure.text || fallback);
  };
  const param = { provider };

  const connect = useMutation({
    mutationFn: () =>
      parseResponse(
        historyServersClient[":provider"].$put({
          param,
          json: { url, username, secret: draft.secret },
        }),
      ),
    onSuccess: async () => {
      setDraft({ secret: "" });
      await refresh();
      showSuccess(`${fields.label} connected. Importing plays.`);
    },
    onError: fail(`Couldn't connect ${fields.label}`),
  });
  const sync = useMutation({
    mutationFn: () => historyServersClient[":provider"].sync.$post({ param }),
    onSuccess: () => showSuccess(`Importing ${fields.label} plays.`),
    onError: fail(`Couldn't sync ${fields.label}`),
  });
  const favorites = useMutation({
    mutationFn: () =>
      parseResponse(
        historyServersClient[":provider"].favorites.$post({ param: { provider: "navidrome" } }),
      ),
    onSuccess: ({ added, missing }) => {
      if (added) {
        clearLibraryFavoritesCache();
        clearLibraryPageCache();
        void queryClient.invalidateQueries({ queryKey: queryKeys.libraryFavorites });
      }
      showSuccess(
        [
          added
            ? `Added ${added.toLocaleString()} ${added === 1 ? "favorite" : "favorites"}.`
            : "No new favorites.",
          missing
            ? `${missing.toLocaleString()} ${missing === 1 ? "isn't" : "aren't"} in your library.`
            : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
    },
    onError: fail(`Couldn't import ${fields.label} favorites`),
  });
  const importFavorites = provider === "navidrome" ? () => favorites.mutate() : undefined;
  const disconnect = useMutation({
    mutationFn: (deletePlays: boolean) =>
      historyServersClient[":provider"].$delete({
        param,
        query: deletePlays ? { deletePlays: "true" } : {},
      }),
    onSuccess: async () => {
      setDraft({ secret: "" });
      await refresh();
      showSuccess(`${fields.label} disconnected.`);
    },
    onError: fail(`Couldn't disconnect ${fields.label}`),
  });
  const busy = [connect.isPending, sync.isPending, favorites.isPending, disconnect.isPending].some(
    Boolean,
  );

  return (
    <SettingsPage title={fields.label} back="Listening">
      <HistoryServerNotices
        isError={servers.isError}
        label={fields.label}
        lastError={server?.lastError}
      />
      <SettingsGroup title="History" note={server ? historyNote(server) : fields.help}>
        <HistoryServerBody
          canConnect={canConnect}
          server={server}
          fields={fields}
          url={url}
          username={username}
          secret={draft.secret}
          busy={busy}
          disconnecting={disconnect.isPending}
          onUrlChange={(nextUrl) => setDraft({ ...draft, url: nextUrl })}
          onUsernameChange={(nextUsername) => setDraft({ ...draft, username: nextUsername })}
          onSecretChange={(nextSecret) => setDraft({ ...draft, secret: nextSecret })}
          onConnect={() => connect.mutate()}
          onSync={() => sync.mutate()}
          onImportFavorites={importFavorites}
          onDisconnect={(deletePlays) => disconnect.mutate(deletePlays)}
        />
      </SettingsGroup>
    </SettingsPage>
  );
}

export function HistoryServerActions({
  busy,
  disconnecting,
  label,
  onSync,
  onImportFavorites,
  onDisconnect,
}: {
  busy: boolean;
  disconnecting: boolean;
  label: string;
  onSync: () => void;
  onImportFavorites?: () => void;
  onDisconnect: (deletePlays: boolean) => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deletePlays, setDeletePlays] = useState(false);

  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={onSync}>
        Sync now
      </button>
      {onImportFavorites ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={onImportFavorites}
        >
          Import favorites
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        onClick={() => {
          setDeletePlays(false);
          setConfirmOpen(true);
        }}
      >
        Disconnect
      </button>
      <ConfirmModal
        open={confirmOpen}
        title={`Disconnect ${label}`}
        body={
          deletePlays
            ? `Aurral stops importing plays from ${label} and removes the plays it imported.${onImportFavorites ? " Favorites stay." : ""}`
            : `Aurral stops importing plays from ${label}. Your imported plays stay in your history.`
        }
        confirmLabel="Disconnect"
        busyLabel="Disconnecting..."
        tone={deletePlays ? "danger" : "primary"}
        busy={disconnecting}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => onDisconnect(deletePlays)}
      >
        <div>
          <label className="artist-checkbox-label">
            <input
              type="checkbox"
              checked={deletePlays}
              onChange={(event) => setDeletePlays(event.target.checked)}
              disabled={disconnecting}
              className="artist-checkbox"
            />
            <div>
              <span className="artist-card-title">Delete imported plays</span>
              <p className="artist-modal__subcopy">
                Remove plays imported from {label}.{onImportFavorites ? " Favorites stay." : ""}
              </p>
            </div>
          </label>
        </div>
      </ConfirmModal>
    </>
  );
}
