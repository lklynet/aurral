import "./AuthPages.css";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, RefObject } from "react";
import { parseResponse } from "hono/client";
import { useNavigate } from "react-router";
import { onboardingClient } from "../utils/api/clients/onboarding.ts";
import { setStoredAuth } from "../utils/api/core.ts";
import { invalidateBootstrapCache } from "../utils/appHealth.ts";
import { useAuth } from "../contexts/AuthContext";
import { useAurralAccount } from "../contexts/AurralAccountContext";
import { approveConnectLink } from "../hosted/connectAuth.ts";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useSiteLogo } from "../hooks/useSiteLogo";
import { OnboardingStep, OnboardingStepHeader, OnboardingHint } from "./onboardingUtils.tsx";
import PillToggle from "../components/PillToggle";
import DownloadFolderField from "../components/DownloadFolderField";
import { DotLoader } from "../components/DotLoader";
import {
  ONBOARDING_HERO_LOGO_SIZE,
  ONBOARDING_COMPACT_LOGO_SIZE,
  ONBOARDING_STEP_COUNT,
  STEPS,
} from "./onboardingUtils.tsx";
import { getApiErrorMessage } from "../utils/api/errors.ts";
import { desktop, onThisComputer } from "../utils/desktop.ts";
import { forgetActiveServer } from "../utils/server.ts";

import { ChevronRight, ChevronLeft } from "../components/icons";

type ExistingMusicMode = "read-in-place" | "import";

type HubLinkState =
  | { state: "none"; origin: string }
  | { state: "pending"; code: string; expiresAt: number; origin: string }
  | { state: "linked"; handle: string; origin: string };

const EXISTING_MUSIC_MODES: { value: ExistingMusicMode; label: string }[] = [
  { value: "read-in-place", label: "Read in place" },
  { value: "import", label: "Import" },
];

const EXISTING_MUSIC_HINTS: Record<ExistingMusicMode, string> = {
  "read-in-place": "Aurral plays these files where they are and never changes them.",
  import: "Aurral copies these files into the Library folder. The originals stay put.",
};

const HUB_POLL_MS = 2500;

const clockTime = (time: number) =>
  new Date(time).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

function OnboardingLocalAccountFields({
  logo,
  startingHub,
  cancellingHub,
  authUser,
  authPassword,
  authPasswordConfirm,
  passwordTooShort,
  passwordMismatch,
  onStartHubLink,
  onAuthUserChange,
  onAuthPasswordChange,
  onAuthPasswordConfirmChange,
}: {
  logo: ReturnType<typeof useSiteLogo>;
  startingHub: boolean;
  cancellingHub: boolean;
  authUser: string;
  authPassword: string;
  authPasswordConfirm: string;
  passwordTooShort: boolean;
  passwordMismatch: boolean;
  onStartHubLink: () => void;
  onAuthUserChange: (value: string) => void;
  onAuthPasswordChange: (value: string) => void;
  onAuthPasswordConfirmChange: (value: string) => void;
}) {
  return (
    <>
      <div className="onboarding-hub-option">
        <button
          type="button"
          className="btn btn-secondary btn--full"
          disabled={startingHub || cancellingHub}
          onClick={onStartHubLink}
        >
          {startingHub ? (
            <DotLoader size="sm" label={null} />
          ) : (
            <img
              src={logo.src}
              alt=""
              aria-hidden="true"
              className={`auth-brand-mark${logo.className}`}
            />
          )}
          {startingHub ? "Connecting…" : "Continue with Aurral"}
        </button>
        <p className="onboarding-hub-option__hint">
          Google, GitHub, Discord, or email. Adds friends on other servers.
        </p>
      </div>

      <div className="login-divider">
        <span>or</span>
      </div>

      <div className="onboarding-field">
        <label htmlFor="onboarding-username">Username</label>
        <input
          className="artist-input"
          id="onboarding-username"
          type="text"
          autoComplete="off"
          placeholder="Username"
          value={authUser}
          onChange={(e) => onAuthUserChange(e.target.value)}
        />
      </div>
      <div className="onboarding-field">
        <label htmlFor="onboarding-password">Password</label>
        <input
          className="artist-input"
          id="onboarding-password"
          type="password"
          autoComplete="new-password"
          placeholder="Password"
          value={authPassword}
          onChange={(e) => onAuthPasswordChange(e.target.value)}
          aria-invalid={passwordTooShort ? "true" : undefined}
        />
        {passwordTooShort ? (
          <p className="onboarding-field__error" role="alert">
            Password must be at least 8 characters.
          </p>
        ) : null}
      </div>
      <div className="onboarding-field">
        <label htmlFor="onboarding-password-confirm">Confirm password</label>
        <input
          className="artist-input"
          id="onboarding-password-confirm"
          type="password"
          autoComplete="new-password"
          placeholder="Confirm password"
          value={authPasswordConfirm}
          onChange={(e) => onAuthPasswordConfirmChange(e.target.value)}
          aria-invalid={passwordMismatch ? "true" : undefined}
        />
        {passwordMismatch ? (
          <p className="onboarding-field__error" role="alert">
            Passwords do not match.
          </p>
        ) : null}
      </div>
    </>
  );
}

