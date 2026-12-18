import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useAuth } from "../../../contexts/AuthContext";
import { useToast } from "../../../contexts/ToastContext";
import { queryKeys } from "../../../queryClient.ts";
import { listeningHistoryQueryOptions, spotifyHistoryQueryOptions } from "../../../queryOptions.ts";
import { discoveryClient } from "../../../utils/api/clients/discovery.ts";
import { scrobblingClient } from "../../../utils/api/clients/scrobbling.ts";
import { DotLoader } from "../../../components/DotLoader";
import PillToggle from "../../../components/PillToggle";
import { ConfirmModal } from "../../../components/ConfirmModal";
import { useAudioQueue } from "../../../contexts/audioQueueContext";
import { SettingsCommitInput, SettingsInput } from "../components/SettingsField";
import { formatDate } from "../../../utils/dateTime.ts";
import {
  HISTORY_SERVERS,
  historyServerLabel,
  SPOTIFY_PRIVACY_URL,
  GOOGLE_TAKEOUT_URL,
  importHistoryFiles,
  saveListeningHistory,
} from "../../../utils/api/endpoints/listeningHistory.ts";
import { useSettingsRoute } from "../../../navigation/settingsRoute";
import { HistoryServerDetail, historyServerStatus } from "./listening/HistoryServers";
import { useHistoryServers, useVisibleHistoryServers } from "../../../hooks/useHistoryServers.ts";
import { PlexDetail } from "./listening/PlexDetail";
import { BlocklistDetail, useBlocklistStatus } from "./listening/Blocklist";
import {
  SettingsActions,
  SettingsGroup,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsServiceRow,
  type ServiceStatus,
} from "../SettingsLayout";
import { readApiError } from "../../../utils/api/errors.ts";

type ScrobbleStatus = InferResponseType<typeof scrobblingClient.status.$get, 200>;
type ConnectionStatus = ScrobbleStatus[keyof ScrobbleStatus] | undefined;
const PROVIDERS = ["listenbrainz", "koito"] as const;
type ScrobbleProvider = (typeof PROVIDERS)[number];
const PROVIDER_LABELS: Record<ScrobbleProvider, string> = {
  listenbrainz: "ListenBrainz",
  koito: "Koito",
};

function useScrobbleStatus() {
  return useQuery({
    queryKey: queryKeys.scrobbleStatus,
    queryFn: ({ signal }) => parseResponse(scrobblingClient.status.$get({}, { init: { signal } })),
  });
}

function useListenHistory() {
  const { user } = useAuth();
  const { showError } = useToast();
  const queryClient = useQueryClient();
  const options = listeningHistoryQueryOptions(user?.id);
  const { data, isError } = useQuery(options);
  const { mutate, isPending } = useMutation({
    mutationFn: saveListeningHistory,
    onSuccess: (next, changes) => {
      queryClient.setQueryData(options.queryKey, next);
      if ("listenbrainz" in changes)
        void queryClient.resetQueries({ queryKey: queryKeys.listenBrainz(user?.id) });
    },
    onError: (error) => {
      void queryClient.invalidateQueries({ queryKey: options.queryKey });
      const failure = readApiError(error);
      showError(failure.error || failure.text || "Couldn't save listening history");
    },
  });
  return { history: data, save: mutate, isPending, isError };
}

const connectedLabel = (status: ConnectionStatus) =>
  status?.displayName ? `Connected as ${status.displayName}` : "Connected";

function connectionStatus(connected: boolean): ServiceStatus {
  return connected ? { label: "On" } : { label: "Off", tone: "muted" };
}

