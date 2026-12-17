import type { ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "react-router";
import spotify from "../../images/logos/spotify-color.svg";
import youtube from "../../images/logos/youtube-music-color.svg";
import listenbrainz from "../../images/logos/listenbrainz-color.svg";
import { ArrowLeft, ChevronRight } from "../components/icons.tsx";
import { useAuth } from "../contexts/AuthContext";
import { useHistoryServers, usePlex } from "../hooks/useHistoryServers.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { listeningHistoryQueryOptions, spotifyHistoryQueryOptions } from "../queryOptions.ts";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import {
  GOOGLE_TAKEOUT_URL,
  HISTORY_SERVERS,
  HISTORY_SERVER_FIELDS,
  SPOTIFY_PRIVACY_URL,
  connectHistoryServer,
  historyServerLabel,
  importHistoryFiles,
  saveListeningHistory,
  signInWithPlex,
  type HistoryServerProvider,
  type LoginHistoryServer,
} from "../utils/api/endpoints/listeningHistory.ts";

const SOURCES = ["spotify", "youtube", "listenbrainz", ...HISTORY_SERVERS] as const;
type Source = (typeof SOURCES)[number];
type Imported = (message: string) => void;

const SERVICES = {
  spotify: {
    name: "Spotify",
    hint: "Listening history export",
    icon: <img src={spotify} alt="" />,
  },
  youtube: {
    name: "YouTube Music",
    hint: "Google Takeout export",
    icon: <img src={youtube} alt="" />,
  },
  listenbrainz: { name: "ListenBrainz", hint: "Username", icon: <img src={listenbrainz} alt="" /> },
  navidrome: {
    name: historyServerLabel("navidrome"),
    hint: "Server address and login",
    icon: (
      <svg viewBox="0 0 24 24">
        <path
          stroke="#35bfaa"
          strokeWidth="2"
          strokeLinecap="round"
          d="M3 10v4m4-9v14m5-17v20m5-16v12m4-8v4"
        />
      </svg>
    ),
  },
  plex: {
    name: historyServerLabel("plex"),
    hint: "Sign in with Plex",
    icon: (
      <svg viewBox="0 0 24 24">
        <path fill="#e5a00d" d="M5 1h7l7 11-7 11H5l7-11z" />
      </svg>
    ),
  },
  jellyfin: {
    name: historyServerLabel("jellyfin"),
    hint: "Server address and API key",
    icon: (
      <svg viewBox="0 0 24 24">
        <path
          fill="#74affb"
          fillRule="evenodd"
          d="M12 1Q9 1 1 20Q0 23 12 23T23 20Q15 1 12 1M12 6Q10 8 5 19Q12 20 19 19Q14 8 12 6M12 11 9 17H15Z"
        />
      </svg>
    ),
  },
};

function ImportForm({
  children,
  action,
  submit,
  onImported,
}: {
  children: ReactNode;
  action: string;
  submit: (data: FormData) => Promise<string>;
  onImported: Imported;
}) {
  const mutation = useMutation({ mutationFn: submit });
  return (
    <form
      className="onboarding-fields"
      onSubmit={(event) => {
        event.preventDefault();
        mutation.mutate(new FormData(event.currentTarget), { onSuccess: onImported });
      }}
    >
      {children}
      {mutation.isError && (
        <p className="onboarding-error" role="alert">
          {getApiErrorMessage(mutation.error, "Couldn’t import your history. Try again.")}
        </p>
      )}
      <button className="btn btn-primary" type="submit" disabled={mutation.isPending}>
        {mutation.isPending ? "Working…" : action}
      </button>
    </form>
  );
}

