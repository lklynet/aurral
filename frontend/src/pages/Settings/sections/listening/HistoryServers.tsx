import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { ConfirmModal } from "../../../../components/ConfirmModal";
import { useHistoryServers } from "../../../../hooks/useHistoryServers.ts";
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
import {
  connectHistoryServer,
  HISTORY_SERVER_FIELDS,
  removeHistoryServerUrl,
  saveHistoryServerUrl,
  type LoginHistoryServer,
} from "../../../../utils/api/endpoints/listeningHistory.ts";

export type HistoryServer = InferResponseType<
  typeof historyServersClient.$get,
  200
>["servers"][number];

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

function SharedServerGroup({
  fields,
  configuredUrl,
  url,
  busy,
  onUrlChange,
  onSaveServer,
  onRemoveServer,
}: {
  fields: (typeof HISTORY_SERVER_FIELDS)[LoginHistoryServer];
  configuredUrl: string | null;
  url: string;
  busy: boolean;
  onUrlChange: (url: string) => void;
  onSaveServer: () => void;
  onRemoveServer: () => void;
}) {
  const trimmed = url.trim();
  const canSave = !busy && Boolean(trimmed) && trimmed !== (configuredUrl ?? "");
  return (
    <SettingsGroup
      title="Server"
      note={
        configuredUrl
          ? null
          : `Set the ${fields.label} server URL so users can connect their own accounts.`
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSaveServer();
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
        <SettingsActions>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={!canSave}>
            {configuredUrl ? "Update server" : "Save server"}
          </button>
          {configuredUrl ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    `Disconnect the ${fields.label} server? Users will stop syncing until a server URL is set again.`,
                  )
                ) {
                  onRemoveServer();
                }
              }}
            >
              Disconnect server
            </button>
          ) : null}
        </SettingsActions>
      </form>
    </SettingsGroup>
  );
}

function HistoryServerAccountForm({
  showUrl,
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
  showUrl: boolean;
  server: HistoryServer | undefined;
  fields: (typeof HISTORY_SERVER_FIELDS)[LoginHistoryServer];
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
  const canSubmit =
    !busy &&
    (!showUrl || Boolean(url.trim())) &&
    Boolean(username.trim()) &&
    Boolean(server || secret);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onConnect();
      }}
    >
      {showUrl ? (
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
      ) : null}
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