function OnboardingNetworkOption({
  hubPending,
  localNetworkBypass,
  onChangeBypass,
}: {
  hubPending: boolean;
  localNetworkBypass: boolean;
  onChangeBypass: (checked: boolean) => void;
}) {
  if (hubPending) return null;
  if (onThisComputer) {
    return (
      <OnboardingHint>
        Your phone and Subsonic apps sign in with this when they connect.
      </OnboardingHint>
    );
  }
  return (
    <>
      <div className="onboarding-toggle-row">
        <span>Auto-login on local network</span>
        <PillToggle
          checked={localNetworkBypass}
          onChange={(e) => onChangeBypass(e.target.checked)}
          aria-label="Auto-login on local network"
        />
      </div>
      <OnboardingHint>
        Skip sign-in on your local network. Change this in Settings → Users.
      </OnboardingHint>
    </>
  );
}

function OnboardingAdminStep({
  heroAnchorRef,
  logo,
  hubLink,
  hubHost,
  startingHub,
  cancellingHub,
  authUser,
  authPassword,
  authPasswordConfirm,
  passwordTooShort,
  passwordMismatch,
  localNetworkBypass,
  onStartHubLink,
  onCancelHubLink,
  onAuthUserChange,
  onAuthPasswordChange,
  onAuthPasswordConfirmChange,
  onChangeBypass,
}: {
  heroAnchorRef: React.RefObject<HTMLDivElement | null>;
  logo: ReturnType<typeof useSiteLogo>;
  hubLink: HubLinkState;
  hubHost: string;
  startingHub: boolean;
  cancellingHub: boolean;
  authUser: string;
  authPassword: string;
  authPasswordConfirm: string;
  passwordTooShort: boolean;
  passwordMismatch: boolean;
  localNetworkBypass: boolean;
  onStartHubLink: () => void;
  onCancelHubLink: () => void;
  onAuthUserChange: (value: string) => void;
  onAuthPasswordChange: (value: string) => void;
  onAuthPasswordConfirmChange: (value: string) => void;
  onChangeBypass: (checked: boolean) => void;
}) {
  return (
    <OnboardingStep>
      <div
        ref={heroAnchorRef}
        className="onboarding-logo-anchor onboarding-logo-anchor--hero"
        aria-hidden="true"
      />
      <OnboardingStepHeader
        title={onThisComputer ? "Create your account" : "Welcome to Aurral"}
        titleClassName="onboarding-title--hero"
      />
      <div className="onboarding-fields">
        {hubLink.state === "none" ? (
          <OnboardingLocalAccountFields
            logo={logo}
            startingHub={startingHub}
            cancellingHub={cancellingHub}
            authUser={authUser}
            authPassword={authPassword}
            authPasswordConfirm={authPasswordConfirm}
            passwordTooShort={passwordTooShort}
            passwordMismatch={passwordMismatch}
            onStartHubLink={onStartHubLink}
            onAuthUserChange={onAuthUserChange}
            onAuthPasswordChange={onAuthPasswordChange}
            onAuthPasswordConfirmChange={onAuthPasswordConfirmChange}
          />
        ) : null}

        {hubLink.state === "pending" ? (
          <div className="onboarding-hub-code-panel">
            <p className="onboarding-hub-option__hint">
              {hubHost} opens in a new tab with this code filled in.
            </p>
            <p className="onboarding-hub-code">{hubLink.code}</p>
            <a
              className="btn btn-secondary btn--full"
              href={`${hubLink.origin}/link?code=${hubLink.code}`}
              target="_blank"
              rel="noreferrer"
            >
              Open {hubHost}
            </a>
            <p className="onboarding-hub-option__hint">
              Waiting for {hubHost}. Expires at {clockTime(hubLink.expiresAt)}.
            </p>
            <button type="button" className="login-local-toggle" onClick={onCancelHubLink}>
              Use a local account instead
            </button>
          </div>
        ) : null}

        {hubLink.state === "linked" ? (
          <>
            <div className="onboarding-hub-linked">
              <span className="onboarding-hub-linked__avatar" aria-hidden="true">
                {hubLink.handle.slice(0, 1).toUpperCase()}
              </span>
              <div className="onboarding-hub-linked__meta">
                <span className="onboarding-hub-linked__handle">@{hubLink.handle}</span>
                <span className="onboarding-hub-linked__origin">{hubHost}</span>
              </div>
              <span className="onboarding-hub-linked__status">Linked</span>
            </div>
            <div className="onboarding-field">
              <label htmlFor="onboarding-username">Username on this server</label>
              <input
                className="artist-input"
                id="onboarding-username"
                type="text"
                autoComplete="off"
                placeholder="Username"
                value={authUser}
                onChange={(e) => onAuthUserChange(e.target.value)}
              />
            </div>
            <button type="button" className="login-local-toggle" onClick={onCancelHubLink}>
              Use a local account instead
            </button>
          </>
        ) : null}

        <OnboardingNetworkOption
          hubPending={hubLink.state === "pending"}
          localNetworkBypass={localNetworkBypass}
          onChangeBypass={onChangeBypass}
        />
      </div>
    </OnboardingStep>
  );
}

