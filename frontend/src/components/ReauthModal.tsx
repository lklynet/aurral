import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { parseResponse } from "hono/client";
import type { ConnectSession } from "../hosted/connectAuth.ts";
import { useModalDialog } from "../hooks/useModalDialog.ts";
import { usersClient } from "../utils/api/clients/users.ts";
import { getAppBasePath } from "../utils/basePath.ts";
import {
  reauthPasswordErrorMessage,
  verifyHubReauth,
  verifyPasswordReauth,
  type ReauthMethod,
} from "../utils/reauth.ts";
import { activeServer, HOSTED, isConnectServer } from "../utils/server.ts";
import { DotLoader } from "./DotLoader";
import { X } from "./icons";
import { ModalBackdrop } from "./ModalBackdrop";
import TooltipButton from "./TooltipButton";

export interface ReauthModalProps {
  methods: ReauthMethod[] | null;
  signIn: (options: {
    hubOrigin?: string | null;
    title?: string;
    subtitle?: string;
    confirmLabel?: (handle: string) => string;
    forceFresh?: boolean;
  }) => Promise<ConnectSession | null>;
  onRestoreSession: (previous: ConnectSession | null) => void;
  onLogout: () => Promise<void>;
  onComplete: (confirmed: boolean) => void;
}

function buildServerAuthPath(path: string) {
  const basePath = getAppBasePath();
  const prefix = basePath === "/" ? "" : basePath.replace(/\/$/, "");
  return `${prefix}${path}`;
}

function reauthSubtitle(methods: ReauthMethod[] | null) {
  if (methods?.includes("password")) return "Enter your password to continue.";
  if (methods?.includes("hub")) return "Confirm with your Aurral account to continue.";
  return "Your session needs a fresh sign-in to continue.";
}

