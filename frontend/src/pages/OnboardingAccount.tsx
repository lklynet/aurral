import { AurralSignInModal } from "../components/aurralAccount/AurralSignInModal";
import { AccountStatus } from "../components/aurralAccount/SignInMethods";
import type { ConnectSession } from "../hosted/connectAuth.ts";

export function OnboardingAccount({
  origin,
  onSignIn,
  onLocal,
}: {
  origin: string | null;
  onSignIn: (session: ConnectSession) => Promise<void>;
  onLocal: () => void;
}) {
  if (!origin) {
    return (
      <div className="account-methods">
        <AccountStatus loading={origin === null} />
        <button type="button" className="btn btn-ghost account-methods__local" onClick={onLocal}>
          Local account only
        </button>
      </div>
    );
  }
  return (
    <AurralSignInModal
      open
      hubOrigin={origin}
      onComplete={onSignIn}
      inline={{
        intro: "Add friends and share playlists, even if they host their own music.",
        local: { label: "Local account only", onClick: onLocal },
      }}
    />
  );
}
