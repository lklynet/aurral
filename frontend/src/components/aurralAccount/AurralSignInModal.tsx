import {
  useEffect,
  useId,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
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
import { SignInMethods, type InlineSignIn } from "./SignInMethods";
import { AurralBrandMark } from "./ProviderIcons";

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

export type AurralSignInModalProps = {
  open: boolean;
  hubOrigin?: string | null;
  title?: string;
  subtitle?: string;
  confirmLabel?: (handle: string) => string;
  forceFresh?: boolean;
  requireHandle?: boolean;
  onComplete: (session: ConnectSession) => void | Promise<void>;
} & ({ inline: InlineSignIn; onClose?: never } | { inline?: never; onClose: () => void });

const EMAIL_START_ERRORS: Partial<Record<string, string>> = {
  email_invalid: "Enter a valid email address.",
  rate_limited: "Too many sign-in emails. Wait a minute and try again.",
  email_unconfigured: "Email sign-in isn't available right now.",
};

const OTP_VERIFY_ERRORS: Partial<Record<string, string>> = {
  code_expired: "That code expired. Request a new one.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

function resolveClientId() {
  if (desktop) return "desktop" as const;
  return HOSTED ? ("hosted" as const) : ("web" as const);
}

function resolveHandleWrapClass(
  handleStatus: HandleAvailability | "checking" | null,
  handleErrorMsg: string | null,
) {
  if (handleStatus === "available") return "aurral-acct-handle-wrap is-available";
  if (handleErrorMsg) return "aurral-acct-handle-wrap is-error";
  return "aurral-acct-handle-wrap";
}

function ReturningStepView({
  titleId,
  title,
  subtitle,
  existingSession,
  confirmLabel,
  busy,
  error,
  onClose,
  onSwitch,
  onContinue,
}: {
  titleId: string;
  title: string;
  subtitle: string;
  existingSession: ConnectSession & { handle: string };
  confirmLabel: (handle: string) => string;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onSwitch: () => void;
  onContinue: () => void;
}) {
  return (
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
        <button type="button" className="aurral-acct-link" disabled={busy} onClick={onSwitch}>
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
        onClick={onContinue}
      >
        {busy ? <DotLoader size="sm" label={null} /> : null}
        {confirmLabel(existingSession.handle)}
      </button>
    </>
  );
}

function OAuthWaitingStepView({
  titleId,
  activeProvider,
  onCancel,
}: {
  titleId: string;
  activeProvider: string | null;
  onCancel: () => void;
}) {
  return (
    <>
      <div className="aurral-acct-modal__head">
        <div>
          <h2 id={titleId} className="aurral-acct-modal__title">
            Continue in {activeProvider ?? "your browser"}
          </h2>
          <p className="aurral-acct-modal__sub">
            Finish signing in with {activeProvider ?? "your provider"}. This window updates as soon
            as it completes.
          </p>
        </div>
        <TooltipButton
          label="Close"
          className="btn btn-ghost btn-icon aurral-acct-modal__close"
          onClick={onCancel}
        >
          <X aria-hidden="true" />
        </TooltipButton>
      </div>
      <div className="aurral-acct-waiting">
        <DotLoader size="md" label={null} />
      </div>
      <button type="button" className="btn btn-secondary btn--full" onClick={onCancel}>
        Cancel
      </button>
    </>
  );
}

function OtpStepView({
  titleId,
  email,
  digits,
  busy,
  error,
  resendCooldown,
  onSetRef,
  onClose,
  onSubmit,
  onChange,
  onKeyDown,
  onPaste,
  onBack,
  onResend,
}: {
  titleId: string;
  email: string;
  digits: string[];
  busy: boolean;
  error: string | null;
  resendCooldown: number;
  onSetRef: (index: number, node: HTMLInputElement | null) => void;
  onClose: () => void;
  onSubmit: (event: FormEvent) => void;
  onChange: (index: number, value: string) => void;
  onKeyDown: (index: number, event: KeyboardEvent<HTMLInputElement>) => void;
  onPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
  onBack: () => void;
  onResend: () => void;
}) {
  return (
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

      <form className="aurral-acct-form" onSubmit={onSubmit}>
        <div className="aurral-acct-otp-grid" role="group" aria-label="6-digit sign-in code">
          {digits.map((digit, index) => (
            <input
              key={index}
              ref={(node) => onSetRef(index, node)}
              type="text"
              inputMode="numeric"
              autoComplete={index === 0 ? "one-time-code" : "off"}
              maxLength={6}
              aria-label={`Digit ${index + 1}`}
              className="aurral-acct-otp-cell"
              value={digit}
              disabled={busy}
              onChange={(event) => onChange(index, event.target.value)}
              onKeyDown={(event) => onKeyDown(index, event)}
              onPaste={onPaste}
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
        <button type="button" className="aurral-acct-muted-btn" disabled={busy} onClick={onBack}>
          ← Use another method
        </button>
        <button
          type="button"
          className="aurral-acct-link"
          disabled={busy || resendCooldown > 0}
          onClick={onResend}
        >
          {resendCooldown > 0 ? `Resend in ${resendCooldown}s` : "Resend code"}
        </button>
      </div>
    </>
  );
}

function HandleStepView({
  titleId,
  handleInputId,
  handleInput,
  normalizedHandle,
  handleStatus,
  handleErrorMsg,
  busy,
  error,
  onClose,
  onChange,
  onSubmit,
}: {
  titleId: string;
  handleInputId: string;
  handleInput: string;
  normalizedHandle: string;
  handleStatus: HandleAvailability | "checking" | null;
  handleErrorMsg: string | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
}) {
  return (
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

      <form className="aurral-acct-form" onSubmit={onSubmit}>
        <div className="aurral-acct-field">
          <div className={resolveHandleWrapClass(handleStatus, handleErrorMsg)}>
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
              onChange={(event) => onChange(event.target.value.replace(/^@/, "").toLowerCase())}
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
            <p className="aurral-acct-legal">3 to 20 lowercase letters, numbers, or underscores.</p>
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
  );
}

async function runOAuthProviderFlow(
  provider: { id: string; label: string },
  origin: string,
  signal: AbortSignal,
): Promise<{ ok: true; session: ConnectSession } | { ok: false; error: string | null }> {
  if (desktop) {
    const result = await signInWithDesktop(desktop, {
      hubOrigin: origin,
      provider: provider.id,
    }).catch(() => ({ ok: false as const, cancelled: false }));
    if (result.ok) return { ok: true, session: result.session };
    return {
      ok: false,
      error: result.cancelled ? null : `Couldn't finish signing in with ${provider.label}.`,
    };
  }
  const result = await signInWithHubOAuthPopup(provider.id, {
    hubOrigin: origin,
    clientId: HOSTED ? "hosted" : "web",
    signal,
  }).catch(() => ({ ok: false as const, reason: "failed" as const }));
  if (result.ok) return { ok: true, session: result.session };
  if (result.reason === "blocked") {
    return { ok: false, error: "Allow pop-ups for this site and try again." };
  }
  return {
    ok: false,
    error:
      result.reason === "failed"
        ? `Sign-in with ${provider.label} didn't finish. Try again.`
        : null,
  };
}

const SIGNIN_MODAL_DEFAULTS = {
  title: "Sign in to Aurral",
  subtitle: "Add friends and share playlists, even if they host their own music.",
  confirmLabel: (handle: string) => `Continue as @${handle}`,
  forceFresh: false,
  requireHandle: true,
};

function resolveHandleErrorMessage(handleStatus: HandleAvailability | "checking" | null) {
  if (!handleStatus || handleStatus === "available" || handleStatus === "checking") return null;
  return HANDLE_ERRORS[handleStatus];
}

function SignInModalStepContent({
  step,
  titleId,
  methods,
  handleInputId,
  title,
  subtitle,
  existingSession,
  confirmLabel,
  email,
  digits,
  activeProvider,
  handleInput,
  handleStatus,
  busy,
  error,
  resendCooldown,
  onClose,
  onSwitchToSignIn,
  onContinueReturning,
  onCancelOAuth,
  onSetOtpRef,
  onOtpSubmit,
  onOtpChange,
  onOtpKeyDown,
  onOtpPaste,
  onOtpBack,
  onResend,
  onHandleChange,
  onClaimHandle,
}: {
  step: Step;
  titleId: string;
  methods: ReactNode;
  handleInputId: string;
  title: string;
  subtitle: string;
  existingSession: ConnectSession | null;
  confirmLabel: (handle: string) => string;
  email: string;
  digits: string[];
  activeProvider: string | null;
  handleInput: string;
  handleStatus: HandleAvailability | "checking" | null;
  busy: boolean;
  error: string | null;
  resendCooldown: number;
  onClose: () => void;
  onSwitchToSignIn: () => void;
  onContinueReturning: (session: ConnectSession) => void;
  onCancelOAuth: () => void;
  onSetOtpRef: (index: number, node: HTMLInputElement | null) => void;
  onOtpSubmit: (event: FormEvent) => void;
  onOtpChange: (index: number, value: string) => void;
  onOtpKeyDown: (index: number, event: KeyboardEvent<HTMLInputElement>) => void;
  onOtpPaste: (event: ClipboardEvent<HTMLInputElement>) => void;
  onOtpBack: () => void;
  onResend: () => void;
  onHandleChange: (value: string) => void;
  onClaimHandle: (event: FormEvent) => void;
}) {
  if (step === "returning" && existingSession?.handle) {
    const returning = { ...existingSession, handle: existingSession.handle };
    return (
      <ReturningStepView
        titleId={titleId}
        title={title}
        subtitle={subtitle}
        existingSession={returning}
        confirmLabel={confirmLabel}
        busy={busy}
        error={error}
        onClose={onClose}
        onSwitch={onSwitchToSignIn}
        onContinue={() => onContinueReturning(returning)}
      />
    );
  }
  if (step === "signin") {
    return (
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
        {methods}
      </>
    );
  }
  if (step === "oauth-waiting") {
    return (
      <OAuthWaitingStepView
        titleId={titleId}
        activeProvider={activeProvider}
        onCancel={onCancelOAuth}
      />
    );
  }
  if (step === "otp") {
    return (
      <OtpStepView
        titleId={titleId}
        email={email}
        digits={digits}
        busy={busy}
        error={error}
        resendCooldown={resendCooldown}
        onSetRef={onSetOtpRef}
        onClose={onClose}
        onSubmit={onOtpSubmit}
        onChange={onOtpChange}
        onKeyDown={onOtpKeyDown}
        onPaste={onOtpPaste}
        onBack={onOtpBack}
        onResend={onResend}
      />
    );
  }
  if (step === "handle") {
    const normalizedHandle = handleInput.trim().replace(/^@/, "").toLowerCase();
    return (
      <HandleStepView
        titleId={titleId}
        handleInputId={handleInputId}
        handleInput={handleInput}
        normalizedHandle={normalizedHandle}
        handleStatus={handleStatus}
        handleErrorMsg={resolveHandleErrorMessage(handleStatus)}
        busy={busy}
        error={error}
        onClose={onClose}
        onChange={onHandleChange}
        onSubmit={onClaimHandle}
      />
    );
  }
  return null;
}

function useKeyedReset(key: string, onReset: () => void) {
  const [prevKey, setPrevKey] = useState("");
  if (prevKey !== key) {
    setPrevKey(key);
    if (key) onReset();
  }
}

export function resolveInitialSignInStep(stored: ConnectSession | null, requireHandle: boolean) {
  if (stored?.handle) return "returning" as const;
  if (stored && requireHandle) return "handle" as const;
  return "signin" as const;
}

export function resolveSignInModalProps(rawProps: AurralSignInModalProps) {
  return {
    ...rawProps,
    title: rawProps.title ?? SIGNIN_MODAL_DEFAULTS.title,
    subtitle: rawProps.subtitle ?? SIGNIN_MODAL_DEFAULTS.subtitle,
    confirmLabel: rawProps.confirmLabel ?? SIGNIN_MODAL_DEFAULTS.confirmLabel,
    forceFresh: rawProps.forceFresh ?? SIGNIN_MODAL_DEFAULTS.forceFresh,
    requireHandle: rawProps.requireHandle ?? SIGNIN_MODAL_DEFAULTS.requireHandle,
  };
}

function resolveHandleInputStatus(normalized: string) {
  if (!normalized) return null;
  if (!/^[a-z0-9_]{3,20}$/.test(normalized)) return "invalid" as const;
  return "checking" as const;
}

export function AurralSignInModal(rawProps: AurralSignInModalProps) {
  const {
    open,
    hubOrigin,
    title,
    subtitle,
    confirmLabel,
    forceFresh,
    requireHandle,
    onComplete,
    onClose: dismiss,
    inline,
  } = resolveSignInModalProps(rawProps);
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

  const abortOAuth = () => {
    if (!oauthAbortRef.current) return;
    oauthAbortRef.current.abort();
    oauthAbortRef.current = null;
    if (desktop) void desktop.invoke("signIn:cancel");
  };

  const onClose = () => {
    abortOAuth();
    if (dismiss) return dismiss();
    setStep("signin");
    setBusy(false);
    setPendingSession(null);
    setError(null);
  };

  const showDialog = open && (!inline || step !== "signin");
  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: showDialog,
    onClose,
    closeDisabled: busy && step !== "oauth-waiting",
  });

  const openKey = open ? `${origin}\0${String(forceFresh)}\0${String(requireHandle)}` : "";
  useKeyedReset(openKey, () => {
    setError(null);
    setBusy(false);
    setDigits(["", "", "", "", "", ""]);
    setHandleInput("");
    setHandleStatus(null);
    setActiveProvider(null);
    setResendCooldown(0);
    setConfig(null);
    setConfigFailed(false);
    setLastMethod(readLastAuthMethod());
    const stored = forceFresh ? null : readConnectSession(origin);
    setExistingSession(stored);
    const nextStep = inline ? "signin" : resolveInitialSignInStep(stored, requireHandle);
    if (nextStep === "handle" && stored) setPendingSession(stored);
    setStep(nextStep);
  });

  useEffect(() => {
    if (!open) {
      abortOAuth();
      return;
    }
    let cancelled = false;
    void fetchHubAuthConfig(origin).then((loaded) => {
      if (cancelled) return;
      if (loaded) setConfig(loaded);
      else setConfigFailed(true);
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

  const normalizedHandle = handleInput.trim().replace(/^@/, "").toLowerCase();
  const handleCheckKey =
    open && step === "handle" && pendingSession
      ? `${pendingSession.token}\0${normalizedHandle}\0${origin}`
      : "";
  useKeyedReset(handleCheckKey, () => setHandleStatus(resolveHandleInputStatus(normalizedHandle)));

  useEffect(() => {
    if (!open || step !== "handle" || !pendingSession) return undefined;
    if (!normalizedHandle || !/^[a-z0-9_]{3,20}$/.test(normalizedHandle)) return undefined;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void checkHubHandle(pendingSession.token, normalizedHandle, origin).then((result) => {
        if (cancelled) return;
        setHandleStatus(result.ok ? result.status : null);
      });
    }, 240);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, step, normalizedHandle, pendingSession, origin]);

  if (!open) return null;

  const clientId = resolveClientId();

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
      if (inline) setStep("signin");
      await onComplete(session);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't finish sign-in. Try again.");
    } finally {
      if (inline) setExistingSession(readConnectSession(origin));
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
      setError(EMAIL_START_ERRORS[result.error] ?? "Couldn't send the code. Try again.");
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
          OTP_VERIFY_ERRORS[result.error] ?? "That code didn't match. Check it and try again.",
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
    const outcome = await runOAuthProviderFlow(provider, origin, controller.signal);
    if (controller.signal.aborted || oauthAbortRef.current !== controller) return;
    oauthAbortRef.current = null;
    if (!outcome.ok) {
      setBusy(false);
      setStep("signin");
      if (outcome.error) setError(outcome.error);
      return;
    }
    await finishWithSession(outcome.session);
  };

  const handleCancelOAuth = () => {
    abortOAuth();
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

  const switchMethod = () => {
    setExistingSession(null);
    setLastMethod(null);
    setError(null);
    setStep("signin");
  };

  const methods = (
    <SignInMethods
      inline={inline}
      origin={origin}
      config={config}
      configFailed={configFailed}
      lastMethod={lastMethod}
      existingSession={existingSession}
      email={email}
      emailInputId={emailInputId}
      busy={busy}
      error={step === "signin" ? error : null}
      onSwitch={switchMethod}
      onContinue={finishWithSession}
      onOAuth={handleOAuth}
      onEmailChange={(value) => {
        setEmail(value);
        setError(null);
      }}
      onEmailSubmit={handleEmailStart}
    />
  );

  const dialog = (
    <ModalBackdrop onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="aurral-acct-modal aurral-acct-modal--signin"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <SignInModalStepContent
          step={step}
          titleId={titleId}
          methods={methods}
          handleInputId={handleInputId}
          title={title}
          subtitle={subtitle}
          existingSession={existingSession}
          confirmLabel={confirmLabel}
          email={email}
          digits={digits}
          activeProvider={activeProvider}
          handleInput={handleInput}
          handleStatus={handleStatus}
          busy={busy}
          error={error}
          resendCooldown={resendCooldown}
          onClose={onClose}
          onSwitchToSignIn={switchMethod}
          onContinueReturning={(session) => void finishWithSession(session)}
          onCancelOAuth={handleCancelOAuth}
          onSetOtpRef={(index, node) => {
            otpRefs.current[index] = node;
          }}
          onOtpSubmit={handleOtpSubmit}
          onOtpChange={handleOtpChange}
          onOtpKeyDown={handleOtpKeyDown}
          onOtpPaste={handleOtpPaste}
          onOtpBack={switchMethod}
          onResend={() => void handleResend()}
          onHandleChange={(value) => {
            setHandleInput(value);
            setError(null);
          }}
          onClaimHandle={handleClaimHandle}
        />
      </div>
    </ModalBackdrop>
  );

  if (dismiss) return dialog;
  return (
    <>
      {methods}
      {showDialog && dialog}
    </>
  );
}
