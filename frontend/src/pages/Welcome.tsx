import "./AuthPages.css";
import { Suspense, lazy } from "react";
import { useLocation, useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "../contexts/AuthContext";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import {
  connectStatusQueryOptions,
  listeningHistoryQueryOptions,
  spotifyHistoryQueryOptions,
} from "../queryOptions.ts";
import { onThisComputer } from "../utils/desktop.ts";
import { SettingsServiceRow } from "./Settings/SettingsLayout";
import { readSettingsPath } from "../navigation/settingsRoute";
import { configuredStatus } from "./Settings/utils/serviceStatus";
import {
  HISTORY_SERVERS,
  historyServerLabel,
  historyServerStatus,
  useHistoryServers,
} from "./Settings/sections/listening/HistoryServers";
import { OnboardingStep, OnboardingStepHeader, ONBOARDING_STEP_COUNT } from "./onboardingUtils.tsx";
import "./Settings/settings.css";

const SettingsModal = lazy(() => import("./Settings/SettingsModal"));

function AwayFromHome() {
  const { data } = useQuery(connectStatusQueryOptions);
  return (
    <section className="onboarding-section" aria-label="Away from home">
      <h3 className="onboarding-section__title">Away from home</h3>
      <div className="settings-card">
        <div className="onboarding-pitch">
          <p>
            Play your music on your phone anywhere, with no router setup. Aurral Connect gives this
            computer an address like <code>home.aurral.dev</code>. It works while Aurral is running
            and this computer is awake.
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

function HistoryServerRows() {
  const { data } = useHistoryServers();
  return HISTORY_SERVERS.map((id) => (
    <SettingsServiceRow
      key={id}
      to={`listening/${id}`}
      name={historyServerLabel(id)}
      status={
        data ? historyServerStatus(data.servers.find((server) => server.provider === id)) : null
      }
    />
  ));
}

export default function Welcome() {
  const { user, hasPermission } = useAuth();
  const awayFromHome = onThisComputer && hasPermission("accessSettings");
  const title = awayFromHome ? "Finish setup" : "Listening history";
  useDocumentTitle(title);
  const logo = useSiteLogo();
  const navigate = useNavigate();
  const location = useLocation();
  const { data: history } = useQuery(listeningHistoryQueryOptions(user?.id));
  const { data: spotify } = useQuery(spotifyHistoryQueryOptions(user?.id));

  return (
    <div className="onboarding-page">
      <div className="onboarding-card-shell">
        <div className="onboarding-card">
          <div className="onboarding-progress">
            <div className="onboarding-progress__dots" aria-hidden="true">
              {Array.from({ length: ONBOARDING_STEP_COUNT }, (_, i) => (
                <div key={i} className="onboarding-progress__dot is-complete" />
              ))}
            </div>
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
          </div>
          <OnboardingStep>
            <OnboardingStepHeader title={title} />
            {awayFromHome ? <AwayFromHome /> : null}
            <section className="onboarding-section" aria-label="Listening history">
              <h3 className="onboarding-section__title">Listening history</h3>
              <div className="settings-card">
                <SettingsServiceRow
                  to="listening/listenbrainz"
                  name="ListenBrainz"
                  status={history ? configuredStatus(Boolean(history.listenbrainz)) : null}
                />
                <SettingsServiceRow
                  to="listening/spotify"
                  name="Spotify"
                  status={spotify === undefined ? null : configuredStatus(Boolean(spotify))}
                />
                {hasPermission("accessSettings") ? <HistoryServerRows /> : null}
              </div>
            </section>
          </OnboardingStep>
          <div className="onboarding-actions">
            <button
              type="button"
              className="btn btn-primary btn--grow"
              onClick={() => navigate("/", { replace: true })}
            >
              Go to Aurral
            </button>
          </div>
        </div>
      </div>
      {readSettingsPath(location.search) !== null ? (
        <Suspense fallback={null}>
          <SettingsModal />
        </Suspense>
      ) : null}
    </div>
  );
}
