import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  checkHubHandle,
  claimHubHandle,
  fetchHubAuthConfig,
  normalizeHubOrigin,
  readConnectSession,
  readLastAuthMethod,
  signInWithDesktop,
  signInWithHubOAuthPopup,
  startHubEmailOtp,
  verifyHubEmailOtp,
  writeConnectSession,
  type ConnectSession,
  type HandleAvailability,
  type HubAuthConfig,
} from "../../hosted/connectAuth.ts";
import { useModalDialog } from "../../hooks/useModalDialog.ts";
import { desktop } from "../../utils/desktop.ts";
import { HOSTED } from "../../utils/server.ts";
import { DotLoader } from "../DotLoader";
import { Check, X } from "../icons";
import { ModalBackdrop } from "../ModalBackdrop";
import TooltipButton from "../TooltipButton";
import { AurralBrandMark, ProviderIcon } from "./ProviderIcons";

const HANDLE_ERRORS: Record<Exclude<HandleAvailability, "available">, string> = {
  invalid: "Use 3 to 20 lowercase letters, numbers, or underscores.",
  reserved: "That handle is reserved. Try another.",
  not_allowed: "That handle isn't allowed. Try another.",
  taken: "That handle is already taken.",
};

const PROVIDER_DISPLAY: Record<string, string> = {
  google: "Google",
  github: "GitHub",
  discord: "Discord",
  email: "Email",
  eden: "Eden",
};

type Step = "returning" | "signin" | "oauth-waiting" | "otp" | "handle";

export interface AurralSignInModalProps {
  open: boolean;
  hubOrigin?: string | null;
  title?: string;
  subtitle?: string;
  confirmLabel?: (handle: string) => string;
  forceFresh?: boolean;
  requireHandle?: boolean;
  onComplete: (session: ConnectSession) => void | Promise<void>;
  onClose: () => void;
}

