import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import type { AurralSignInModalProps } from "../components/aurralAccount/AurralSignInModal";
import type { ConnectSession } from "../hosted/connectAuth.ts";
import { useSettingsRoute } from "../navigation/settingsRoute";
import { queryKeys } from "../queryClient.ts";
import { connectClient } from "../utils/api/clients/connect.ts";
import { hubLinkClient } from "../utils/api/clients/hubLink.ts";
import { readApiError } from "../utils/api/errors.ts";
import {
  isReauthRequiredError,
  promptReauth,
  registerReauthHandler,
  type ReauthMethod,
} from "../utils/reauth.ts";
import { useAuth } from "./AuthContext";
import { useToast } from "./ToastContext";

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
const ReauthModal = lazy(() =>
  import("../components/ReauthModal").then((m) => ({
    default: m.ReauthModal,
  })),
);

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
  focusConnectSection: boolean;
  clearFocusConnect: () => void;
  hydrateSession: (hubOrigin?: string | null) => Promise<ConnectSession | null>;
  clearSession: () => void;
  notifyAccountChanged: () => void;
  signIn: (options?: Omit<SignInRequest, "resolve">) => Promise<ConnectSession | null>;
  linkServerAccount: (options?: {
    hubOrigin?: string | null;
    showWizard?: boolean;
    forceFresh?: boolean;
  }) => Promise<boolean>;
  openManageAccount: (options?: { focus?: "connect"; hubOrigin?: string | null }) => void;
  openConnectCheckout: (options?: {
    hubOrigin?: string | null;
    expectedHandle?: string | null;
  }) => Promise<boolean>;
  openConnectWizard: (session?: ConnectSession | null, hubOrigin?: string | null) => void;
}

const AurralAccountContext = createContext<AurralAccountContextValue | null>(null);

function hubLinkStartErrorMessage(err: unknown) {
  const apiErr = readApiError(err);
  if (apiErr.message || apiErr.error) return apiErr.message || apiErr.error || "";
  return apiErr.status === undefined
    ? "Couldn't reach your Aurral server. Check that it's running and try again."
    : "Couldn't start linking your Aurral account. Try again.";
}

