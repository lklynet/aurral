import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { parseResponse } from "hono/client";
import type { AurralSignInModalProps } from "../components/aurralAccount/AurralSignInModal";
import type { ManageAccountTab } from "../components/aurralAccount/ManageAccountModal";

const AurralSignInModal = lazy(() =>
  import("../components/aurralAccount/AurralSignInModal").then((m) => ({
    default: m.AurralSignInModal,
  })),
);
const ConnectOnboardingWizard = lazy(() =>
  import("../components/aurralAccount/ConnectOnboardingWizard").then((m) => ({
    default: m.ConnectOnboardingWizard,
  })),
);
const ManageAccountModal = lazy(() =>
  import("../components/aurralAccount/ManageAccountModal").then((m) => ({
    default: m.ManageAccountModal,
  })),
);
import type { ConnectSession } from "../hosted/connectAuth.ts";
import { queryKeys } from "../queryClient.ts";
import { connectClient } from "../utils/api/clients/connect.ts";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";
import { readApiError } from "../utils/api/errors.ts";
import { isReauthRequiredError, promptReauth } from "../utils/reauth.ts";
import { useAuth } from "./AuthContext";
import { useToast } from "./ToastContext";

interface SignInRequest {
  hubOrigin?: string | null;
  title?: string;
  subtitle?: string;
  confirmLabel?: AurralSignInModalProps["confirmLabel"];
  forceFresh?: boolean;
  requireHandle?: boolean;
  resolve: (session: ConnectSession | null) => void;
}

interface AurralAccountContextValue {
  session: ConnectSession | null;
  signIn: (options?: Omit<SignInRequest, "resolve">) => Promise<ConnectSession | null>;
  linkServerAccount: (options?: {
    hubOrigin?: string | null;
    showWizard?: boolean;
    forceFresh?: boolean;
  }) => Promise<boolean>;
  openManageAccount: (options?: { tab?: ManageAccountTab; hubOrigin?: string | null }) => void;
  openConnectWizard: (session?: ConnectSession | null, hubOrigin?: string | null) => void;
}

const AurralAccountContext = createContext<AurralAccountContextValue | null>(null);

