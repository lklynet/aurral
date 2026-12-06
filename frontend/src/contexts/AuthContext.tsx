import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ApiFeature } from "../../../lib/apiContract.ts";
import { asApiError, clearAuthStorage, getStoredAuth, setStoredAuth } from "../utils/api/core.ts";
import { parseResponse } from "hono/client";
import { authClient } from "../utils/api/clients/auth.ts";
import {
  getBootstrapStatus,
  invalidateBootstrapCache,
  type BootstrapPayload,
} from "../utils/appHealth.ts";
import { logIn, logOut } from "../utils/session.ts";
import { setDateTimeFormat } from "../utils/dateTime.ts";
import { bumpLibraryFavoritesGeneration, queryClient, queryKeys } from "../queryClient.ts";
import type { ReactNode } from "react";
import { onThisComputer } from "../utils/desktop.ts";
import { forgetActiveServer, HOSTED, updateActiveServer } from "../utils/server.ts";
import { peekBootBootstrap } from "../utils/bootPrefetch.ts";

const clearFavoritesCache = bumpLibraryFavoritesGeneration;

const DEFAULT_ADMIN_PERMISSIONS: Record<string, unknown> = {
  accessSettings: true,
  accessPlaylists: true,
  addArtist: true,
  addAlbum: true,
  changeMonitoring: true,
  deleteArtist: true,
  deleteAlbum: true,
  deleteTrack: true,
};

function resolveInitialAuth(): {
  resolved: boolean;
  bootstrap: BootstrapPayload | null;
  user: AuthUser | null;
  isAuthenticated: boolean;
  authRequired: boolean;
  onboardingRequired: boolean;
} {
  const raw = peekBootBootstrap();
  if (!raw || typeof raw !== "object" || !("status" in raw)) {
    return {
      resolved: false,
      bootstrap: null,
      user: null,
      isAuthenticated: false,
      authRequired: false,
      onboardingRequired: false,
    };
  }
  const boot = raw as BootstrapPayload;
  if (boot.onboardingRequired) {
    setDateTimeFormat(boot.dateTimeFormat);
    queryClient.setQueryData(queryKeys.authBootstrap, boot);
    return {
      resolved: true,
      bootstrap: boot,
      user: null,
      isAuthenticated: false,
      authRequired: boot.authRequired,
      onboardingRequired: true,
    };
  }
  if (boot.authRequired && boot.user) {
    setDateTimeFormat(boot.dateTimeFormat);
    if (boot.token) setStoredAuth({ token: boot.token });
    queryClient.setQueryData(queryKeys.authBootstrap, boot);
    return {
      resolved: true,
      bootstrap: boot,
      user: boot.user,
      isAuthenticated: true,
      authRequired: true,
      onboardingRequired: false,
    };
  }
  if (!boot.authRequired) {
    setDateTimeFormat(boot.dateTimeFormat);
    if (boot.token) setStoredAuth({ token: boot.token });
    queryClient.setQueryData(queryKeys.authBootstrap, boot);
    return {
      resolved: true,
      bootstrap: boot,
      user: boot.user || { role: "admin", permissions: DEFAULT_ADMIN_PERMISSIONS },
      isAuthenticated: true,
      authRequired: false,
      onboardingRequired: false,
    };
  }
  if (!getStoredAuth().token) {
    setDateTimeFormat(boot.dateTimeFormat);
    queryClient.setQueryData(queryKeys.authBootstrap, boot);
    return {
      resolved: true,
      bootstrap: boot,
      user: null,
      isAuthenticated: false,
      authRequired: true,
      onboardingRequired: false,
    };
  }
  return {
    resolved: false,
    bootstrap: boot,
    user: null,
    isAuthenticated: false,
    authRequired: boot.authRequired,
    onboardingRequired: false,
  };
}