function useScrobbleActions(provider: ScrobbleProvider) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { showSuccess, showError } = useToast();
  const [busy, setBusy] = useState(false);
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.scrobbleStatus }),
      queryClient.resetQueries({ queryKey: queryKeys.listenBrainz(user?.id) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.listeningHistory(user?.id) }),
    ]);

  const run = async (action: () => Promise<unknown>, success: string, failure: string) => {
    setBusy(true);
    try {
      await action();
      await refresh();
      showSuccess(success);
      return true;
    } catch (error) {
      const failed = readApiError(error);
      showError(failed.error || failed.text || failure);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const disconnect = () =>
    run(
      () => parseResponse(scrobblingClient[provider].link.$delete()),
      `${PROVIDER_LABELS[provider]} disconnected.`,
      `Couldn't disconnect ${PROVIDER_LABELS[provider]}`,
    );

  return { busy, run, refresh, disconnect };
}

function tokenDetailNote(provider: ScrobbleProvider, status: ConnectionStatus) {
  if (status?.connected === true) return `${connectedLabel(status)}.`;
  return provider === "koito" ? "Uses the Koito URL above." : undefined;
}

const disclosure =
  "ListenBrainz publishes what you play and when under your username. Anyone can download and reuse that history.";

function sharingCopy(status: NonNullable<ConnectionStatus>) {
  if (!status.connected) return { label: "Share future plays", help: disclosure };
  if (status.baseUrl) return { label: "Custom scrobbling server", help: status.baseUrl };
  return {
    label: status.displayName ? "Sharing plays as @" + status.displayName : "Sharing plays",
    help: "If you stop, earlier plays stay public on ListenBrainz.",
  };
}

function Sharing({ status }: { status: NonNullable<ConnectionStatus> }) {
  const [editing, setEditing] = useState(false);
  const { busy, disconnect } = useScrobbleActions("listenbrainz");
  if (editing)
    return <TokenDetail provider="listenbrainz" status={status} close={() => setEditing(false)} />;
  return (
    <SettingsGroup>
      <SettingsRow {...sharingCopy(status)}>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>
          {status.connected ? "Edit" : "Set up sharing"}
        </button>
        {status.connected && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={disconnect}
          >
            Stop sharing
          </button>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}

function tokenLabels(provider: ScrobbleProvider, status: NonNullable<ConnectionStatus>) {
  if (provider === "koito")
    return {
      title: "Scrobbling",
      note: tokenDetailNote(provider, status),
      field: "API key",
      action: "Connect Koito",
    };
  return {
    title: "Share future plays",
    note: disclosure,
    field: "User token",
    action: "Start sharing plays",
  };
}

function TokenDetail({
  provider,
  status,
  close,
}: {
  provider: ScrobbleProvider;
  status: NonNullable<ConnectionStatus>;
  close?: () => void;
}) {
  const connected = status.connected;
  const isKoito = provider === "koito";
  const { busy, run, disconnect } = useScrobbleActions(provider);
  const [token, setToken] = useState("");
  const [serverUrl, setServerUrl] = useState(status.baseUrl ?? "");
  const label = PROVIDER_LABELS[provider];
  const labels = tokenLabels(provider, status);
  const connect = async () => {
    const linked = await run(
      () =>
        isKoito
          ? parseResponse(scrobblingClient.koito.link.$put({ json: { token } }))
          : parseResponse(
              scrobblingClient.listenbrainz.link.$put({
                json: { token, url: serverUrl.trim() || undefined },
              }),
            ),
      `${label} connected.`,
      `Couldn't connect ${label}`,
    );
    if (linked) {
      setToken("");
      close?.();
    }
  };

  return (
    <SettingsGroup title={labels.title} note={labels.note}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void connect();
        }}
      >
        {isKoito ? null : (
          <SettingsRow
            label="Server URL"
            htmlFor="scrobble-server-url"
            help="Leave empty for ListenBrainz.org, or enter a compatible server URL."
          >
            <SettingsInput
              id="scrobble-server-url"
              type="url"
              autoComplete="off"
              placeholder="https://api.listenbrainz.org"
              value={serverUrl}
              onChange={(event) => setServerUrl(event.target.value)}
            />
          </SettingsRow>
        )}
        <SettingsRow
          label={labels.field}
          htmlFor="scrobble-token"
          help={
            isKoito || serverUrl.trim() ? undefined : (
              <a href="https://listenbrainz.org/settings/" target="_blank" rel="noreferrer">
                Get your ListenBrainz token ↗
              </a>
            )
          }
        >
          <SettingsInput
            id="scrobble-token"
            type="password"
            autoComplete="off"
            placeholder={connected ? "••••••••••••" : undefined}
            value={token}
            onChange={(event) => setToken(event.target.value)}
          />
        </SettingsRow>
        <SettingsActions>
          <button type="submit" className="btn btn-secondary btn-sm" disabled={!token || busy}>
            {connected ? `Update ${label}` : labels.action}
          </button>
          {close && (
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={close}>
              Cancel
            </button>
          )}
          {connected && isKoito ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={disconnect}
            >
              Disconnect
            </button>
          ) : null}
        </SettingsActions>
      </form>
    </SettingsGroup>
  );
}

