import "./AuthPages.css";
import { Suspense, lazy, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { useQuery, useMutation } from "@tanstack/react-query";
import { DISCOVERY_FEEDBACK_LIMIT } from "../../../lib/discoveryFeedback.ts";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import { parseResponse } from "hono/client";
import { connectStatusQueryOptions } from "../queryOptions.ts";
import { queryClient, queryKeys } from "../queryClient.ts";
import { discoveryClient } from "../utils/api/clients/discovery.ts";
import { searchClient } from "../utils/api/clients/search.ts";
import { artistSimilarQueryOptions } from "../utils/api/endpoints/artists.ts";
import {
  insertRelatedArtists,
  welcomeArtists,
  type ArtistChoice,
  type WelcomeArtist,
} from "../utils/welcomeArtists.ts";
import { useDebouncedValue } from "../hooks/useDebouncedValue.ts";
import ArtistImage from "../components/ArtistImage.tsx";
import { Check, Search } from "../components/icons.tsx";
import { onThisComputer } from "../utils/desktop.ts";
import { thisDevice } from "../utils/server.ts";
import { SettingsServiceRow } from "./Settings/SettingsLayout";
import { readSettingsPath } from "../navigation/settingsRoute";
import { configuredStatus } from "./Settings/utils/serviceStatus";
import { ONBOARDING_STEP_COUNT } from "./onboardingUtils.tsx";
import "./Settings/settings.css";

const WelcomeHistory = lazy(() => import("./WelcomeHistory"));
const SettingsModal = lazy(() => import("./Settings/SettingsModal"));

// A page served over HTTPS already has a domain, a reverse proxy or Tailscale in front of it.
const mayNeedConnect = onThisComputer || window.location.protocol === "http:";

function AwayFromHome() {
  const { data } = useQuery(connectStatusQueryOptions);
  if (!onThisComputer && !data?.available) return null;
  return (
    <section className="onboarding-section" aria-label="Away from home">
      <h3 className="onboarding-section__title">Away from home</h3>
      <div className="settings-card">
        <div className="onboarding-pitch">
          <p>
            Play your music on your phone anywhere, with no router setup. Aurral Connect gives this{" "}
            {onThisComputer ? "computer" : "server"} an address like <code>home.aurral.dev</code>.
            {onThisComputer && ` It works while Aurral is running and this ${thisDevice} is awake.`}
          </p>
          <p>14 days free, no card. Then $5/month or $50/year for up to 3 servers.</p>
        </div>
        <SettingsServiceRow
          to="connect"
          name="Aurral Connect"
          status={data ? configuredStatus(data.enabled) : null}
        />
      </div>
    </section>
  );
}

function useArtistSearch(text: string) {
  const term = text.trim();
  const query = useDebouncedValue(term, 300);
  const limit = 15;
  const results = useQuery({
    queryKey: queryKeys.searchCatalog(query, "artist", { limit }),
    enabled: query.length >= 2 && query === term,
    queryFn: async ({ signal }) => {
      const result = await parseResponse(
        searchClient.$get(
          { query: { q: query, scope: "artist", limit: String(limit) } },
          { init: { signal } },
        ),
      );
      return "scope" in result && result.scope === "artist" ? result.items : [];
    },
  });
  if (term.length < 2) return null;
  if (term !== query || results.isPending) return { message: "Searching…", artists: [] };
  if (results.isError) return { message: "Couldn’t search for artists. Try again.", artists: [] };
  return { message: results.data.length ? null : "No artists found", artists: results.data };
}

function useArtistPicks() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [grid, setGrid] = useState<ArtistChoice[]>(welcomeArtists);
  const [text, setText] = useState("");
  const search = useArtistSearch(text);
  const picks = grid.filter((artist) => artist.picked);

  async function toggle(artist: WelcomeArtist) {
    const { id, name } = artist;
    const current = grid.find((item) => item.id === id);
    const picked = !current?.picked;
    const expand = picked && current?.related !== "shown";
    const next: ArtistChoice = {
      ...artist,
      picked,
      related: expand ? "loading" : current.related,
    };
    if (search) setText("");
    setGrid((items) => {
      if (search && picked) return [next, ...items.filter((item) => item.id !== id)];
      return items.map((item) => (item.id === id ? next : item));
    });
    if (!expand) return;
    const result = await queryClient
      .fetchQuery(artistSimilarQueryOptions(id, name, 10))
      .catch(() => null);
    setGrid((items) => insertRelatedArtists(items, next, result?.artists ?? null));
  }

  const save = useMutation({
    mutationFn: async () => {
      if (!picks.length) return;
      const artists = picks.map(({ id, name }) => ({ id, name }));
      await parseResponse(discoveryClient.feedback.artists.$post({ json: { artists } }));
      await Promise.all(
        [
          queryKeys.catalogFavorites,
          queryKeys.libraryViewPrefix,
          queryKeys.libraryFavorites,
          queryKeys.discovery(user?.id),
          queryKeys.discoveryStatus(user?.id),
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );
    },
    onSuccess: () => navigate("/", { replace: true }),
  });

  return { grid, picks, text, setText, search, toggle, save };
}

function WelcomeActions({
  imported,
  hasPicks,
  save,
}: {
  imported: string | null;
  hasPicks: boolean;
  save: ReturnType<typeof useArtistPicks>["save"];
}) {
  const action = hasPicks || imported ? "Continue" : "Skip";
  return (
    <footer className="welcome-actions">
      {save.isError && (
        <p className="onboarding-error" role="alert">
          Couldn’t save your picks. Try again.
        </p>
      )}
      {imported && (
        <span role="status" className="welcome-imported">
          {imported}
        </span>
      )}
      <Link to="?history=sources" state="from-artists">
        Bring your own history
      </Link>
      <button
        type="button"
        className="btn btn-primary"
        disabled={save.isPending}
        onClick={() => save.mutate()}
      >
        {save.isPending ? "Saving…" : action}
      </button>
    </footer>
  );
}

function ArtistPicker({ imported }: { imported: string | null }) {
  const { user } = useAuth();
  const { grid, picks, text, setText, search, toggle, save } = useArtistPicks();
  const atLimit = picks.length >= DISCOVERY_FEEDBACK_LIMIT;

  return (
    <>
      <div className="welcome-tools">
        <label className="welcome-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label="Search artists"
            placeholder="Search artists"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
        <span role="status">
          {picks.length} picked{atLimit && " (max)"}
        </span>
      </div>
      {search?.message && (
        <p className="onboarding-hint" role="status">
          {search.message}
        </p>
      )}
      <div className="welcome-grid">
        {(search?.artists ?? grid).map((artist) => {
          const pick = picks.find((item) => item.id === artist.id);
          return (
            <button
              type="button"
              key={artist.id}
              className="welcome-artist"
              aria-pressed={!!pick}
              aria-label={artist.name}
              aria-busy={pick?.related === "loading"}
              onClick={() => void toggle(artist)}
              disabled={save.isPending || (atLimit && !pick)}
            >
              <span className="welcome-portrait">
                <ArtistImage src={artist.image} mbid={artist.id} alt={artist.name} sizes="96px" />
                {pick && (
                  <span className="welcome-check">
                    <Check aria-hidden="true" />
                  </span>
                )}
              </span>
              {artist.name}
            </button>
          );
        })}
      </div>
      {picks.some((pick) => pick.related === "failed") && (
        <p className="onboarding-hint" role="status">
          Couldn’t load some related artists. You can still continue.
        </p>
      )}
      {mayNeedConnect && user?.role === "admin" && <AwayFromHome />}
      <WelcomeActions imported={imported} hasPicks={picks.length > 0} save={save} />
    </>
  );
}

export default function Welcome() {
  const location = useLocation();
  const history = new URLSearchParams(location.search).get("history");
  const [imported, setImported] = useState<string | null>(null);
  const title = history ? "Bring your own history" : "Pick artists you love";
  useDocumentTitle(title);
  const logo = useSiteLogo();
  const progress = (
    <div className="onboarding-progress__meta">
      <img
        src={logo.src}
        alt=""
        className={`onboarding-logo-anchor onboarding-logo-anchor--compact${logo.className}`}
      />
      <span className="onboarding-progress__count">
        Step {ONBOARDING_STEP_COUNT} of {ONBOARDING_STEP_COUNT}
      </span>
    </div>
  );
  return (
    <div className="onboarding-page welcome-page">
      {history && (
        <Suspense fallback={null}>
          <WelcomeHistory source={history} onImported={setImported}>
            {progress}
          </WelcomeHistory>
        </Suspense>
      )}
      <div className="welcome-content" hidden={!!history}>
        {progress}
        <h2 className="onboarding-title">Pick artists you love</h2>
        <p className="onboarding-hint">Aim for 10 to shape Discover. You can start with fewer.</p>
        <ArtistPicker imported={imported} />
      </div>
      {readSettingsPath(location.search) !== null && (
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
      )}
    </div>
  );
}