function FileHistory({
  source,
  onImported,
}: {
  source: "spotify" | "youtube";
  onImported: Imported;
}) {
  const { user } = useAuth();
  const options = spotifyHistoryQueryOptions(user?.id);
  const summary = useQuery(options);
  if (summary.isPending) return <p role="status">Checking for existing history…</p>;
  if (summary.isError)
    return <p role="alert">Couldn’t check for existing history. Go back and try again.</p>;
  return (
    <ImportForm
      action={summary.data ? "Replace imported history" : "Import history"}
      onImported={onImported}
      submit={async (data) => {
        const files = data.getAll("files").filter((file) => typeof file !== "string");
        const result = await importHistoryFiles(files);
        queryClient.setQueryData(options.queryKey, result.summary);
        return "History imported. Your recommendations are rebuilding.";
      }}
    >
      <p className="onboarding-hint">
        {source === "spotify" ? (
          <>
            Request your listening history from{" "}
            <a href={SPOTIFY_PRIVACY_URL} target="_blank" rel="noreferrer">
              Spotify
            </a>
            , then choose the ZIP or JSON files you receive.
          </>
        ) : (
          <>
            Export your YouTube history as JSON from{" "}
            <a href={GOOGLE_TAKEOUT_URL} target="_blank" rel="noreferrer">
              Google Takeout
            </a>
            , then choose the ZIP or JSON files you receive.
          </>
        )}
      </p>
      <div className="onboarding-field">
        <label htmlFor="history-files">Listening history files</label>
        <input
          id="history-files"
          type="file"
          name="files"
          accept=".zip,.json,application/zip,application/json"
          multiple
          required
        />
      </div>
      {summary.data && (
        <p className="onboarding-hint">
          This replaces your previous file import. Choose both exports together to include Spotify
          and YouTube Music.
        </p>
      )}
    </ImportForm>
  );
}

function HistoryField({
  name,
  label,
  type = "text",
  placeholder,
  initial,
}: {
  name: string;
  label: string;
  type?: "url" | "text" | "password";
  placeholder?: string;
  initial?: string;
}) {
  return (
    <div className="onboarding-field">
      <label htmlFor={name}>{label}</label>
      <input
        id={name}
        className="artist-input"
        name={name}
        type={type}
        required
        autoComplete="off"
        placeholder={placeholder}
        defaultValue={initial}
      />
    </div>
  );
}

function ListenBrainzHistory({ onImported }: { onImported: Imported }) {
  const { user } = useAuth();
  const options = listeningHistoryQueryOptions(user?.id);
  const history = useQuery(options);
  if (history.isPending) return <p role="status">Loading…</p>;
  if (history.isError) return <p role="alert">Couldn’t load your ListenBrainz username.</p>;
  return (
    <ImportForm
      action="Use ListenBrainz history"
      onImported={onImported}
      submit={async (data) => {
        const username = String(data.get("username")).trim();
        if (!username) throw new Error("Enter a ListenBrainz username.");
        const result = await saveListeningHistory({ listenbrainz: username });
        queryClient.setQueryData(options.queryKey, result);
        return "Discover will use your ListenBrainz history.";
      }}
    >
      <p className="onboarding-hint">Use your public ListenBrainz plays to shape Discover.</p>
      <HistoryField
        name="username"
        label="ListenBrainz username"
        initial={history.data.listenbrainz ?? undefined}
      />
    </ImportForm>
  );
}

function PlexHistory({ onImported }: { onImported: Imported }) {
  const { user } = useAuth();
  const plex = usePlex();
  if (plex.isPending) return <p role="status">Loading…</p>;
  if (plex.isError) return <p role="alert">Couldn’t load Plex. Go back and try again.</p>;
  return (
    <ImportForm
      action="Sign in with Plex"
      onImported={onImported}
      submit={async (data) => {
        const url = String(data.get("url") ?? "").trim();
        await signInWithPlex(url || undefined);
        void queryClient.invalidateQueries({ queryKey: queryKeys.plex(user?.id) });
        return "Plex connected. Importing plays.";
      }}
    >
      {plex.data.connected ? (
        <p className="onboarding-hint">Sign in to import your Plex plays.</p>
      ) : (
        <>
          <p className="onboarding-hint">Sign in with the Plex account that owns the server.</p>
          <HistoryField name="url" label="Server URL" type="url" placeholder="http://plex:32400" />
        </>
      )}
    </ImportForm>
  );
}

function LoginServerHistory({
  source,
  lastError,
  initialUrl,
  initialUsername,
  needsUrl,
  onImported,
}: {
  source: LoginHistoryServer;
  lastError?: string | null;
  initialUrl?: string;
  initialUsername?: string;
  needsUrl: boolean;
  onImported: Imported;
}) {
  const fields = HISTORY_SERVER_FIELDS[source];
  return (
    <ImportForm
      action="Connect and import"
      onImported={onImported}
      submit={async (data) => {
        const url = needsUrl ? String(data.get("url") ?? "").trim() : undefined;
        await connectHistoryServer(source, {
          ...(url !== undefined && { url }),
          username: String(data.get("username")),
          secret: String(data.get("secret")),
        });
        return `${fields.label} connected. Importing plays.`;
      }}
    >
      {lastError && (
        <p role="alert" className="onboarding-error">
          {lastError}
        </p>
      )}
      <p className="onboarding-hint">{fields.help}</p>
      {needsUrl ? (
        <HistoryField
          name="url"
          label="Server URL"
          type="url"
          placeholder={fields.url}
          initial={initialUrl}
        />
      ) : null}
      <HistoryField name="username" label={fields.username} initial={initialUsername} />
      <HistoryField name="secret" label={fields.secret} type="password" />
    </ImportForm>
  );
}

