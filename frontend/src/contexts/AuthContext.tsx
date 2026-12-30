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
import { forgetActiveServer, GUEST, HOSTED, updateActiveServer } from "../utils/server.ts";
import { peekBootBootstrap } from "../utils/bootPrefetch.ts";
import { readCachedBootstrap, writeCachedBootstrap } from "../utils/authBootstrapCache.ts";

import {
  ADMIN_PERMISSIONS,
  hasPermission as allowed,
  type Permission,
} from "../../../lib/permissions.ts";

const clearFavoritesCache = bumpLibraryFavoritesGeneration;

type InitialAuthState = {
  resolved: boolean;
  hydratedFromCache: boolean;
  bootstrap: BootstrapPayload | null;
  user: AuthUser | null;
  isAuthenticated: boolean;
  authRequired: boolean;
  onboardingRequired: boolean;
};

function syncLiveBootstrap(
  boot: BootstrapPayload,
  hydratedFromCache: boolean,
  persistAuth: boolean,
) {
  setDateTimeFormat(boot.dateTimeFormat);
  if (hydratedFromCache) return;
  if (persistAuth) {
    if (boot.token) setStoredAuth({ token: boot.token });
    writeCachedBootstrap(boot);
  }
  queryClient.setQueryData(queryKeys.authBootstrap, boot);
}

function authStateFromBootstrap(
  boot: BootstrapPayload,
  hydratedFromCache: boolean,
): InitialAuthState {
  if (boot.onboardingRequired) {
    syncLiveBootstrap(boot, hydratedFromCache, false);
    return {
      resolved: true,
      hydratedFromCache,
      bootstrap: boot,
      user: null,
      isAuthenticated: false,
      authRequired: boot.authRequired,
      onboardingRequired: true,
    };
  }
  if (!boot.authRequired || boot.user) {
    syncLiveBootstrap(boot, hydratedFromCache, true);
    return {
      resolved: true,
      hydratedFromCache,
      bootstrap: boot,
      user: boot.user || { role: "admin", permissions: ADMIN_PERMISSIONS },
      isAuthenticated: true,
      authRequired: boot.authRequired,
      onboardingRequired: false,
    };
  }
  if (!getStoredAuth().token) {
    syncLiveBootstrap(boot, hydratedFromCache, false);
    return {
      resolved: true,
      hydratedFromCache,
      bootstrap: boot,
      user: null,
      isAuthenticated: false,
      authRequired: true,
      onboardingRequired: false,
    };
  }
  return {
    resolved: false,
    hydratedFromCache: false,
    bootstrap: boot,
    user: null,
    isAuthenticated: false,
    authRequired: boot.authRequired,
    onboardingRequired: false,
  };
}

function resolveInitialAuth(): InitialAuthState {
  const liveBoot = peekBootBootstrap();
  if (liveBoot && typeof liveBoot === "object" && "status" in liveBoot) {
    return authStateFromBootstrap(liveBoot, false);
  }
  const cachedBoot = readCachedBootstrap(Boolean(getStoredAuth().token));
  if (cachedBoot) {
    return authStateFromBootstrap(cachedBoot, true);
  }
  return {
    resolved: false,
    hydratedFromCache: false,
    bootstrap: null,
    user: null,
    isAuthenticated: false,
    authRequired: false,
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
  hasPermission: (perm: Permission) => boolean;
  hasFeature: (feature: ApiFeature) => boolean;
};

const AuthContext = createContext<AuthContextValue | null>(null);

const guestFeatures = new Set<ApiFeature>([
  "discoveryPosition",
  "userPermissions",
  "albumEditions",
  "artistReleaseArchive",
  "artistArchivePageSize",
  "nativePlaylists",
  "playlistDetails",
  "communityPlaylists",
]);
const guestAuth: AuthContextValue = {
  isAuthenticated: false,
  isLoading: false,
  user: { id: 0, role: "guest", permissions: { accessPlaylists: true, accessFlows: false } },
  bootstrap: null,
  login: async () => ({ ok: false }),
  logout: async () => {},
  canLogOut: false,
  authRequired: false,
  onboardingRequired: false,
  refreshAuth: async () => false,
  hasPermission: (permission) => allowed(guestAuth.user, permission),
  hasFeature: (feature) => guestFeatures.has(feature),
};

export function AuthProvider({ children }: { children: ReactNode }) {
  return GUEST ? (
    <AuthContext value={guestAuth}>{children}</AuthContext>
  ) : (
    <ServerAuthProvider>{children}</ServerAuthProvider>
  );
}

const ServerAuthProvider = ({ children }: { children: ReactNode }) => {
  const [initial] = useState(resolveInitialAuth);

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
            permissions: ADMIN_PERMISSIONS,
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
          setUser(me.user);
          setIsAuthenticated(true);
          return true;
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
    if (initial.resolved && !initial.hydratedFromCache) return;
    void Promise.resolve().then(() => checkAuthStatus());
  }, [checkAuthStatus, initial.hydratedFromCache, initial.resolved]);

  const login = useCallback(async (password: string, username: string) => {
    const normalizedUsername = String(username || "").trim();
    if (!normalizedUsername || !password) return { ok: false };

    try {
      const result = await logIn(normalizedUsername, password);
      if (!result.token) return { ok: false };
      authResolvedRef.current = true;
      clearFavoritesCache();
      invalidateBootstrapCache();
      queryClient.clear();
      setStoredAuth({ token: result.token });
      setUser(result.user);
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

  const serverFeatures = useMemo(
    () => new Set(bootstrap?.api.features ?? []),
    [bootstrap?.api.features],
  );

  const hasFeature = useCallback(
    (feature: ApiFeature) => !HOSTED || serverFeatures.has(feature),
    [serverFeatures],
  );

  const hasPermission = useCallback(
    (perm: Permission) => {
      if (!hasFeature("userPermissions")) {
        if (perm === "shareFiles") return !!user;
        if (perm === "editAlbumMetadata") return allowed(user, "addAlbum");
        if (perm === "editArtistMetadata") return allowed(user, "addArtist");
      }
      return allowed(user, perm);
    },
    [user, hasFeature],
  );

  const canLogOut = HOSTED || !bootstrap?.proxyAuthEnabled || !!bootstrap.proxyLogoutUrl;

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