function PasswordReauthBody({
  hasHub,
  busy,
  error,
  onClearError,
  onSubmitPassword,
  onConfirmHub,
}: {
  hasHub: boolean;
  busy: boolean;
  error: string | null;
  onClearError: () => void;
  onSubmitPassword: (password: string) => Promise<void>;
  onConfirmHub: () => void;
}) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [password, setPassword] = useState("");

  useEffect(() => {
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !password) return;
    await onSubmitPassword(password);
    requestAnimationFrame(() => inputRef.current?.select());
  };

  return (
    <>
      <form className="aurral-acct-form" onSubmit={(event) => void handleSubmit(event)}>
        <div className="aurral-acct-field">
          <label htmlFor={inputId} className="aurral-acct-label">
            Password
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="password"
            className="aurral-acct-input"
            autoComplete="current-password"
            value={password}
            disabled={busy}
            onChange={(event) => {
              setPassword(event.target.value);
              if (error) onClearError();
            }}
          />
          {error ? (
            <p className="aurral-acct-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <button type="submit" className="btn btn-primary btn--full" disabled={busy || !password}>
          {busy ? <DotLoader size="sm" label={null} /> : null}
          Confirm
        </button>
      </form>

      {hasHub ? (
        <>
          <div className="aurral-acct-divider">or</div>
          <button
            type="button"
            className="btn btn-secondary btn--full"
            disabled={busy}
            onClick={onConfirmHub}
          >
            Confirm with Aurral
          </button>
        </>
      ) : null}
    </>
  );
}

function SsoReauthBody({
  methods,
  busy,
  error,
  onSignInAgain,
}: {
  methods: ReauthMethod[];
  busy: boolean;
  error: string | null;
  onSignInAgain: () => void;
}) {
  const showOidc = !HOSTED && methods.includes("oidc");
  const showGoogle = !HOSTED && methods.includes("google");
  const showSignInAgain = !showOidc && !showGoogle;

  return (
    <div className="aurral-acct-form">
      {error ? (
        <p className="aurral-acct-error" role="alert">
          {error}
        </p>
      ) : null}
      {showOidc ? (
        <button
          type="button"
          className="btn btn-primary btn--full"
          disabled={busy}
          onClick={() => window.location.assign(buildServerAuthPath("/api/auth/oidc/login"))}
        >
          Sign in with SSO
        </button>
      ) : null}
      {showGoogle ? (
        <button
          type="button"
          className="btn btn-primary btn--full"
          disabled={busy}
          onClick={() => window.location.assign(buildServerAuthPath("/api/auth/google/login"))}
        >
          Sign in with Google
        </button>
      ) : null}
      {showSignInAgain ? (
        <button
          type="button"
          className="btn btn-primary btn--full"
          disabled={busy}
          onClick={onSignInAgain}
        >
          Sign in again
        </button>
      ) : null}
    </div>
  );
}

function ReauthModalBody({
  methods,
  busy,
  error,
  onClearError,
  onSubmitPassword,
  onConfirmHub,
  onSignInAgain,
}: {
  methods: ReauthMethod[] | null;
  busy: boolean;
  error: string | null;
  onClearError: () => void;
  onSubmitPassword: (password: string) => Promise<void>;
  onConfirmHub: () => void;
  onSignInAgain: () => void;
}) {
  if (methods === null) {
    return (
      <div className="aurral-acct-form">
        <DotLoader size="sm" label="Checking sign-in methods…" />
      </div>
    );
  }
  if (methods.includes("password")) {
    return (
      <PasswordReauthBody
        hasHub={methods.includes("hub")}
        busy={busy}
        error={error}
        onClearError={onClearError}
        onSubmitPassword={onSubmitPassword}
        onConfirmHub={onConfirmHub}
      />
    );
  }
  if (methods.includes("hub")) {
    return (
      <div className="aurral-acct-form">
        {error ? (
          <p className="aurral-acct-error" role="alert">
            {error}
          </p>
        ) : null}
        <button
          type="button"
          className="btn btn-primary btn--full"
          disabled={busy}
          onClick={onConfirmHub}
        >
          {busy ? <DotLoader size="sm" label={null} /> : null}
          Confirm with Aurral
        </button>
      </div>
    );
  }
  return (
    <SsoReauthBody methods={methods} busy={busy} error={error} onSignInAgain={onSignInAgain} />
  );
}

export function ReauthModal({
  methods,
  signIn,
  onRestoreSession,
  onLogout,
  onComplete,
}: ReauthModalProps) {
  const titleId = useId();
  const autoHubStartedRef = useRef(false);
  const initialHubOnly =
    methods !== null && !methods.includes("password") && methods.includes("hub");

  const [resolvedMethods, setResolvedMethods] = useState<ReauthMethod[] | null>(methods);
  const [busy, setBusy] = useState(initialHubOnly);
  const [error, setError] = useState<string | null>(null);
  const [hubModalOpen, setHubModalOpen] = useState(initialHubOnly);

  const { dialogRef, handleBackdropClick } = useModalDialog({
    open: !hubModalOpen,
    onClose: () => onComplete(false),
    closeDisabled: busy,
  });

  useEffect(() => {
    if (methods !== null) return undefined;
    let cancelled = false;
    void parseResponse(usersClient.me.identities.$get())
      .then((data) => {
        if (cancelled) return;
        if (data.hasLocalPassword !== false) {
          setResolvedMethods(["password"]);
        } else if (HOSTED && isConnectServer(activeServer)) {
          setResolvedMethods(["hub"]);
        } else {
          setResolvedMethods([]);
        }
      })
      .catch(() => {
        if (!cancelled) setResolvedMethods(["password"]);
      });
    return () => {
      cancelled = true;
    };
  }, [methods]);

  const isHubOnly =
    resolvedMethods !== null &&
    !resolvedMethods.includes("password") &&
    resolvedMethods.includes("hub");

  const runHubConfirm = useCallback(
    async (closeOnCancel: boolean) => {
      setBusy(true);
      setError(null);
      setHubModalOpen(true);
      const result = await verifyHubReauth(signIn, { onRestoreSession });
      setBusy(false);
      setHubModalOpen(false);
      if (result.ok) {
        onComplete(true);
        return;
      }
      if (result.cancelled) {
        if (closeOnCancel) onComplete(false);
        return;
      }
      setError(result.error || "Couldn't confirm with aurral.org. Try again.");
    },
    [onComplete, onRestoreSession, signIn],
  );

  useEffect(() => {
    if (!isHubOnly || autoHubStartedRef.current) return;
    autoHubStartedRef.current = true;
    void verifyHubReauth(signIn, { onRestoreSession }).then((result) => {
      setBusy(false);
      setHubModalOpen(false);
      if (result.ok) {
        onComplete(true);
        return;
      }
      if (result.cancelled) {
        onComplete(false);
        return;
      }
      setError(result.error || "Couldn't confirm with aurral.org. Try again.");
    });
  }, [isHubOnly, onComplete, onRestoreSession, signIn]);

  if (hubModalOpen) return null;

  const handlePasswordSubmit = async (password: string) => {
    setBusy(true);
    setError(null);
    try {
      await verifyPasswordReauth(password);
      onComplete(true);
    } catch (err) {
      setError(reauthPasswordErrorMessage(err));
      setBusy(false);
    }
  };

  const handleSignInAgain = async () => {
    if (busy) return;
    setBusy(true);
    onComplete(false);
    await onLogout();
  };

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
        <div className="aurral-acct-modal__head">
          <div>
            <h2 id={titleId} className="aurral-acct-modal__title">
              Confirm it&apos;s you
            </h2>
            <p className="aurral-acct-modal__sub">{reauthSubtitle(resolvedMethods)}</p>
          </div>
          <TooltipButton
            label="Close"
            className="btn btn-ghost btn-icon aurral-acct-modal__close"
            onClick={() => onComplete(false)}
            disabled={busy}
          >
            <X aria-hidden="true" />
          </TooltipButton>
        </div>

        <ReauthModalBody
          methods={resolvedMethods}
          busy={busy}
          error={error}
          onClearError={() => setError(null)}
          onSubmitPassword={handlePasswordSubmit}
          onConfirmHub={() => void runHubConfirm(isHubOnly)}
          onSignInAgain={() => void handleSignInAgain()}
        />
      </div>
    </ModalBackdrop>
  );
}