function resolveLoginServerProps(
  source: LoginHistoryServer,
  data: NonNullable<ReturnType<typeof useHistoryServers>["data"]>,
  isAdmin: boolean,
  supportsShared: boolean,
) {
  const server = data.servers.find((entry) => entry.provider === source);
  const configured = supportsShared ? data.configured[source] : undefined;
  return {
    lastError: server?.lastError,
    initialUrl: configured?.url ?? server?.url,
    initialUsername: server?.username,
    needsUrl: isAdmin && !configured?.configured,
  };
}

function ServerHistory({
  source,
  onImported,
}: {
  source: HistoryServerProvider;
  onImported: Imported;
}) {
  const { user, hasFeature } = useAuth();
  const servers = useHistoryServers();
  if (servers.isPending) return <p role="status">Loading…</p>;
  if (servers.isError)
    return <p role="alert">Couldn’t load the connection. Go back and try again.</p>;
  const server = servers.data.servers.find((entry) => entry.provider === source);
  if (server && !server.lastError)
    return <p role="status">Your {SERVICES[source].name} history is already connected.</p>;
  const connected = (message: string) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.historyServers(user?.id) });
    onImported(message);
  };
  if (source === "plex") return <PlexHistory onImported={connected} />;
  const loginProps = resolveLoginServerProps(
    source,
    servers.data,
    user?.role === "admin",
    hasFeature("sharedHistoryServers"),
  );
  return <LoginServerHistory source={source} {...loginProps} onImported={connected} />;
}

function SourceDetail({ source, onImported }: { source: Source; onImported: Imported }) {
  if (source === "spotify" || source === "youtube")
    return <FileHistory source={source} onImported={onImported} />;
  if (source === "listenbrainz") return <ListenBrainzHistory onImported={onImported} />;
  return <ServerHistory source={source} onImported={onImported} />;
}

export default function WelcomeHistory({
  source,
  children,
  onImported,
}: {
  source: string;
  children: ReactNode;
  onImported: Imported;
}) {
  const { user, hasFeature } = useAuth();
  const isAdmin = user?.role === "admin";
  const supportsShared = hasFeature("sharedHistoryServers");
  const plex = usePlex(!isAdmin);
  const historyServers = useHistoryServers(!isAdmin);
  const configured = supportsShared ? historyServers.data?.configured : undefined;
  const navigate = useNavigate();
  const state: unknown = useLocation().state;
  const available = SOURCES.filter((id) => {
    if (id === "plex") return isAdmin || plex.data?.connected;
    if (id === "navidrome" || id === "jellyfin") {
      return isAdmin || Boolean(configured?.[id].configured);
    }
    return true;
  });
  const selected = available.find((id) => id === source);
  const back = () => {
    if (state === "from-artists" || state === "from-sources") navigate(-1);
    else navigate(selected ? "?history=sources" : "/welcome", { replace: true });
  };
  const done = (message: string) => {
    onImported(message);
    if (state === "from-sources") navigate(-2);
    else navigate("/welcome", { replace: true });
  };
  return (
    <div className="welcome-content welcome-history">
      <header>
        <button type="button" className="btn btn-ghost" onClick={back}>
          <ArrowLeft aria-hidden="true" />
          {selected ? "Back to services" : "Back to artists"}
        </button>
        {children}
      </header>
      <h2 className="onboarding-title">
        {selected ? SERVICES[selected].name : "Bring your own history"}
      </h2>
      {selected ? (
        <SourceDetail key={selected} source={selected} onImported={done} />
      ) : (
        <>
          <p className="onboarding-hint">Where have you been listening?</p>
          <div className="welcome-services">
            {available.map((id) => (
              <Link
                key={id}
                to={`?history=${id}`}
                state={state === "from-artists" ? "from-sources" : null}
              >
                <span aria-hidden="true">{SERVICES[id].icon}</span>
                <span>
                  {SERVICES[id].name}
                  <small>{SERVICES[id].hint}</small>
                </span>
                <ChevronRight aria-hidden="true" />
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
