import type { FormEvent } from "react";
import type { ConnectSession, HubAuthConfig } from "../../hosted/connectAuth.ts";
import TooltipButton from "../TooltipButton";
import { tv } from "../../utils/desktop.ts";
import { ProviderIcon } from "./ProviderIcons";

export type InlineSignIn = {
  intro?: string;
  local?: { label: string; onClick: () => void };
};

type Provider = HubAuthConfig["providers"][number];

interface MethodsProps {
  config: HubAuthConfig | null;
  configFailed: boolean;
  origin: string;
  email: string;
  emailInputId: string;
  lastMethod: string | null;
  existingSession: ConnectSession | null;
  busy: boolean;
  error: string | null;
  inline?: InlineSignIn;
  onSwitch: () => void;
  onContinue: (session: ConnectSession) => void;
  onOAuth: (provider: Provider) => void;
  onEmailChange: (value: string) => void;
  onEmailSubmit: (event: FormEvent) => void;
}

export function AccountStatus({ loading }: { loading: boolean }) {
  return (
    <p className="account-methods__hint" role="status">
      {loading ? "Loading sign-in options…" : "Aurral sign-in is unavailable right now."}
    </p>
  );
}

function EmailAndProviders({
  config,
  configFailed,
  emailInputId,
  email,
  busy,
  onEmailChange,
  onEmailSubmit,
  onOAuth,
}: MethodsProps) {
  if (!config || (!config.providers.length && !config.emailEnabled)) {
    return <AccountStatus loading={!config && !configFailed} />;
  }
  return (
    <>
      {config.emailEnabled && (
        <form className="account-methods__email" onSubmit={onEmailSubmit}>
          <label className="sr-only" htmlFor={emailInputId}>
            Email address
          </label>
          <input
            id={emailInputId}
            type="email"
            className="aurral-acct-input"
            placeholder="Email address"
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={254}
            value={email}
            onChange={(event) => onEmailChange(event.target.value)}
            disabled={busy}
            required
          />
          <button type="submit" className="btn btn-primary btn--full" disabled={busy}>
            {busy ? "Please wait…" : "Continue"}
          </button>
        </form>
      )}
      {!tv && config.providers.length > 0 && (
        <>
          {config.emailEnabled && <div className="aurral-acct-divider">or</div>}
          <div className="account-methods__providers">
            {config.providers.map((provider) => (
              <TooltipButton
                type="button"
                key={provider.id}
                className="btn btn-secondary"
                disabled={busy}
                label={`Continue with ${provider.label}`}
                onClick={() => onOAuth(provider)}
              >
                <ProviderIcon id={provider.id} />
                {config.providers.length === 1 && `Continue with ${provider.label}`}
              </TooltipButton>
            ))}
          </div>
        </>
      )}
    </>
  );
}

function preferredMethod({
  existingSession,
  config,
  lastMethod,
  onContinue,
  onOAuth,
}: MethodsProps) {
  if (existingSession) {
    return {
      label: existingSession.handle
        ? `Continue as @${existingSession.handle}`
        : "Finish signing in",
      onClick: () => onContinue(existingSession),
      provider: null,
    };
  }
  // A TV has no browser to show a provider's page in.
  const provider = !tv && config?.providers.find((entry) => entry.id === lastMethod);
  if (!provider) return null;
  return { label: `Continue with ${provider.label}`, onClick: () => onOAuth(provider), provider };
}

export function SignInMethods(props: MethodsProps) {
  const { inline, busy, error, origin } = props;
  const preferred = preferredMethod(props);
  return (
    <div className="account-methods" aria-busy={busy}>
      {preferred ? (
        <>
          {preferred.provider && (
            <p className="account-methods__hint">You used {preferred.provider.label} last time.</p>
          )}
          <button
            type="button"
            className="btn btn-primary btn--full"
            disabled={busy}
            onClick={preferred.onClick}
          >
            {preferred.provider && <ProviderIcon id={preferred.provider.id} />}
            {preferred.label}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn--full"
            disabled={busy}
            onClick={props.onSwitch}
          >
            Use another method
          </button>
        </>
      ) : (
        <>
          {inline?.intro && <p className="account-methods__hint">{inline.intro}</p>}
          <EmailAndProviders {...props} />
        </>
      )}
      {error && (
        <p className="aurral-acct-error" role="alert">
          {error}
        </p>
      )}
      {inline?.local && (
        <button
          type="button"
          className="btn btn-ghost account-methods__local"
          disabled={busy}
          onClick={inline.local.onClick}
        >
          {inline.local.label}
        </button>
      )}
      {!preferred && (
        <p className="aurral-acct-legal">
          <a href={`${origin}/privacy`} target="_blank" rel="noopener noreferrer">
            Privacy
          </a>
          {" · "}
          <a href={`${origin}/terms`} target="_blank" rel="noopener noreferrer">
            Terms
          </a>
        </p>
      )}
    </div>
  );
}