export function AurralAccountProvider({ children }: { children: ReactNode }) {
  const { user, hasPermission, logout } = useAuth();
  const canManageServer = hasPermission("accessSettings");
  const { showError, showSuccess } = useToast();
  const queryClient = useQueryClient();
  const settingsRoute = useSettingsRoute();

  const [session, setSession] = useState<ConnectSession | null>(null);
  const [focusConnectSection, setFocusConnectSection] = useState(false);
  const [signInReq, setSignInReq] = useState<SignInRequest | null>(null);
  const [reauthReq, setReauthReq] = useState<{ methods: ReauthMethod[] | null } | null>(null);
  const [wizardState, setWizardState] = useState<{
    open: boolean;
    session: ConnectSession | null;
    hubOrigin: string | null;
  }>({ open: false, session: null, hubOrigin: null });

  const signInResolverRef = useRef<((session: ConnectSession | null) => void) | null>(null);
  const reauthResolverRef = useRef<((confirmed: boolean) => void) | null>(null);

  useEffect(
    () =>
      registerReauthHandler(
        (methods) =>
          new Promise<boolean>((resolve) => {
            reauthResolverRef.current?.(false);
            reauthResolverRef.current = resolve;
            setReauthReq({ methods });
          }),
      ),
    [],
  );

  const openSettingsPath = settingsRoute.open;

  const signIn = useCallback(
    (options: Omit<SignInRequest, "resolve"> = {}) =>
      new Promise<ConnectSession | null>((resolve) => {
        signInResolverRef.current?.(null);
        signInResolverRef.current = resolve;
        setSignInReq({ ...options, resolve });
      }),
    [],
  );

  const hydrateSession = useCallback(async (hubOrigin?: string | null) => {
    const { normalizeHubOrigin, readConnectSession } = await import("../hosted/connectAuth.ts");
    const origin = normalizeHubOrigin(hubOrigin);
    const existing = readConnectSession(origin);
    setSession(existing);
    return existing;
  }, []);

  const clearSession = useCallback(() => {
    setSession(null);
  }, []);

  const clearFocusConnect = useCallback(() => {
    setFocusConnectSection(false);
  }, []);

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
    (options: { focus?: "connect"; hubOrigin?: string | null } = {}) => {
      void (async () => {
        const { normalizeHubOrigin, readConnectSession } = await import("../hosted/connectAuth.ts");
        const origin = normalizeHubOrigin(options.hubOrigin);
        const existing = readConnectSession(origin);
        if (existing) {
          setSession(existing);
          setFocusConnectSection(options.focus === "connect");
          openSettingsPath("profile/aurral-account");
          return;
        }

        const next = await signIn({
          hubOrigin: origin,
          title: "Sign in to manage account",
          subtitle: "Sign in to manage your Aurral account, Connect add-on, and linked servers.",
        });
        if (!next) return;
        setSession(next);
        setFocusConnectSection(options.focus === "connect");
        openSettingsPath("profile/aurral-account");
      })();
    },
    [openSettingsPath, signIn],
  );

  const openConnectCheckout = useCallback(
    async (options: { hubOrigin?: string | null; expectedHandle?: string | null } = {}) => {
      const { createHubBillingCheckoutUrl, normalizeHubOrigin, readConnectSession } =
        await import("../hosted/connectAuth.ts");
      const origin = normalizeHubOrigin(options.hubOrigin);
      const expected = options.expectedHandle?.trim().replace(/^@/, "").toLowerCase() || null;
      const matchesExpected = (candidate: ConnectSession | null) =>
        Boolean(candidate) &&
        (!expected ||
          (candidate?.handle ?? "").trim().replace(/^@/, "").toLowerCase() === expected);
      const requestSession = async (forceFresh: boolean, expired: boolean) => {
        let subtitle = "Sign in to your Aurral account to subscribe to Aurral Connect in Polar.";
        if (expected) {
          subtitle = expired
            ? `Your Aurral sign-in expired. Sign in as @${expected} to open Polar checkout.`
            : `Sign in as @${expected} to subscribe to Aurral Connect in Polar.`;
        } else if (expired) {
          subtitle = "Your Aurral sign-in expired. Sign in again to open Polar checkout.";
        }
        const next = await signIn({
          hubOrigin: origin,
          forceFresh,
          title: "Sign in to subscribe",
          subtitle,
        });
        if (!next) return null;
        if (!matchesExpected(next)) {
          showError(`Sign in as @${expected} to subscribe to Aurral Connect for this server.`);
          return null;
        }
        setSession(next);
        return next;
      };

      const existing = readConnectSession(origin);
      const active =
        existing && matchesExpected(existing)
          ? existing
          : await requestSession(Boolean(existing), false);
      if (!active) return false;
      setSession(active);
      let checkout = await createHubBillingCheckoutUrl(active.token, "monthly", {
        hubOrigin: origin,
        returnUrl: window.location.href,
      });
      if (!checkout.ok && checkout.reason === "unauthorized") {
        setSession(null);
        const refreshed = await requestSession(true, true);
        if (!refreshed) return false;
        checkout = await createHubBillingCheckoutUrl(refreshed.token, "monthly", {
          hubOrigin: origin,
          returnUrl: window.location.href,
        });
      }
      if (!checkout.ok) {
        showError("Couldn't open checkout right now. Try again.");
        return false;
      }
      window.open(checkout.url, "_blank", "noopener,noreferrer");
      return true;
    },
    [showError, signIn],
  );

  const postHubLinkWithReauth = useCallback(async () => {
    try {
      return { ok: true as const, pending: await parseResponse(hubLinkClient.$post()) };
    } catch (err) {
      if (!isReauthRequiredError(err)) throw err;
      if (!(await promptReauth(err))) return { ok: false as const };
      return { ok: true as const, pending: await parseResponse(hubLinkClient.$post()) };
    }
  }, []);

  const startPendingHubLink = useCallback(async () => {
    try {
      const current = await parseResponse(hubLinkClient.$get());
      if (current.state === "linked") {
        queryClient.setQueryData(queryKeys.hubLink(user?.id), current);
        return { done: true as const, linked: true };
      }
    } catch (err) {
      const apiErr = readApiError(err);
      showError(apiErr.message || apiErr.error || "Couldn't check your link status.");
      return { done: true as const, linked: false };
    }
    try {
      const posted = await postHubLinkWithReauth();
      if (!posted.ok) return { done: true as const, linked: false };
      if (posted.pending.state !== "pending") {
        queryClient.setQueryData(queryKeys.hubLink(user?.id), posted.pending);
        return { done: true as const, linked: posted.pending.state === "linked" };
      }
      return { done: false as const, pending: posted.pending };
    } catch (err) {
      showError(hubLinkStartErrorMessage(err));
      return { done: true as const, linked: false };
    }
  }, [postHubLinkWithReauth, queryClient, showError, user?.id]);

  const cancelPendingHubLink = useCallback(async () => {
    await parseResponse(hubLinkClient.$delete()).catch(() => null);
    void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
  }, [queryClient, user?.id]);

  const finishApprovedHubLink = useCallback(async () => {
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
    return true;
  }, [queryClient, showError, user?.id]);

  const linkServerAccount = useCallback(
    async (
      options: { hubOrigin?: string | null; showWizard?: boolean; forceFresh?: boolean } = {},
    ) => {
      const started = await startPendingHubLink();
      if (started.done) return started.linked;
      const { pending } = started;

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
        await cancelPendingHubLink();
        return false;
      }

      setSession(signed);
      const approved = await approveConnectLink(signed.token, pending.code, origin);
      if (!approved.ok) {
        await cancelPendingHubLink();
        if (approved.reason === "unauthorized") {
          setSession(null);
          showError("Your Aurral sign-in expired. Try linking again.");
        } else {
          showError("Couldn't finish linking your Aurral account. Try again.");
        }
        return false;
      }

      if (!(await finishApprovedHubLink())) return false;
      if (signed.handle) showSuccess(`Linked as @${signed.handle}`);

      const shouldShowWizard =
        options.showWizard !== false &&
        (!signed.accountId || !hasConnectOnboardingOptOut(signed.accountId));
      if (shouldShowWizard) {
        openConnectWizard(signed, origin);
      }
      return true;
    },
    [
      cancelPendingHubLink,
      finishApprovedHubLink,
      openConnectWizard,
      showError,
      showSuccess,
      signIn,
      startPendingHubLink,
    ],
  );

  const notifyAccountChanged = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.hubLink(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.friends(user?.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.publicPlaylists(user?.id) });
    if (canManageServer) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectAccount(user?.id) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectStatus });
      void parseResponse(connectClient.$get())
        .then((next) => queryClient.setQueryData(queryKeys.connectStatus, next))
        .catch(() => null);
    }
  }, [canManageServer, queryClient, user?.id]);

  return (
    <AurralAccountContext.Provider
      value={{
        session,
        focusConnectSection,
        clearFocusConnect,
        hydrateSession,
        clearSession,
        notifyAccountChanged,
        signIn,
        linkServerAccount,
        openManageAccount,
        openConnectCheckout,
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
              openManageAccount({ focus: "connect", hubOrigin: wizardState.hubOrigin })
            }
            onClose={() => setWizardState({ open: false, session: null, hubOrigin: null })}
          />
        ) : null}

        {reauthReq !== null ? (
          <ReauthModal
            methods={reauthReq.methods}
            signIn={signIn}
            onRestoreSession={setSession}
            onLogout={logout}
            onComplete={(confirmed) => {
              const resolver = reauthResolverRef.current;
              reauthResolverRef.current = null;
              setReauthReq(null);
              resolver?.(confirmed);
            }}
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