function ScrobbleStatusSection({
  provider,
  isError,
  data,
}: {
  provider: ScrobbleProvider;
  isError: boolean;
  data: ReturnType<typeof useScrobbleStatus>["data"];
}) {
  if (isError) {
    return <SettingsNote tone="warning">Couldn&apos;t load scrobbling.</SettingsNote>;
  }
  if (!data) return null;
  if (provider === "listenbrainz") return <Sharing status={data.listenbrainz} />;
  return <TokenDetail provider={provider} status={data[provider]} />;
}

function profileCopy(username?: string | null) {
  if (username)
    return {
      url: "https://listenbrainz.org/user/" + encodeURIComponent(username) + "/",
      title: "Discovery for @" + username,
      link: "View profile",
      intro: "Your top artists shape For you. Mixes and music neighbors appear when available.",
    };
  return {
    url: "https://musicbrainz.org/register",
    title: "Use a public profile",
    link: "Create account",
    intro:
      "Bring your top artists, weekly mixes and music neighbors into For you. This won’t send plays to ListenBrainz.",
  };
}

function ListenBrainzProfile() {
  const { hasFeature } = useAuth();
  const { history: data, save, isPending, isError } = useListenHistory();
  const username = data?.listenbrainz;
  const [editing, setEditing] = useState(false);
  const update = (account: string | null) =>
    save(
      { listenbrainz: account },
      {
        onSuccess: () => {
          setEditing(false);
        },
      },
    );

  if (isError)
    return <SettingsNote tone="warning">Couldn’t load your ListenBrainz profile.</SettingsNote>;
  if (!data) return null;
  const profile = profileCopy(username);
  return (
    <SettingsGroup
      actions={
        <a href={profile.url} target="_blank" rel="noreferrer">
          {profile.link} ↗
        </a>
      }
      title={profile.title}
    >
      <SettingsRow
        help={
          hasFeature("listenBrainzPicks")
            ? profile.intro
            : "Use your public top artists to shape Discover."
        }
      >
        {!editing && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setEditing(true)}
          >
            {username ? "Change profile" : "Add username"}
          </button>
        )}
      </SettingsRow>
      {editing && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const value = String(new FormData(event.currentTarget).get("username") ?? "").trim();
            if (value) update(value);
          }}
        >
          <SettingsRow label="ListenBrainz username" htmlFor="listenbrainz-username">
            <SettingsInput
              id="listenbrainz-username"
              name="username"
              defaultValue={username ?? ""}
              required
              pattern=".*\S.*"
              autoComplete="off"
            />
          </SettingsRow>
          <SettingsActions>
            <button type="submit" className="btn btn-primary btn-sm" disabled={isPending}>
              Use profile
            </button>
            {username && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={isPending}
                onClick={() => update(null)}
              >
                Remove profile
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setEditing(false)}
            >
              Cancel
            </button>
          </SettingsActions>
        </form>
      )}
    </SettingsGroup>
  );
}