export function AurralAccountProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { showError, showSuccess } = useToast();
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const [session, setSession] = useState<ConnectSession | null>(null);
  const [signInReq, setSignInReq] = useState<SignInRequest | null>(null);
  const [wizardState, setWizardState] = useState<{
    open: boolean;
    session: ConnectSession | null;
    hubOrigin: string | null;
  }>({ open: false, session: null, hubOrigin: null });
  const [manageState, setManageState] = useState<{
    open: boolean;
    tab: ManageAccountTab;
    hubOrigin: string | null;
    currentConnectUrl: string | null;
    lockedInstanceId: string | null;
  }>({
    open: false,
    tab: "connect",
    hubOrigin: null,
    currentConnectUrl: null,
    lockedInstanceId: null,
  });

  const signInResolverRef = useRef<((session: ConnectSession | null) => void) | null>(null);

  const signIn = useCallback(
    (options: Omit<SignInRequest, "resolve"> = {}) =>
      new Promise<ConnectSession | null>((resolve) => {
        signInResolverRef.current?.(null);
        signInResolverRef.current = resolve;
        setSignInReq({ ...options, resolve });
      }),
    [],
  );

  const openConnectWizard = useCallback(
    (explicitSession?: ConnectSession | null, hubOrigin?: string | null) => {
      void (async () => {
        const { readConnectSession } = await import("../hosted/connectAuth.ts");
        const active = explicitSession ?? readConnectSession(hubOrigin);
        if (!active) return;
        setSession(active);
        setWizardState({
          open: true,
          session: active,
          hubOrigin: hubOrigin ?? active.origin ?? null,
        });
      })();
    },
    [],
  );

  const openManageAccount = useCallback(
    (options: { tab?: ManageAccountTab; hubOrigin?: string | null } = {}) => {
      void (async () => {
        const { normalizeHubOrigin, readConnectSession } = await import("../hosted/connectAuth.ts");
        const origin = normalizeHubOrigin(options.hubOrigin);
        const tab = options.tab ?? "connect";
        const currentConnect =
          queryClient.getQueryData<{ connectUrl?: string | null }>(queryKeys.connectStatus)
            ?.connectUrl ?? null;
        const currentLink =
          queryClient.getQueryData<{
            state?: string;
            instanceId?: string;
            allowSignIn?: boolean;
            canRemoveSignIn?: boolean;
          }>(queryKeys.hubLink(user?.id)) ??
          (user?.id != null ? await parseResponse(hubLinkClient.$get()).catch(() => null) : null);
        const lockedInstanceId =
          currentLink &&
          currentLink.state === "linked" &&
          currentLink.allowSignIn &&
          currentLink.canRemoveSignIn === false &&
          typeof currentLink.instanceId === "string"
            ? currentLink.instanceId
            : null;

        const existing = readConnectSession(origin);
        if (existing) {
          setSession(existing);
          setManageState({
            open: true,
            tab,
            hubOrigin: origin,
            currentConnectUrl: currentConnect,
            lockedInstanceId,
          });
          return;
        }

        const next = await signIn({
          hubOrigin: origin,
          title: "Sign in to manage account",
          subtitle: "Sign in to view your Aurral Connect servers, linked servers, and billing.",
        });
        if (!next) return;
        setSession(next);
        setManageState({
          open: true,
          tab,
          hubOrigin: origin,
          currentConnectUrl: currentConnect,
          lockedInstanceId,
        });
      })();
    },
    [queryClient, signIn, user?.id],
  );

  const linkServerAccount = useCallback(
    async (
      options: { hubOrigin?: string | null; showWizard?: boolean; forceFresh?: boolean } = {},
    ) => {
      let current;
      try {
        current = await parseResponse(hubLinkClient.$get());
      } catch (err) {
        const apiErr = readApiError(err);
        showError(apiErr.message || apiErr.error || "Couldn't check your link status.");
        return false;
      }
      if (current.state === "linked") {
        queryClient.setQueryData(queryKeys.hubLink(user?.id), current);
        return true;
      }
      let pending;
      try {
        try {
          pending = await parseResponse(hubLinkClient.$post());
        } catch (err) {
          if (!isReauthRequiredError(err)) throw err;
          if (!(await promptReauth())) return false;
          pending = await parseResponse(hubLinkClient.$post());
        }
      } catch (err) {
        const apiErr = readApiError(err);
        showError(apiErr.message || apiErr.error || "Couldn't reach aurral.org.");
        return false;
      }

      if (pending.state !== "pending") {
        queryClient.setQueryData(queryKeys.hubLink(user?.id), pending);
        return pending.state === "linked";
      }

      const { approveConnectLink, hasConnectOnboardingOptOut, normalizeHubOrigin } =
        await import("../hosted/connectAuth.ts");
      const origin = normalizeHubOrigin(options.hubOrigin ?? pending.origin);
      const signed = await signIn({
        hubOrigin: origin,
        title: "Sign in to Aurral",
        subtitle: "Link your free Aurral account to this server — separate from your local login.",
        confirmLabel: (handle) => `Link as @${handle}`,
        forceFresh: options.forceFresh,
      });

      if (!signed) {
        await parseResponse(hubLinkClient.$delete()).catch(() => null);
        void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
        return false;
      }

      setSession(signed);
      const approved = await approveConnectLink(signed.token, pending.code, origin);
      if (!approved.ok) {
        await parseResponse(hubLinkClient.$delete()).catch(() => null);
        void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
        if (approved.reason === "unauthorized") {
          setSession(null);
          showError("Your Aurral sign-in expired. Try linking again.");
        } else {
          showError("Couldn't finish linking your Aurral account. Try again.");
        }
        return false;
      }

      const refreshed = await parseResponse(hubLinkClient.$get()).catch(() => null);
      if (refreshed) {
        queryClient.setQueryData(queryKeys.hubLink(user?.id), refreshed);
        if ("error" in refreshed && refreshed.error === "duplicate_account") {
          showError("That aurral.org account is already linked to another user on this server.");
          return false;
        }
      } else {
        void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.friends(user?.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectStatus });

      if (signed.handle) showSuccess(`Linked as @${signed.handle}`);

      const shouldShowWizard =
        options.showWizard !== false &&
        (!signed.accountId || !hasConnectOnboardingOptOut(signed.accountId));
      if (shouldShowWizard) {
        openConnectWizard(signed, origin);
      }
      return true;
    },
    [openConnectWizard, queryClient, showError, showSuccess, signIn, user?.id],
  );

  const handleAccountChanged = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.connectStatus });
    void queryClient.invalidateQueries({ queryKey: queryKeys.friends(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.publicPlaylists(user?.id) });
    void parseResponse(connectClient.$get())
      .then((next) => queryClient.setQueryData(queryKeys.connectStatus, next))
      .catch(() => null);
  }, [queryClient, user?.id]);

  return (
    <AurralAccountContext.Provider
      value={{
        session,
        signIn,
        linkServerAccount,
        openManageAccount,
        openConnectWizard,
      }}
    >
      {children}

      <Suspense fallback={null}>
        {signInReq !== null ? (
          <AurralSignInModal
            open
            hubOrigin={signInReq.hubOrigin}
            title={signInReq.title}
            subtitle={signInReq.subtitle}
            confirmLabel={signInReq.confirmLabel}
            forceFresh={signInReq.forceFresh}
            requireHandle={signInReq.requireHandle}
            onComplete={(nextSession) => {
              setSession(nextSession);
              const resolver = signInResolverRef.current;
              signInResolverRef.current = null;
              setSignInReq(null);
              resolver?.(nextSession);
            }}
            onClose={() => {
              const resolver = signInResolverRef.current;
              signInResolverRef.current = null;
              setSignInReq(null);
              resolver?.(null);
            }}
          />
        ) : null}

        {wizardState.open ? (
          <ConnectOnboardingWizard
            open
            session={wizardState.session}
            hubOrigin={wizardState.hubOrigin}
            onOpenManageAccount={() =>
              openManageAccount({ tab: "connect", hubOrigin: wizardState.hubOrigin })
            }
            onClose={() => setWizardState({ open: false, session: null, hubOrigin: null })}
          />
        ) : null}

        {manageState.open ? (
          <ManageAccountModal
            open
            session={session}
            hubOrigin={manageState.hubOrigin}
            initialTab={manageState.tab}
            currentConnectUrl={manageState.currentConnectUrl}
            lockedInstanceId={manageState.lockedInstanceId}
            onOpenConnectSettings={() => {
              void navigate({ search: "?settings=connect" });
            }}
            onAccountChanged={handleAccountChanged}
            onSignedOut={() => setSession(null)}
            onRequireSignIn={() => {
              setSession(null);
              const { tab, hubOrigin } = manageState;
              setManageState((prev) => ({ ...prev, open: false }));
              openManageAccount({ tab, hubOrigin });
            }}
            onClose={() => setManageState((prev) => ({ ...prev, open: false }))}
          />
        ) : null}
      </Suspense>
    </AurralAccountContext.Provider>
  );
}

export function useAurralAccount() {
  const ctx = useContext(AurralAccountContext);
  if (!ctx) throw new Error("useAurralAccount must be used inside AurralAccountProvider");
  return ctx;
}