export function AurralSignInModal({
  open,
  hubOrigin,
  title = "Sign in to Aurral",
  subtitle = "Your free Aurral account — separate from your local server login.",
  confirmLabel = (handle) => `Continue as @${handle}`,
  forceFresh = false,
  requireHandle = true,
  onComplete,
  onClose,
}: AurralSignInModalProps) {
  const origin = normalizeHubOrigin(hubOrigin);
  const titleId = useId();
  const emailInputId = useId();
  const handleInputId = useId();

  const [config, setConfig] = useState<HubAuthConfig | null>(null);
  const [configFailed, setConfigFailed] = useState(false);
  const [step, setStep] = useState<Step>("signin");
  const [existingSession, setExistingSession] = useState<ConnectSession | null>(null);
  const [pendingSession, setPendingSession] = useState<ConnectSession | null>(null);
  const [lastMethod, setLastMethod] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [digits, setDigits] = useState<string[]>(["", "", "", "", "", ""]);
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [handleInput, setHandleInput] = useState("");
  const [handleStatus, setHandleStatus] = useState<HandleAvailability | "checking" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resendCooldown, setResendCooldown] = useState(0);

  const otpRefs = useRef<(HTMLInputElement | null)[]>([]);
  const oauthAbortRef = useRef<AbortController | null>(null);
  const submittingOtpRef = useRef(false);

  const { dialogRef, handleBackdropClick } = useModalDialog({
    open,
    onClose: () => {
      if (oauthAbortRef.current) {
        oauthAbortRef.current.abort();
        oauthAbortRef.current = null;
        if (desktop) void desktop.invoke("signIn:cancel");
      }
      onClose();
    },
    closeDisabled: busy && step !== "oauth-waiting",
  });

  useEffect(() => {
    if (!open) {
      if (oauthAbortRef.current) {
        oauthAbortRef.current.abort();
        oauthAbortRef.current = null;
        if (desktop) void desktop.invoke("signIn:cancel");
      }
      return;
    }
    setError(null);
    setBusy(false);
    setDigits(["", "", "", "", "", ""]);
    setHandleInput("");
    setHandleStatus(null);
    setActiveProvider(null);
    setResendCooldown(0);
    setConfigFailed(false);
    setLastMethod(readLastAuthMethod());

    const stored = forceFresh ? null : readConnectSession(origin);
    setExistingSession(stored);
    if (stored?.handle) {
      setStep("returning");
    } else if (stored && requireHandle) {
      setPendingSession(stored);
      setStep("handle");
    } else {
      setStep("signin");
    }

    let cancelled = false;
    void fetchHubAuthConfig(origin).then((loaded) => {
      if (cancelled) return;
      if (loaded) {
        setConfig(loaded);
      } else {
        setConfigFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [open, origin, forceFresh, requireHandle]);

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timer = window.setTimeout(() => setResendCooldown((prev) => Math.max(0, prev - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [resendCooldown]);

  useEffect(() => {
    if (!open || step !== "handle" || !pendingSession) return undefined;
    const normalized = handleInput.trim().replace(/^@/, "").toLowerCase();
    if (!normalized) {
      setHandleStatus(null);
      return undefined;
    }
    if (!/^[a-z0-9_]{3,20}$/.test(normalized)) {
      setHandleStatus("invalid");
      return undefined;
    }
    let cancelled = false;
    setHandleStatus("checking");
    const timer = window.setTimeout(() => {
      void checkHubHandle(pendingSession.token, normalized, origin).then((result) => {
        if (cancelled) return;
        setHandleStatus(result.ok ? result.status : null);
      });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, step, handleInput, pendingSession, origin]);

  if (!open) return null;

  const clientId = desktop ? "desktop" : HOSTED ? "hosted" : "web";

  const finishWithSession = async (session: ConnectSession) => {
    if (requireHandle && !session.handle) {
      setPendingSession(session);
      setStep("handle");
      setBusy(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onComplete(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't finish sign-in. Try again.");
      setBusy(false);
    }
  };

  const handleEmailStart = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    if (!trimmed) {
      setError("Enter your email address.");
      return;
    }
    setBusy(true);
    setError(null);
    const result = await startHubEmailOtp(trimmed, origin);
    setBusy(false);
    if (!result.ok) {
      setError(
        result.error === "email_invalid"
          ? "Enter a valid email address."
          : result.error === "rate_limited"
            ? "Too many sign-in emails. Wait a minute and try again."
            : result.error === "email_unconfigured"
              ? "Email sign-in isn't available right now."
              : "Couldn't send the code. Try again.",
      );
      return;
    }
    setDigits(["", "", "", "", "", ""]);
    setResendCooldown(30);
    setStep("otp");
    requestAnimationFrame(() => otpRefs.current[0]?.focus());
  };

  const submitOtpCode = async (code: string) => {
    if (submittingOtpRef.current || code.length !== 6) return;
    submittingOtpRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await verifyHubEmailOtp(email.trim(), code, {
        hubOrigin: origin,
        clientId,
      });
      if (!result.ok) {
        setError(
          result.error === "code_expired"
            ? "That code expired. Request a new one."
            : result.error === "rate_limited"
              ? "Too many tries. Wait a minute and try again."
              : "That code didn't match. Check it and try again.",
        );
        setBusy(false);
        return;
      }
      await finishWithSession(result.session);
    } finally {
      submittingOtpRef.current = false;
    }
  };

  const handleOtpSubmit = (event: FormEvent) => {
    event.preventDefault();
    const code = digits.join("");
    if (code.length < 6) {
      setError("Enter all 6 digits from your email.");
      return;
    }
    void submitOtpCode(code);
  };

  const handleOtpChange = (index: number, raw: string) => {
    const cleaned = raw.replace(/\D/g, "");
    if (!cleaned) {
      const next = [...digits];
      next[index] = "";
      setDigits(next);
      setError(null);
      return;
    }
    const next = [...digits];
    let cursor = index;
    for (const ch of cleaned) {
      if (cursor >= 6) break;
      next[cursor] = ch;
      cursor += 1;
    }
    setDigits(next);
    setError(null);
    if (cursor < 6) {
      otpRefs.current[cursor]?.focus();
    } else {
      otpRefs.current[5]?.focus();
      const full = next.join("");
      if (full.length === 6) void submitOtpCode(full);
    }
  };

  const handleOtpKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Backspace" && !digits[index] && index > 0) {
      otpRefs.current[index - 1]?.focus();
    } else if (event.key === "ArrowLeft" && index > 0) {
      otpRefs.current[index - 1]?.focus();
    } else if (event.key === "ArrowRight" && index < 5) {
      otpRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!pasted) return;
    event.preventDefault();
    const next = Array.from({ length: 6 }, (_, i) => pasted[i] ?? "");
    setDigits(next);
    setError(null);
    if (pasted.length === 6) {
      otpRefs.current[5]?.focus();
      void submitOtpCode(pasted);
    } else {
      otpRefs.current[Math.min(pasted.length, 5)]?.focus();
    }
  };

  const handleResend = async () => {
    if (busy || resendCooldown > 0) return;
    setBusy(true);
    setError(null);
    const result = await startHubEmailOtp(email.trim(), origin);
    setBusy(false);
    if (!result.ok) {
      setError(
        result.error === "rate_limited"
          ? "Too many sign-in emails. Wait a minute and try again."
          : "Couldn't resend the code. Try again.",
      );
      return;
    }
    setDigits(["", "", "", "", "", ""]);
    setResendCooldown(30);
    otpRefs.current[0]?.focus();
  };

  const handleOAuth = async (provider: { id: string; label: string }) => {
    if (busy) return;
    setError(null);
    setActiveProvider(provider.label);
    setStep("oauth-waiting");
    setBusy(true);

    const controller = new AbortController();
    oauthAbortRef.current = controller;

    if (desktop) {
      const result = await signInWithDesktop(desktop, {
        hubOrigin: origin,
        provider: provider.id,
      }).catch(() => ({
        ok: false as const,
        cancelled: false,
      }));
      if (controller.signal.aborted || oauthAbortRef.current !== controller) return;
      oauthAbortRef.current = null;
      if (!result.ok) {
        setBusy(false);
        setStep("signin");
        if (!result.cancelled) setError(`Couldn't finish signing in with ${provider.label}.`);
        return;
      }
      await finishWithSession(result.session);
      return;
    }

    const result = await signInWithHubOAuthPopup(provider.id, {
      hubOrigin: origin,
      clientId: HOSTED ? "hosted" : "web",
      signal: controller.signal,
    }).catch(() => ({ ok: false as const, reason: "failed" as const }));
    if (controller.signal.aborted || oauthAbortRef.current !== controller) return;
    oauthAbortRef.current = null;
    if (!result.ok) {
      setBusy(false);
      setStep("signin");
      if (result.reason === "blocked") {
        setError("Allow popups for this site, or sign in with your email below.");
      } else if (result.reason === "failed") {
        setError(`Sign-in with ${provider.label} didn't finish. Try again.`);
      }
      return;
    }
    await finishWithSession(result.session);
  };

  const handleCancelOAuth = () => {
    oauthAbortRef.current?.abort();
    oauthAbortRef.current = null;
    if (desktop) void desktop.invoke("signIn:cancel");
    setBusy(false);
    setStep("signin");
  };

  const handleClaimHandle = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !pendingSession) return;
    const cleaned = handleInput.trim().replace(/^@/, "").toLowerCase();
    if (!cleaned) {
      setError("Pick a handle to continue.");
      return;
    }
    setBusy(true);
    setError(null);
    const result = await claimHubHandle(pendingSession.token, cleaned, origin);
    if (!result.ok) {
      setBusy(false);
      if (result.error === "unauthorized") {
        setPendingSession(null);
        setStep("signin");
        setError("Your sign-in expired. Sign in again.");
      } else if (result.error === "failed") {
        setError("Couldn't save your handle. Try again.");
      } else {
        setHandleStatus(result.error);
        setError(HANDLE_ERRORS[result.error]);
      }
      return;
    }
    const nextSession: ConnectSession = { ...pendingSession, handle: result.handle };
    writeConnectSession(nextSession);
    await finishWithSession(nextSession);
  };

  const providers = config?.providers ?? [];
  const emailEnabled = config?.emailEnabled ?? true;
  const normalizedHandle = handleInput.trim().replace(/^@/, "").toLowerCase();
  const handleErrorMsg =
    handleStatus && handleStatus !== "available" && handleStatus !== "checking"
      ? HANDLE_ERRORS[handleStatus]
      : null;

  return (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="aurral-acct-modal aurral-acct-modal--signin"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        {step === "returning" && existingSession?.handle ? (
          <>
            <div className="aurral-acct-modal__head">
              <div>
                <div className="aurral-acct-modal__brand">
                  <AurralBrandMark size={20} />
                  <h2 id={titleId} className="aurral-acct-modal__title">
                    {title}
                  </h2>
                </div>
                <p className="aurral-acct-modal__sub">{subtitle}</p>
              </div>
              <TooltipButton
                label="Close"
                className="btn btn-ghost btn-icon aurral-acct-modal__close"
                onClick={onClose}
                disabled={busy}
              >
                <X aria-hidden="true" />
              </TooltipButton>
            </div>

            <div className="aurral-acct-identity">
              <span className="aurral-acct-identity__avatar" aria-hidden="true">
                {existingSession.handle.slice(0, 1).toUpperCase()}
              </span>
              <div className="aurral-acct-identity__meta">
                <div className="aurral-acct-identity__handle">
                  @{existingSession.handle}
                  <span className="aurral-acct-badge aurral-acct-badge--success">Signed in</span>
                </div>
                <div className="aurral-acct-identity__detail">
                  {existingSession.method
                    ? `Signed in with ${PROVIDER_DISPLAY[existingSession.method] ?? existingSession.method} on this device`
                    : "Signed in on this device"}
                </div>
              </div>
              <button
                type="button"
                className="aurral-acct-link"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStep("signin");
                }}
              >
                Switch
              </button>
            </div>

            {error ? (
              <p className="aurral-acct-error" role="alert">
                {error}
              </p>
            ) : null}

            <button
              type="button"
              className="btn btn-primary btn--full"
              disabled={busy}
              onClick={() => void finishWithSession(existingSession)}
            >
              {busy ? <DotLoader size="sm" label={null} /> : null}
              {confirmLabel(existingSession.handle)}
            </button>
          </>
        ) : null}

        {step === "signin" ? (
          <>
            <div className="aurral-acct-modal__head">
              <div>
                <div className="aurral-acct-modal__brand">
                  <AurralBrandMark size={22} />
                  <h2 id={titleId} className="aurral-acct-modal__title">
                    {title}
                  </h2>
                </div>
                <p className="aurral-acct-modal__sub">{subtitle}</p>
              </div>
              <TooltipButton
                label="Close"
                className="btn btn-ghost btn-icon aurral-acct-modal__close"
                onClick={onClose}
                disabled={busy}
              >
                <X aria-hidden="true" />
              </TooltipButton>
            </div>

            {configFailed ? (
              <p className="aurral-acct-error" role="alert">
                Couldn&apos;t reach {new URL(origin).host}. Check your connection and try again.
              </p>
            ) : null}

            {providers.length > 0 ? (
              <div
                className={`aurral-acct-oauth-row${providers.length === 1 ? " aurral-acct-oauth-row--single" : providers.length === 2 ? " aurral-acct-oauth-row--two" : ""}`}
              >
                {providers.map((provider) => (
                  <button
                    key={provider.id}
                    type="button"
                    className="aurral-acct-oauth-btn"
                    disabled={busy}
                    onClick={() => void handleOAuth(provider)}
                  >
                    <ProviderIcon id={provider.id} />
                    <span>{provider.label}</span>
                    {lastMethod === provider.id ? (
                      <span className="aurral-acct-last">Last</span>
                    ) : null}
                  </button>
                ))}
              </div>
            ) : null}

            {providers.length > 0 && emailEnabled ? (
              <div className="aurral-acct-divider">
                <span>or</span>
              </div>
            ) : null}

            {emailEnabled ? (
              <form className="aurral-acct-form" onSubmit={handleEmailStart}>
                <div className="aurral-acct-field">
                  <label htmlFor={emailInputId} className="aurral-acct-label">
                    Email address
                  </label>
                  <input
                    id={emailInputId}
                    type="email"
                    className="aurral-acct-input"
                    placeholder="you@example.com"
                    autoComplete="email"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={254}
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      setError(null);
                    }}
                    disabled={busy}
                    required
                  />
                </div>

                {error ? (
                  <p className="aurral-acct-error" role="alert">
                    {error}
                  </p>
                ) : null}

                <button type="submit" className="btn btn-primary btn--full" disabled={busy}>
                  {busy ? <DotLoader size="sm" label={null} /> : null}
                  {busy ? "Sending code…" : "Continue"}
                </button>
              </form>
            ) : error ? (
              <p className="aurral-acct-error" role="alert">
                {error}
              </p>
            ) : null}

            <p className="aurral-acct-legal">
              With email we keep your address for sign-in. From Google, GitHub, or Discord we keep
              only your account ID.{" "}
              <a
                href={`${origin}/privacy`}
                target="_blank"
                rel="noopener noreferrer"
                className="aurral-acct-link"
              >
                Privacy
              </a>{" "}
              ·{" "}
              <a
                href={`${origin}/terms`}
                target="_blank"
                rel="noopener noreferrer"
                className="aurral-acct-link"
              >
                Terms
              </a>
            </p>
          </>
        ) : null}

        {step === "oauth-waiting" ? (
          <>
            <div className="aurral-acct-modal__head">
              <div>
                <h2 id={titleId} className="aurral-acct-modal__title">
                  Continue in {activeProvider ?? "your browser"}
                </h2>
                <p className="aurral-acct-modal__sub">
                  Finish signing in with {activeProvider ?? "your provider"}. This window updates as
                  soon as it completes.
                </p>
              </div>
              <TooltipButton
                label="Close"
                className="btn btn-ghost btn-icon aurral-acct-modal__close"
                onClick={handleCancelOAuth}
              >
                <X aria-hidden="true" />
              </TooltipButton>
            </div>
            <div className="aurral-acct-waiting">
              <DotLoader size="md" label={null} />
            </div>
            <button
              type="button"
              className="btn btn-secondary btn--full"
              onClick={handleCancelOAuth}
            >
              Cancel
            </button>
          </>
        ) : null}

        {step === "otp" ? (
          <>
            <div className="aurral-acct-modal__head">
              <div>
                <h2 id={titleId} className="aurral-acct-modal__title">
                  Check your email
                </h2>
                <p className="aurral-acct-modal__sub">
                  Enter the 6-digit code sent to <strong>{email.trim()}</strong>.
                </p>
              </div>
              <TooltipButton
                label="Close"
                className="btn btn-ghost btn-icon aurral-acct-modal__close"
                onClick={onClose}
                disabled={busy}
              >
                <X aria-hidden="true" />
              </TooltipButton>
            </div>

            <form className="aurral-acct-form" onSubmit={handleOtpSubmit}>
              <div className="aurral-acct-otp-grid" role="group" aria-label="6-digit sign-in code">
                {digits.map((digit, index) => (
                  <input
                    key={index}
                    ref={(node) => {
                      otpRefs.current[index] = node;
                    }}
                    type="text"
                    inputMode="numeric"
                    autoComplete={index === 0 ? "one-time-code" : "off"}
                    maxLength={6}
                    aria-label={`Digit ${index + 1}`}
                    className="aurral-acct-otp-cell"
                    value={digit}
                    disabled={busy}
                    onChange={(event) => handleOtpChange(index, event.target.value)}
                    onKeyDown={(event) => handleOtpKeyDown(index, event)}
                    onPaste={handleOtpPaste}
                  />
                ))}
              </div>

              {error ? (
                <p className="aurral-acct-error" role="alert">
                  {error}
                </p>
              ) : null}

              <button
                type="submit"
                className="btn btn-primary btn--full"
                disabled={busy || digits.join("").length < 6}
              >
                {busy ? <DotLoader size="sm" label={null} /> : null}
                {busy ? "Verifying…" : "Verify"}
              </button>
            </form>

            <div className="aurral-acct-foot">
              <button
                type="button"
                className="aurral-acct-muted-btn"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setStep("signin");
                }}
              >
                ← Use another method
              </button>
              <button
                type="button"
                className="aurral-acct-link"
                disabled={busy || resendCooldown > 0}
                onClick={() => void handleResend()}
              >
                {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : "Resend code"}
              </button>
            </div>
          </>
        ) : null}

        {step === "handle" ? (
          <>
            <div className="aurral-acct-modal__head">
              <div>
                <h2 id={titleId} className="aurral-acct-modal__title">
                  Pick your handle
                </h2>
                <p className="aurral-acct-modal__sub">
                  Friends use this to find you. Handles can&apos;t be changed later.
                </p>
              </div>
              <TooltipButton
                label="Close"
                className="btn btn-ghost btn-icon aurral-acct-modal__close"
                onClick={onClose}
                disabled={busy}
              >
                <X aria-hidden="true" />
              </TooltipButton>
            </div>

            <form className="aurral-acct-form" onSubmit={handleClaimHandle}>
              <div className="aurral-acct-field">
                <div
                  className={`aurral-acct-handle-wrap${handleStatus === "available" ? " is-available" : handleErrorMsg ? " is-error" : ""}`}
                >
                  <span className="aurral-acct-handle-prefix" aria-hidden="true">
                    @
                  </span>
                  <input
                    id={handleInputId}
                    type="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    maxLength={20}
                    placeholder="yourhandle"
                    aria-label="Handle"
                    value={handleInput}
                    disabled={busy}
                    onChange={(event) => {
                      setHandleInput(event.target.value.replace(/^@/, "").toLowerCase());
                      setError(null);
                    }}
                  />
                  {handleStatus === "available" ? (
                    <span className="aurral-acct-handle-ok">
                      <Check size={14} aria-hidden="true" />
                      Available
                    </span>
                  ) : null}
                </div>
                {error || handleErrorMsg ? (
                  <p className="aurral-acct-error" role="alert">
                    {error || handleErrorMsg}
                  </p>
                ) : (
                  <p className="aurral-acct-legal">
                    3 to 20 lowercase letters, numbers, or underscores.
                  </p>
                )}
              </div>

              <button
                type="submit"
                className="btn btn-primary btn--full"
                disabled={busy || !normalizedHandle || Boolean(handleErrorMsg)}
              >
                {busy ? <DotLoader size="sm" label={null} /> : null}
                {normalizedHandle ? `Claim @${normalizedHandle}` : "Continue"}
              </button>
            </form>
          </>
        ) : null}
      </div>
    </ModalBackdrop>
  );
}