type AuthUser = {
  id?: number;
  username?: string;
  role: string;
  permissions: Record<string, unknown>;
};
type LoginResult = { ok: boolean; status?: number };
type AuthContextValue = {
  isAuthenticated: boolean;
  isLoading: boolean;
  user: AuthUser | null;
  bootstrap: BootstrapPayload | null;
  login: (password: string, username: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
  canLogOut: boolean;
  authRequired: boolean;
  onboardingRequired: boolean;
  refreshAuth: () => Promise<boolean>;
  hasPermission: (perm: string) => boolean;
  hasFeature: (feature: ApiFeature) => boolean;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const initialRef = useRef<ReturnType<typeof resolveInitialAuth> | null>(null);
  if (initialRef.current === null) initialRef.current = resolveInitialAuth();
  const initial = initialRef.current;

  const [isAuthenticated, setIsAuthenticated] = useState(initial.isAuthenticated);
  const [authRequired, setAuthRequired] = useState(initial.authRequired);
  const [onboardingRequired, setOnboardingRequired] = useState(initial.onboardingRequired);
  const [user, setUser] = useState<AuthUser | null>(initial.user);
  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(initial.bootstrap);
  const [isLoading, setIsLoading] = useState(!initial.resolved);
  const authResolvedRef = useRef(initial.resolved);

  const checkAuthStatus = useCallback(async () => {
    try {
      const bootstrap = await getBootstrapStatus();
      authResolvedRef.current = true;
      setDateTimeFormat(bootstrap.dateTimeFormat);
      setBootstrap(bootstrap);
      if (bootstrap.token) setStoredAuth({ token: bootstrap.token });
      const isOnboarding = !!bootstrap.onboardingRequired;
      setOnboardingRequired(isOnboarding);

      if (isOnboarding) {
        setIsAuthenticated(false);
        setUser(null);
        setIsLoading(false);
        return true;
      }

      const isRequired = bootstrap.authRequired;
      setAuthRequired(isRequired);

      if (isRequired && bootstrap.user) {
        setUser(bootstrap.user);
        setIsAuthenticated(true);
        setIsLoading(false);
        return true;
      }

      if (!isRequired) {
        setUser(
          bootstrap.user || {
            role: "admin",
            permissions: {
              accessSettings: true,
              accessPlaylists: true,
              addArtist: true,
              addAlbum: true,
              changeMonitoring: true,
              deleteArtist: true,
              deleteAlbum: true,
              deleteTrack: true,
            },
          },
        );
        setIsAuthenticated(true);
        setIsLoading(false);
        return true;
      }

      const { token } = getStoredAuth();
      if (token) {
        try {
          const me = await parseResponse(authClient.me.$get());
          setUser(me.user || null);
          setIsAuthenticated(!!me.user);
          return !!me.user;
        } catch {
          clearAuthStorage();
          setUser(null);
          setIsAuthenticated(false);
          return false;
        }
      } else {
        setUser(null);
        setIsAuthenticated(false);
      }
      return true;
    } catch {
      if (!authResolvedRef.current) {
        setBootstrap(null);
        setUser(null);
        setIsAuthenticated(false);
      }
      return false;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialRef.current?.resolved) return;
    checkAuthStatus();
  }, [checkAuthStatus]);

  const login = useCallback(async (password: string, username: string) => {
    const normalizedUsername = String(username || "").trim();
    if (!normalizedUsername || !password) return { ok: false };

    try {
      const result = await logIn(normalizedUsername, password);
      if (!result?.token) return { ok: false };
      authResolvedRef.current = true;
      clearFavoritesCache();
      invalidateBootstrapCache();
      queryClient.clear();
      setStoredAuth({ token: result.token });
      setUser(result.user || null);
      setIsAuthenticated(true);
      try {
        const bootstrap = await getBootstrapStatus();
        setDateTimeFormat(bootstrap.dateTimeFormat);
        setBootstrap(bootstrap);
      } catch {}
      return { ok: true };
    } catch (error) {
      return { ok: false, status: asApiError(error)?.response?.status };
    }
  }, []);

  const logout = useCallback(async () => {
    if (HOSTED) {
      await logOut().catch(() => {});
      if (!onThisComputer) return forgetActiveServer();
      updateActiveServer({ token: "", username: "" });
      return window.location.reload();
    }
    const externalLogoutUrl = bootstrap?.oidcLogoutUrl || bootstrap?.proxyLogoutUrl;
    if (externalLogoutUrl) {
      void logOut().catch(() => {});
      clearAuthStorage();
      clearFavoritesCache();
      queryClient.clear();
      invalidateBootstrapCache();
      window.location.href = externalLogoutUrl;
      return;
    }

    try {
      await logOut();
    } catch {}
    clearAuthStorage();
    clearFavoritesCache();
    queryClient.clear();
    invalidateBootstrapCache();
    setIsAuthenticated(false);
    setUser(null);
  }, [bootstrap]);

  const hasPermission = useCallback(
    (perm: string) => {
      if (!user) return false;
      if (user.role === "admin") return true;
      return !!user.permissions?.[perm];
    },
    [user],
  );

  const serverFeatures = useMemo(
    () => new Set(bootstrap?.api?.features ?? []),
    [bootstrap?.api?.features],
  );

  const hasFeature = useCallback(
    (feature: ApiFeature) => !HOSTED || serverFeatures.has(feature),
    [serverFeatures],
  );

  const canLogOut = HOSTED || !bootstrap?.proxyAuthEnabled || !!bootstrap?.proxyLogoutUrl;

  return (
    <AuthContext.Provider
      value={useMemo(
        () => ({
          isAuthenticated,
          isLoading,
          user,
          bootstrap,
          login,
          logout,
          canLogOut,
          authRequired,
          onboardingRequired,
          refreshAuth: checkAuthStatus,
          hasPermission,
          hasFeature,
        }),
        [
          isAuthenticated,
          isLoading,
          user,
          bootstrap,
          login,
          logout,
          canLogOut,
          authRequired,
          onboardingRequired,
          checkAuthStatus,
          hasPermission,
          hasFeature,
        ],
      )}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}

export const useOptionalAuth = () => useContext(AuthContext);