function HistoryServerSection({
  supportsShared,
  isAdmin,
  serverConfigured,
  hasData,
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
  supportsShared: boolean;
  isAdmin: boolean;
  serverConfigured: boolean;
  hasData: boolean;
  server: HistoryServer | undefined;
  fields: (typeof HISTORY_SERVER_FIELDS)[LoginHistoryServer];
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
  if (!supportsShared) {
    let content = <SettingsNote>Only admins can connect {fields.label}.</SettingsNote>;
    if (isAdmin) {
      content = (
        <HistoryServerAccountForm
          showUrl
          server={server}
          fields={fields}
          url={url}
          username={username}
          secret={secret}
          busy={busy}
          disconnecting={disconnecting}
          onUrlChange={onUrlChange}
          onUsernameChange={onUsernameChange}
          onSecretChange={onSecretChange}
          onConnect={onConnect}
          onSync={onSync}
          onImportFavorites={onImportFavorites}
          onDisconnect={onDisconnect}
        />
      );
    } else if (server) {
      content = (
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
    return (
      <SettingsGroup title="History" note={server ? historyNote(server) : fields.help}>
        {content}
      </SettingsGroup>
    );
  }
  if (serverConfigured || server) {
    return (
      <SettingsGroup title="History" note={server ? historyNote(server) : fields.help}>
        {serverConfigured ? (
          <HistoryServerAccountForm
            showUrl={false}
            server={server}
            fields={fields}
            url={url}
            username={username}
            secret={secret}
            busy={busy}
            disconnecting={disconnecting}
            onUrlChange={onUrlChange}
            onUsernameChange={onUsernameChange}
            onSecretChange={onSecretChange}
            onConnect={onConnect}
            onSync={onSync}
            onImportFavorites={onImportFavorites}
            onDisconnect={onDisconnect}
          />
        ) : (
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
        )}
      </SettingsGroup>
    );
  }
  if (!isAdmin && hasData) {
    return <SettingsNote>An admin has to configure the {fields.label} server first.</SettingsNote>;
  }
  return null;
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

function useHistoryServerMutations({
  provider,
  label,
  supportsShared,
  url,
  username,
  secret,
  onClearUrl,
  onResetDraft,
}: {
  provider: LoginHistoryServer;
  label: string;
  supportsShared: boolean;
  url: string;
  username: string;
  secret: string;
  onClearUrl: () => void;
  onResetDraft: () => void;
}) {
  const { user } = useAuth();
  const { showSuccess, showError } = useToast();
  const queryClient = useQueryClient();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: queryKeys.historyServers(user?.id) });
  const fail = (fallback: string) => (error: unknown) => {
    const failure = readApiError(error);
    showError(failure.error || failure.text || fallback);
  };
  const param = { provider };

  const saveServer = useMutation({
    mutationFn: () => saveHistoryServerUrl(provider, url),
    onSuccess: async () => {
      onClearUrl();
      await refresh();
      showSuccess(`${label} server saved.`);
    },
    onError: fail(`Couldn't save ${label} server`),
  });
  const removeServer = useMutation({
    mutationFn: () => removeHistoryServerUrl(provider),
    onSuccess: async () => {
      onResetDraft();
      await refresh();
      showSuccess(`${label} server disconnected.`);
    },
    onError: fail(`Couldn't disconnect ${label} server`),
  });
  const connect = useMutation({
    mutationFn: () =>
      connectHistoryServer(provider, {
        ...(!supportsShared && { url }),
        username,
        secret,
      }),
    onSuccess: async () => {
      onResetDraft();
      await refresh();
      showSuccess(`${label} connected. Importing plays.`);
    },
    onError: fail(`Couldn't connect ${label}`),
  });
  const sync = useMutation({
    mutationFn: () => historyServersClient[":provider"].sync.$post({ param }),
    onSuccess: () => showSuccess(`Importing ${label} plays.`),
    onError: fail(`Couldn't sync ${label}`),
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
    onError: fail(`Couldn't import ${label} favorites`),
  });
  const disconnect = useMutation({
    mutationFn: (deletePlays: boolean) =>
      historyServersClient[":provider"].$delete({
        param,
        query: deletePlays ? { deletePlays: "true" } : {},
      }),
    onSuccess: async () => {
      onResetDraft();
      await refresh();
      showSuccess(`${label} disconnected.`);
    },
    onError: fail(`Couldn't disconnect ${label}`),
  });
  const busy = [
    saveServer.isPending,
    removeServer.isPending,
    connect.isPending,
    sync.isPending,
    favorites.isPending,
    disconnect.isPending,
  ].some(Boolean);
  return { saveServer, removeServer, connect, sync, favorites, disconnect, busy };
}

function resolveHistoryServerView(
  data: ReturnType<typeof useHistoryServers>["data"],
  provider: LoginHistoryServer,
  supportsShared: boolean,
) {
  const server = data?.servers.find((entry) => entry.provider === provider);
  const shared = supportsShared && data ? data.configured[provider] : null;
  const configuredUrl = shared ? shared.url : null;
  return {
    server,
    configuredUrl,
    serverConfigured: shared ? shared.configured : false,
    defaultUrl: configuredUrl ?? server?.url ?? "",
    defaultUsername: server?.username ?? "",
  };
}

export function HistoryServerDetail({
  provider,
  back,
}: {
  provider: LoginHistoryServer;
  back: string;
}) {
  const { user, hasFeature } = useAuth();
  const servers = useHistoryServers();
  const supportsShared = hasFeature("sharedHistoryServers");
  const fields = HISTORY_SERVER_FIELDS[provider];
  const isAdmin = user?.role === "admin";
  const [draft, setDraft] = useState<{ url?: string; username?: string; secret: string }>({
    secret: "",
  });
  const { server, configuredUrl, serverConfigured, defaultUrl, defaultUsername } =
    resolveHistoryServerView(servers.data, provider, supportsShared);
  const url = draft.url ?? defaultUrl;
  const username = draft.username ?? defaultUsername;
  const { saveServer, removeServer, connect, sync, favorites, disconnect, busy } =
    useHistoryServerMutations({
      provider,
      label: fields.label,
      supportsShared,
      url,
      username,
      secret: draft.secret,
      onClearUrl: () => setDraft((current) => ({ ...current, url: undefined })),
      onResetDraft: () => setDraft({ secret: "" }),
    });
  const importFavorites = provider === "navidrome" ? () => favorites.mutate() : undefined;

  return (
    <SettingsPage title={fields.label} back={back}>
      <HistoryServerNotices
        isError={servers.isError}
        label={fields.label}
        lastError={server?.lastError}
      />
      {isAdmin && supportsShared ? (
        <SharedServerGroup
          fields={fields}
          configuredUrl={configuredUrl}
          url={url}
          busy={busy}
          onUrlChange={(nextUrl) => setDraft({ ...draft, url: nextUrl })}
          onSaveServer={() => saveServer.mutate()}
          onRemoveServer={() => removeServer.mutate()}
        />
      ) : null}
      <HistoryServerSection
        supportsShared={supportsShared}
        isAdmin={isAdmin}
        serverConfigured={serverConfigured}
        hasData={Boolean(servers.data)}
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