export function ListenBrainzSetup({ onDone }: { onDone?: (message: string) => void }) {
  const { history } = useListenHistory();
  const scrobbling = useScrobbleStatus();
  const connected = scrobbling.data?.listenbrainz.connected === true;
  const ready = Boolean(history?.listenbrainz || connected);
  return (
    <>
      <ListenBrainzProfile />
      <ScrobbleStatusSection
        provider="listenbrainz"
        isError={scrobbling.isError}
        data={scrobbling.data}
      />
      {onDone && ready && (
        <button
          type="button"
          className="btn btn-primary"
          onClick={() =>
            onDone(
              connected
                ? "ListenBrainz settings saved."
                : "Discover will use your ListenBrainz history.",
            )
          }
        >
          Done
        </button>
      )}
    </>
  );
}

function KoitoDetail({ section }: { section: string }) {
  const { history, save } = useListenHistory();
  const status = useScrobbleStatus();
  return (
    <SettingsPage title="Koito" back={listeningParent(section)}>
      <SettingsGroup
        title="Listening history"
        note="Use your top artists from Koito to shape Discover."
      >
        <SettingsRow label="Koito URL" htmlFor="listening-history-koito">
          <SettingsCommitInput
            id="listening-history-koito"
            type="url"
            placeholder="https://koito.example.com:4110"
            autoComplete="off"
            disabled={!history}
            value={history?.koito ?? ""}
            onCommit={(value) => save({ koito: value.trim() || null })}
          />
        </SettingsRow>
      </SettingsGroup>
      <ScrobbleStatusSection provider="koito" isError={status.isError} data={status.data} />
    </SettingsPage>
  );
}

function ResetRecommendations() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { showSuccess } = useToast();
  const [open, setOpen] = useState(false);
  const reset = useMutation({
    mutationFn: () => parseResponse(discoveryClient.feedback.reset.$post()),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.tasteFeedback(user?.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.discovery(user?.id) });
      void queryClient.resetQueries({ queryKey: queryKeys.exploreArtists(user?.id) });
      setOpen(false);
      showSuccess("Recommendations reset");
    },
  });
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(true)}>
        Reset…
      </button>
      <ConfirmModal
        open={open}
        title="Reset your recommendations?"
        body="This clears past feedback and shows hidden artists again. Your Favorites, Blocklist and listening history stay."
        confirmLabel="Reset"
        busyLabel="Resetting…"
        busy={reset.isPending}
        error={reset.isError ? "Couldn’t reset recommendations. Try again." : null}
        onCancel={() => {
          reset.reset();
          setOpen(false);
        }}
        onConfirm={() => reset.mutate()}
      />
    </>
  );
}

type SpotifyHistorySummary = InferResponseType<
  (typeof discoveryClient)["spotify-import"]["$get"],
  200
>["summary"];

const spotifyHistoryHelp = (summary: NonNullable<SpotifyHistorySummary>) =>
  [
    summary.plays ? `${summary.plays.toLocaleString()} plays` : null,
    `${summary.artists.toLocaleString()} artists`,
    formatDate(new Date(summary.importedAt), { month: "short", day: "numeric", year: "numeric" }),
  ]
    .filter(Boolean)
    .join(" · ");