function OnboardingMusicStep({
  existingMusicPath,
  existingMusicMode,
  downloadFolderPath,
  onExistingMusicPathChange,
  onExistingMusicModeChange,
  onDownloadFolderPathChange,
}: {
  existingMusicPath: string;
  existingMusicMode: ExistingMusicMode;
  downloadFolderPath: string;
  onExistingMusicPathChange: (value: string) => void;
  onExistingMusicModeChange: (value: ExistingMusicMode) => void;
  onDownloadFolderPathChange: (value: string) => void;
}) {
  return (
    <OnboardingStep>
      <OnboardingStepHeader title="Your music" />
      <div className="onboarding-fields">
        <div className="onboarding-field">
          <label htmlFor="onboarding-existing-music">Music you already have</label>
          <DownloadFolderField
            id="onboarding-existing-music"
            value={existingMusicPath}
            suggestFolder={false}
            createOnConfirm={false}
            onChange={onExistingMusicPathChange}
          />
        </div>
        <div className="artist-segmented" role="group" aria-label="How Aurral uses this music">
          {EXISTING_MUSIC_MODES.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              className={`artist-segmented-button${existingMusicMode === value ? " is-active" : ""}`}
              aria-pressed={existingMusicMode === value}
              onClick={() => onExistingMusicModeChange(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <OnboardingHint>{EXISTING_MUSIC_HINTS[existingMusicMode]}</OnboardingHint>
        <div className="onboarding-field">
          <label htmlFor="onboarding-download-folder">Library folder</label>
          <DownloadFolderField
            id="onboarding-download-folder"
            value={downloadFolderPath}
            suggestFolder={!onThisComputer}
            onChange={onDownloadFolderPathChange}
          />
        </div>
        <OnboardingHint>
          Where Aurral keeps the music it adds. Change folders later in Settings.
        </OnboardingHint>
      </div>
    </OnboardingStep>
  );
}

function useOnboardingLayout(step: number, error: string, hubState: HubLinkState["state"]) {
  const cardRef = useRef<HTMLFormElement>(null);
  const stepMeasureRef = useRef<HTMLDivElement>(null);
  const heroAnchorRef = useRef<HTMLDivElement>(null);
  const compactAnchorRef = useRef<HTMLDivElement>(null);
  const [stepHeight, setStepHeight] = useState<number | null>(null);
  const [animateStepHeight, setAnimateStepHeight] = useState(false);
  const [logoFlyout, setLogoFlyout] = useState<CSSProperties>({ opacity: 0 });

  const syncLogoPosition = useCallback(() => {
    const card = cardRef.current;
    const anchor = step === 0 ? heroAnchorRef.current : compactAnchorRef.current;
    if (!card || !anchor) return;
    const cardRect = card.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();
    const size = step === 0 ? ONBOARDING_HERO_LOGO_SIZE : ONBOARDING_COMPACT_LOGO_SIZE;
    setLogoFlyout({
      top: anchorRect.top - cardRect.top + (anchorRect.height - size) / 2,
      left: anchorRect.left - cardRect.left + (anchorRect.width - size) / 2,
      width: size,
      height: size,
      opacity: 1,
    });
  }, [step]);

  useLayoutEffect(() => {
    const node = stepMeasureRef.current;
    if (!node) return;
    const syncHeight = () => setStepHeight(node.offsetHeight);
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(node);
    return () => observer.disconnect();
  }, [step, error, hubState]);

  useLayoutEffect(() => {
    syncLogoPosition();
    const card = cardRef.current;
    const stepNode = stepMeasureRef.current;
    const observer = new ResizeObserver(syncLogoPosition);
    if (card) observer.observe(card);
    if (stepNode) observer.observe(stepNode);
    window.addEventListener("resize", syncLogoPosition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncLogoPosition);
    };
  }, [syncLogoPosition, step, stepHeight]);

  useLayoutEffect(() => {
    const id = requestAnimationFrame(() => setAnimateStepHeight(true));
    return () => cancelAnimationFrame(id);
  }, []);

  return {
    cardRef,
    stepMeasureRef,
    heroAnchorRef,
    compactAnchorRef,
    stepHeight,
    animateStepHeight,
    logoFlyout,
  };
}

function useOnboardingHubLink({
  setAuthUser,
  setStep,
  setDownloadFolderPath,
  setError,
}: {
  setAuthUser: React.Dispatch<React.SetStateAction<string>>;
  setStep: React.Dispatch<React.SetStateAction<number>>;
  setDownloadFolderPath: React.Dispatch<React.SetStateAction<string>>;
  setError: React.Dispatch<React.SetStateAction<string>>;
}) {
  const { signIn } = useAurralAccount();
  const [hubLink, setHubLink] = useState<HubLinkState>({ state: "none", origin: "" });
  const [startingHub, setStartingHub] = useState(false);
  const [cancellingHub, setCancellingHub] = useState(false);
  const restoredPendingRef = useRef(false);

  const advanceDesktopHubOnboarding = useCallback(
    (handle: string) => {
      setAuthUser((prev) => (!prev.trim() || prev === "admin" ? handle : prev));
      setStep((currentStepIndex) => (currentStepIndex === 0 ? 1 : currentStepIndex));
      if (desktop) {
        void desktop
          .invoke("app:info")
          .then(({ libraryDir }) => setDownloadFolderPath((cur) => cur || libraryDir));
      }
    },
    [setAuthUser, setDownloadFolderPath, setStep],
  );

  useEffect(() => {
    if (!desktop || !onThisComputer) return;
    let active = true;
    void parseResponse(onboardingClient["hub-link"].$get())
      .then((current) => {
        if (!active) return;
        if (current.state === "pending") {
          restoredPendingRef.current = true;
          setHubLink(current);
          return;
        }
        if (current.state !== "linked") return;
        setHubLink(current);
        advanceDesktopHubOnboarding(current.handle);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [advanceDesktopHubOnboarding]);

  const hubPending = hubLink.state === "pending";

  useEffect(() => {
    if (!hubPending) return undefined;
    let active = true;
    const poll = async () => {
      try {
        const next = await parseResponse(onboardingClient["hub-link"].$get());
        if (!active) return;
        setHubLink(next);
        if (next.state === "linked") {
          if (restoredPendingRef.current) {
            restoredPendingRef.current = false;
            advanceDesktopHubOnboarding(next.handle);
          } else {
            setAuthUser((prev) => (!prev.trim() || prev === "admin" ? next.handle : prev));
          }
        } else if (next.state === "none") {
          restoredPendingRef.current = false;
        }
      } catch {
        // Keep polling until approved or cancelled.
      }
    };
    const timer = window.setInterval(() => void poll(), HUB_POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [advanceDesktopHubOnboarding, hubPending, setAuthUser]);

  const handleStartHubLink = async () => {
    if (startingHub || cancellingHub) return;
    restoredPendingRef.current = false;
    setStartingHub(true);
    setError("");
    try {
      const next = await parseResponse(onboardingClient["hub-link"].$post());
      setHubLink(next);
      const signed = await signIn({
        hubOrigin: next.origin,
        title: "Sign in to Aurral",
        subtitle: "Sign in to create your server admin account with Aurral.",
        confirmLabel: (handle) => `Continue as @${handle}`,
      });
      if (!signed) {
        await parseResponse(onboardingClient["hub-link"].$delete()).catch(() => null);
        setHubLink({ state: "none", origin: next.origin });
        return;
      }
      const approved = await approveConnectLink(signed.token, next.code, next.origin);
      if (!approved.ok) {
        await parseResponse(onboardingClient["hub-link"].$delete()).catch(() => null);
        setHubLink({ state: "none", origin: next.origin });
        setError("Couldn't finish linking your Aurral account. Try again.");
        return;
      }
      const refreshed = await parseResponse(onboardingClient["hub-link"].$get());
      setHubLink(refreshed);
      if (refreshed.state === "linked") {
        setAuthUser((prev) => (!prev.trim() || prev === "admin" ? refreshed.handle : prev));
      }
    } catch (e) {
      setError(getApiErrorMessage(e, "Couldn't reach aurral.org. Try again."));
    } finally {
      setStartingHub(false);
    }
  };

  const handleCancelHubLink = async () => {
    if (cancellingHub) return;
    restoredPendingRef.current = false;
    setCancellingHub(true);
    setHubLink({ state: "none", origin: "" });
    setError("");
    try {
      const next = await parseResponse(onboardingClient["hub-link"].$delete());
      setHubLink(next);
    } catch {
      setHubLink({ state: "none", origin: "" });
    } finally {
      setCancellingHub(false);
    }
  };

  return { hubLink, startingHub, cancellingHub, handleStartHubLink, handleCancelHubLink };
}

function computeOnboardingAdminValidation({
  hubState,
  cancellingHub,
  authUser,
  authPassword,
  authPasswordConfirm,
}: {
  hubState: HubLinkState["state"];
  cancellingHub: boolean;
  authUser: string;
  authPassword: string;
  authPasswordConfirm: string;
}) {
  const usingHub = hubState === "linked";
  const hubPending = hubState === "pending";
  const passwordTooShort = authPassword.length > 0 && authPassword.length < 8;
  const passwordMismatch = authPasswordConfirm.length > 0 && authPassword !== authPasswordConfirm;
  const localComplete =
    Boolean(authUser.trim()) &&
    Boolean(authPassword) &&
    !passwordTooShort &&
    authPassword === authPasswordConfirm;
  const adminComplete =
    !cancellingHub && (usingHub ? Boolean(authUser.trim()) : !hubPending && localComplete);
  return { usingHub, passwordTooShort, passwordMismatch, adminComplete };
}

function OnboardingProgressHeader({
  step,
  compactAnchorRef,
}: {
  step: number;
  compactAnchorRef: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="onboarding-progress">
      <div className="onboarding-progress__dots" aria-hidden="true">
        {Array.from({ length: ONBOARDING_STEP_COUNT }, (_, i) => (
          <div
            key={i}
            className={`onboarding-progress__dot${i <= step ? " is-complete" : ""}${i === step ? " is-current" : ""}`}
          />
        ))}
      </div>
      <div className="onboarding-progress__meta">
        {step > 0 ? (
          <div
            ref={compactAnchorRef}
            className="onboarding-logo-anchor onboarding-logo-anchor--compact"
            aria-hidden="true"
          />
        ) : null}
        <span className="onboarding-progress__count">
          Step {step + 1} of {ONBOARDING_STEP_COUNT}
        </span>
      </div>
    </div>
  );
}

function OnboardingFooterActions({
  step,
  submitting,
  isPrimaryDisabled,
  onBack,
  onPrimary,
}: {
  step: number;
  submitting: boolean;
  isPrimaryDisabled: boolean;
  onBack: () => void;
  onPrimary: () => void;
}) {
  return (
    <div className="onboarding-actions">
      {(step > 0 || onThisComputer) && (
        <button type="button" onClick={onBack} className="btn btn-secondary">
          <ChevronLeft className="artist-icon-xs" />
          Back
        </button>
      )}
      <button
        type="button"
        onClick={onPrimary}
        disabled={isPrimaryDisabled}
        className="btn btn-primary btn--grow"
        aria-busy={submitting}
      >
        {submitting ? (
          <>
            <DotLoader size="sm" label={null} />
            Saving…
          </>
        ) : (
          <>
            Next
            <ChevronRight className="artist-icon-xs" />
          </>
        )}
      </button>
    </div>
  );
}

function Onboarding() {
  useDocumentTitle("Setup");
  const logo = useSiteLogo();
  const [step, setStep] = useState(0);
  const [authUser, setAuthUser] = useState("admin");
  const [authPassword, setAuthPassword] = useState("");
  const [authPasswordConfirm, setAuthPasswordConfirm] = useState("");
  const [localNetworkBypass, setLocalNetworkBypass] = useState(false);
  const [downloadFolderPath, setDownloadFolderPath] = useState("");
  const [existingMusicPath, setExistingMusicPath] = useState("");
  const [existingMusicMode, setExistingMusicMode] = useState<ExistingMusicMode>("read-in-place");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const { refreshAuth } = useAuth();
  const navigate = useNavigate();

  const { hubLink, startingHub, cancellingHub, handleStartHubLink, handleCancelHubLink } =
    useOnboardingHubLink({ setAuthUser, setStep, setDownloadFolderPath, setError });
  const layout = useOnboardingLayout(step, error, hubLink.state);

  const currentStep = STEPS[step];
  const { usingHub, passwordTooShort, passwordMismatch, adminComplete } =
    computeOnboardingAdminValidation({
      hubState: hubLink.state,
      cancellingHub,
      authUser,
      authPassword,
      authPasswordConfirm,
    });

  const handleNext = () => {
    setError("");
    if (desktop && onThisComputer && !downloadFolderPath) {
      void desktop
        .invoke("app:info")
        .then(({ libraryDir }) => setDownloadFolderPath((current) => current || libraryDir));
    }
    if (step < STEPS.length - 1) setStep(step + 1);
  };

  const handleBack = () => {
    setError("");
    if (step > 0) return setStep(step - 1);
    if (desktop && onThisComputer) void desktop.invoke("server:stop").then(forgetActiveServer);
  };

  const handleFinish = async () => {
    if (!adminComplete) {
      setStep(0);
      setError("Connect an aurral.org account or enter a local username and password first.");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      const existingMusic = existingMusicPath.trim();
      const { token } = await parseResponse(
        onboardingClient.complete.$post({
          json: {
            authUser: authUser.trim() || "admin",
            authPassword: usingHub ? undefined : authPassword || undefined,
            useHubAccount: usingHub,
            security: { localNetworkBypass: { enabled: localNetworkBypass } },
            downloadFolderPath: downloadFolderPath.trim() || undefined,
            existingMusic: existingMusic ? { path: existingMusic, mode: existingMusicMode } : null,
          },
        }),
      );
      if (token) setStoredAuth({ token });
      invalidateBootstrapCache();
      navigate("/welcome", { replace: true });
      if (!(await refreshAuth())) window.location.reload();
    } catch (e) {
      setError(getApiErrorMessage(e, "Failed to save"));
      setSubmitting(false);
    }
  };

  const isPrimaryDisabled = (currentStep === "admin" && !adminComplete) || submitting;
  const primaryAction = currentStep === "music" ? handleFinish : handleNext;
  const hubHost = hubLink.origin ? new URL(hubLink.origin).host : "aurral.org";

  return (
    <div className="onboarding-page">
      <div className="onboarding-card-shell">
        <form
          ref={layout.cardRef}
          autoComplete="off"
          onSubmit={(e) => e.preventDefault()}
          className="onboarding-card"
        >
          <img
            src={logo.src}
            alt="Aurral"
            aria-hidden={step > 0}
            className={`onboarding-brand-mark${logo.className}${layout.animateStepHeight ? " onboarding-brand-mark--animate" : ""}`}
            style={layout.logoFlyout}
          />
          <OnboardingProgressHeader step={step} compactAnchorRef={layout.compactAnchorRef} />

          <div
            className={`onboarding-step-shell${layout.animateStepHeight ? " onboarding-step-shell--animate" : ""}`}
            style={layout.stepHeight != null ? { height: layout.stepHeight } : undefined}
            aria-busy={submitting}
          >
            <div ref={layout.stepMeasureRef} className="onboarding-step-measure">
              {currentStep === "admin" && (
                <OnboardingAdminStep
                  heroAnchorRef={layout.heroAnchorRef}
                  logo={logo}
                  hubLink={hubLink}
                  hubHost={hubHost}
                  startingHub={startingHub}
                  cancellingHub={cancellingHub}
                  authUser={authUser}
                  authPassword={authPassword}
                  authPasswordConfirm={authPasswordConfirm}
                  passwordTooShort={passwordTooShort}
                  passwordMismatch={passwordMismatch}
                  localNetworkBypass={localNetworkBypass}
                  onStartHubLink={() => void handleStartHubLink()}
                  onCancelHubLink={() => void handleCancelHubLink()}
                  onAuthUserChange={setAuthUser}
                  onAuthPasswordChange={setAuthPassword}
                  onAuthPasswordConfirmChange={setAuthPasswordConfirm}
                  onChangeBypass={setLocalNetworkBypass}
                />
              )}

              {currentStep === "music" && (
                <OnboardingMusicStep
                  existingMusicPath={existingMusicPath}
                  existingMusicMode={existingMusicMode}
                  downloadFolderPath={downloadFolderPath}
                  onExistingMusicPathChange={setExistingMusicPath}
                  onExistingMusicModeChange={setExistingMusicMode}
                  onDownloadFolderPathChange={setDownloadFolderPath}
                />
              )}

              {error && (
                <p className="onboarding-error" role="alert">
                  {error}
                </p>
              )}
            </div>
          </div>

          <OnboardingFooterActions
            step={step}
            submitting={submitting}
            isPrimaryDisabled={isPrimaryDisabled}
            onBack={handleBack}
            onPrimary={primaryAction}
          />
        </form>
      </div>
    </div>
  );
}

export default Onboarding;