function ImportedHistoryDetail({ back }: { back: string }) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { showSuccess, showError } = useToast();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const query = spotifyHistoryQueryOptions(user?.id);
  const { data: summary } = useQuery(query);

  const run = async (action: () => Promise<{ summary: SpotifyHistorySummary }>, done: string) => {
    setBusy(true);
    try {
      queryClient.setQueryData(query.queryKey, (await action()).summary);
      showSuccess(done);
    } catch (error) {
      const failure = readApiError(error);
      showError(failure.error || failure.text || "Couldn't update your imported history");
    } finally {
      setBusy(false);
    }
  };

  const importFiles = (files: File[]) =>
    run(() => importHistoryFiles(files), "History imported. Your recommendations are rebuilding.");

  const remove = () => {
    if (!window.confirm("Remove your imported history from your recommendations?")) return;
    void run(
      () => parseResponse(discoveryClient["spotify-import"].$delete()),
      "Imported history removed.",
    );
  };

  return (
    <SettingsPage title="Import a file" back={back}>
      <SettingsGroup
        title="Spotify or YouTube Music"
        note="Imported plays shape Discover and Daily Mixes. They stay out of Wrapped, your play history and scrobbles."
      >
        <SettingsRow
          label="ZIP or JSON file"
          help={
            summary ? (
              spotifyHistoryHelp(summary)
            ) : (
              <>
                Get yours from{" "}
                <a
                  href={SPOTIFY_PRIVACY_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="settings-link"
                >
                  Spotify
                </a>{" "}
                or{" "}
                <a
                  href={GOOGLE_TAKEOUT_URL}
                  target="_blank"
                  rel="noreferrer"
                  className="settings-link"
                >
                  Google Takeout
                </a>
                . Takeout exports need to be JSON, not HTML.
              </>
            )
          }
        >
          <input
            ref={fileInput}
            type="file"
            accept=".zip,.json,application/zip,application/json"
            multiple
            hidden
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = "";
              if (files.length) void importFiles(files);
            }}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            {busy ? <DotLoader size="xs" label={null} /> : null}
            {summary ? "Replace" : "Import"}
          </button>
          {summary ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={remove}
            >
              Remove
            </button>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

const HISTORY_TITLE = "Bring your own history";

function HistorySources() {
  const { user } = useAuth();
  const { data: spotify } = useQuery(spotifyHistoryQueryOptions(user?.id));
  const { history } = useListenHistory();
  const { historyServers, shownHistoryServers } = useVisibleHistoryServers();
  return (
    <SettingsPage title={HISTORY_TITLE} back="Listening">
      <SettingsGroup title="From a file">
        <SettingsServiceRow
          to="listening/history/spotify"
          name="Spotify or YouTube Music"
          detail={spotify ? spotifyHistoryHelp(spotify) : "Import a ZIP or JSON file."}
        />
      </SettingsGroup>
      <SettingsGroup title="From a service" note="Use your top artists to shape recommendations.">
        {PROVIDERS.map((id) => (
          <SettingsServiceRow
            key={id}
            name={PROVIDER_LABELS[id]}
            to={`listening/history/${id}`}
            status={history ? connectionStatus(Boolean(history[id])) : null}
          />
        ))}
      </SettingsGroup>
      {shownHistoryServers.length ? (
        <SettingsGroup title="Media servers">
          {shownHistoryServers.map((id) => (
            <SettingsServiceRow
              key={id}
              to={`listening/history/${id}`}
              name={historyServerLabel(id)}
              status={
                historyServers.data
                  ? historyServerStatus(
                      historyServers.data.servers.find((server) => server.provider === id),
                    )
                  : null
              }
            />
          ))}
        </SettingsGroup>
      ) : null}
    </SettingsPage>
  );
}

function ScrobblingServices() {
  const { data, isError } = useScrobbleStatus();
  return (
    <SettingsPage title="Scrobbling" back="Listening">
      <SettingsGroup
        title="Send new plays"
        note="Scrobbling shares what you play in Aurral with the services you connect."
      >
        {isError ? (
          <SettingsNote tone="warning">Couldn’t load scrobbling services.</SettingsNote>
        ) : null}
        {PROVIDERS.map((id) => (
          <SettingsServiceRow
            key={id}
            name={PROVIDER_LABELS[id]}
            to={`listening/scrobbling/${id}`}
            status={data ? connectionStatus(data[id].connected) : null}
          />
        ))}
      </SettingsGroup>
    </SettingsPage>
  );
}

function scrobblingStatus({
  data,
  isError,
}: ReturnType<typeof useScrobbleStatus>): ServiceStatus | null {
  if (isError) return { label: "Unavailable", tone: "error" };
  if (!data) return null;
  const destinations = PROVIDERS.filter((id) => data[id].connected).map(
    (id) => PROVIDER_LABELS[id],
  );
  return destinations.length ? { label: destinations.join(", ") } : connectionStatus(false);
}

function ListeningOverview() {
  const { user } = useAuth();
  const { levelingEnabled, setLevelingEnabled } = useAudioQueue();
  const { history } = useListenHistory();
  const scrobbling = useScrobbleStatus();
  const { data: spotify } = useQuery(spotifyHistoryQueryOptions(user?.id));
  const { data: historyServers } = useHistoryServers();
  const blocklistStatus = useBlocklistStatus();
  const sources = [
    spotify?.plays ? `${spotify.plays.toLocaleString()} imported plays` : null,
    ...PROVIDERS.filter((id) => history?.[id]).map((id) => PROVIDER_LABELS[id]),
    ...HISTORY_SERVERS.filter((id) =>
      historyServers?.servers.some((server) => server.provider === id),
    ).map(historyServerLabel),
  ].filter(Boolean);
  const syncFailed = historyServers?.servers.some((server) => server.lastError);

  return (
    <SettingsPage title="Listening">
      <SettingsGroup title="Playback">
        <SettingsRow
          label="Volume leveling"
          htmlFor="volume-leveling"
          help="Keep songs at a similar volume."
        >
          <PillToggle
            id="volume-leveling"
            aria-label="Volume leveling"
            checked={levelingEnabled}
            onChange={(event) => setLevelingEnabled(event.target.checked)}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsGroup title="Recommendations" actions={<ResetRecommendations />}>
        <SettingsServiceRow
          to="listening/listenbrainz"
          name="ListenBrainz"
          detail={
            history?.listenbrainz ? "@" + history.listenbrainz : "Discover music and share plays."
          }
          status={scrobbling.data?.listenbrainz.connected ? { label: "Sharing plays" } : null}
        />
        <SettingsServiceRow
          to="listening/blocklist"
          name="Blocklist"
          detail="Artists and genres hidden from Discover."
          status={blocklistStatus}
        />
      </SettingsGroup>
      <SettingsGroup title="Listening history">
        <SettingsServiceRow
          to="listening/history"
          name={HISTORY_TITLE}
          status={syncFailed ? { label: "Sync failed", tone: "error" } : null}
          detail={sources.join(" · ") || "Spotify, YouTube Music and more"}
        />
        <SettingsServiceRow
          to="listening/scrobbling"
          name="Scrobbling"
          detail="Send new plays to another service."
          status={scrobblingStatus(scrobbling)}
        />
      </SettingsGroup>
    </SettingsPage>
  );
}

function listeningParent(section: string | undefined) {
  if (section === "history") return HISTORY_TITLE;
  if (section === "scrobbling") return "Scrobbling";
  return "Listening";
}

export function ListeningSection() {
  const { path } = useSettingsRoute();
  const [, section = "", detail] = (path ?? "").split("/");
  const item = detail ?? section;
  const back = listeningParent(section);
  const provider = PROVIDERS.find((id) => id === item);
  if (provider === "listenbrainz")
    return (
      <SettingsPage title="ListenBrainz" back={back}>
        <ListenBrainzSetup />
      </SettingsPage>
    );
  if (provider === "koito") return <KoitoDetail section={section} />;
  if (item === "spotify") return <ImportedHistoryDetail back={back} />;
  const server = HISTORY_SERVERS.find((id) => id === item);
  if (server === "plex") return <PlexDetail back={back} />;
  if (server) return <HistoryServerDetail key={server} provider={server} back={back} />;
  if (item === "blocklist") return <BlocklistDetail />;
  if (item === "history") return <HistorySources />;
  if (item === "scrobbling") return <ScrobblingServices />;
  return <ListeningOverview />;
}
