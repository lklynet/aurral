import { PlaylistBulkActionsProvider } from "./contexts/PlaylistBulkActions.ts";
import {
  createBrowserRouter,
  createRoutesFromElements,
  Navigate,
  Outlet,
  Route,
  useLocation,
  useOutletContext,
} from "react-router";
import { RouterProvider } from "react-router/dom";
import { useState, useEffect, Suspense, lazy, useRef, type ReactNode } from "react";
import Layout from "./components/Layout";
import { parseResponse } from "hono/client";
import { healthClient } from "./utils/api/clients/health.ts";
import { getBootstrapStatus, type BootstrapPayload } from "./utils/appHealth.ts";
import { getAppBasePath } from "./utils/basePath.ts";
import { DISCOVERY_MANUAL_REFRESH_KEY } from "./utils/discoverRecentNavigation.ts";
import { ToastProvider, useToast } from "./contexts/ToastContext";
import { AuthProvider, useAuth } from "./contexts/AuthContext";
import { AurralAccountProvider } from "./contexts/AurralAccountContext";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient, queryKeys } from "./queryClient";
import { DiscoverRecentProvider } from "./contexts/DiscoverRecentProvider";
import { AudioQueueProvider } from "./contexts/AudioQueueProvider";
import { LoungeProvider } from "./contexts/LoungeContext";
import { DownloadPlaybackProvider } from "./contexts/DownloadPlayback";
import { ShareProvider } from "./contexts/ShareContext";
import { XCircle } from "./components/icons";
import CrashScreen from "./components/CrashScreen";
import StatusWarning from "./components/StatusWarning";
import { DotLoader } from "./components/DotLoader";
import { useDiscoveryStatus } from "./hooks/useDiscoveryStatus";
import { useWebSocketChannel } from "./hooks/useWebSocket";
import { refetchActiveDownloads } from "./hooks/useActiveDownloads.ts";
import { handleScanMessage } from "./utils/libraryScanRefresh.ts";
import {
  PluginLinksContext,
  type PluginLinks,
  usePluginActionPrompt,
  usePluginActionResults,
  usePluginPlaylistPreview,
} from "./hooks/usePluginActions.ts";
import { routeModules } from "./navigation/routeModules.ts";
import { eagerLazy } from "./navigation/eagerLazy.tsx";
import { LegacyRecommendationsRedirect } from "./navigation/discoverRoute";
import { LegacyAlbumRedirect } from "./navigation/albumRoute.tsx";
import { getBootstrapPollIntervalMs } from "./utils/requestScheduling.ts";
import { useLanternPreview, useWrappedSeason } from "./hooks/useWrapped.ts";
import { useAfterPaint } from "./hooks/useAfterPaint.ts";
import { GUEST, HOSTED } from "./utils/server.ts";

const ActivityPage = eagerLazy(routeModules.activity);
const Login = lazy(() => import("./pages/Login"));
const PairPage = lazy(() => import("./pages/PairPage"));
const SsoComplete = lazy(() => import("./pages/SsoComplete"));
const Onboarding = lazy(() => import("./pages/Onboarding"));
const SetupLocked = lazy(() => import("./pages/SetupLocked"));
const Welcome = lazy(() => import("./pages/Welcome"));
const SearchResultsPage = eagerLazy(routeModules.search);
const DiscoverPage = eagerLazy(routeModules.discover);
const SongBridgePage = eagerLazy(routeModules.songBridge);
const ShowsPage = eagerLazy(routeModules.shows);
const FavoritesPage = eagerLazy(routeModules.favorites);
function LegacyFavoritesRedirect() {
  const { search, hash } = useLocation();
  return <Navigate replace to={{ pathname: "/favorites", search, hash }} />;
}
function LegacyAlbumArtistsRedirect() {
  const { search, hash } = useLocation();
  const params = new URLSearchParams(search);
  params.set("albumArtists", "1");
  return (
    <Navigate replace to={{ pathname: "/library/artists", search: params.toString(), hash }} />
  );
}
const LibraryPage = eagerLazy(routeModules.library);
const WrappedPage = eagerLazy(routeModules.wrapped);
const FriendPage = eagerLazy(routeModules.friend);
const PersonPage = eagerLazy(routeModules.person);
const WrappedAnnouncement = lazy(() => import("./components/WrappedAnnouncement.tsx"));
const PluginActionPrompt = lazy(() => import("./components/PluginActionPrompt.tsx"));
const ReloadPrompt = lazy(() => import("./components/ReloadPrompt"));
const ThemeSync = lazy(() => import("./components/ThemeSync"));
const UpdateIndicator = lazy(() => import("./components/UpdateIndicator"));
const SpotifyReconnectNotice = lazy(() => import("./components/SpotifyReconnectNotice"));
const ServerVersionNotice = lazy(() => import("./components/ServerVersionNotice"));
const ConnectBackupAnnouncement = lazy(() => import("./components/ConnectBackupAnnouncement"));
const StarPrompt = lazy(() => import("./components/StarPrompt"));
const ArtistDetailsPage = eagerLazy(routeModules.artist);
const ArtistReleaseListPage = eagerLazy(routeModules.artistReleases);
const AlbumPage = eagerLazy(routeModules.album);
const LabelPage = eagerLazy(routeModules.label);

const PlaylistsPage = eagerLazy(routeModules.playlists);
const PlaylistDetailPage = eagerLazy(routeModules.playlist);
const FlowsPage = eagerLazy(routeModules.flows);
const FlowDetailPage = eagerLazy(routeModules.flow);
const PlaylistRedirect = eagerLazy(routeModules.playlistRedirect);
const DiscoverPlaylistsPage = eagerLazy(routeModules.discoverPlaylists);
const DiscoverPlaylistCategoryPage = eagerLazy(routeModules.discoverPlaylistCategory);
const TrendingPage = eagerLazy(routeModules.trending);
const TrendingGenrePage = eagerLazy(routeModules.trendingGenre);
const BrowsePlaylistDetailPage = eagerLazy(routeModules.browsePlaylist);
const ReleasesPage = eagerLazy(routeModules.releases);
const ResolveLinkPage = eagerLazy(routeModules.resolveLink);
const ShareImportPage = eagerLazy(routeModules.shareImport);
const PluginPage = eagerLazy(routeModules.pluginPage);

const PageLoader = () => (
  <div className="skeleton-status" role="status" aria-label="Loading page">
    <h1 className="page-title">
      <span className="skeleton skeleton-text" style={{ width: "5em" }} aria-hidden="true" />
    </h1>
  </div>
);

const ScreenLoader = () => (
  <div className="app-loading app-loading--screen">
    <DotLoader size="2xl" />
  </div>
);

const ProtectedRoute = ({ children }: { children: ReactNode }) => {
  const { isAuthenticated, isLoading, authRequired, onboardingRequired, bootstrap } = useAuth();

  if (isLoading) {
    return <ScreenLoader />;
  }

  if (onboardingRequired) {
    return (
      <Suspense fallback={<ScreenLoader />}>
        {bootstrap?.setupLocked ? <SetupLocked /> : <Onboarding />}
      </Suspense>
    );
  }

  if (authRequired && !isAuthenticated) {
    return (
      <Suspense fallback={<ScreenLoader />}>
        <Login />
      </Suspense>
    );
  }

  return children;
};

const PermissionRoute = ({
  children,
  permission,
}: {
  children: ReactNode;
  permission: import("../../lib/permissions.ts").Permission;
}) => {
  const { hasPermission } = useAuth();
  if (!hasPermission(permission)) {
    return <Navigate to="/" replace />;
  }
  return children;
};

type HealthIssue = "degraded" | "backend";

type AppOutletContext = {
  healthIssue: HealthIssue | null;
  health: BootstrapPayload | null;
};

function AppContent() {
  const { isAuthenticated, bootstrap, refreshAuth, user } = useAuth();
  const [healthIssue, setHealthIssue] = useState<HealthIssue | null>(null);
  const [health, setHealth] = useState<BootstrapPayload | null>(() => bootstrap);
  const healthCheckInFlightRef = useRef(false);
  const { showSuccess, showError } = useToast();

  const afterPaint = useAfterPaint();
  const { status: discoveryStatus, isConnected: appSocketConnected } = useDiscoveryStatus({
    enabled: isAuthenticated && afterPaint,
  });
  const { isConnected: librarySocketConnected } = useWebSocketChannel(
    "library",
    (message) => {
      handleScanMessage(message);
      if (message.type === "library_downloads_changed") {
        refetchActiveDownloads();
        void queryClient.invalidateQueries({ queryKey: queryKeys.labelPrefix });
      }
    },
    { enabled: isAuthenticated && afterPaint },
  );
  const wasLibrarySocketConnectedRef = useRef(librarySocketConnected);
  useEffect(() => {
    if (!wasLibrarySocketConnectedRef.current && librarySocketConnected) {
      refetchActiveDownloads(true);
    }
    wasLibrarySocketConnectedRef.current = librarySocketConnected;
  }, [librarySocketConnected]);
  useWebSocketChannel(
    "discovery",
    (message) => {
      if (message.type !== "discovery_update") return;
      if (message.phase === "playlists_completed") {
        void queryClient.invalidateQueries({ queryKey: queryKeys.madeForYou(user?.id) });
      } else if (message.phase === "personalized" || message.phase === "completed") {
        for (const queryKey of [
          queryKeys.discovery(user?.id),
          queryKeys.playlistShelf(user?.id),
          queryKeys.communityPlaylists(user?.id),
        ]) {
          void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
        }
      }
    },
    { enabled: isAuthenticated && afterPaint },
  );

  useEffect(() => {
    if (!discoveryStatus || discoveryStatus.isUpdating) return;
    if (localStorage.getItem(DISCOVERY_MANUAL_REFRESH_KEY) !== "1") return;
    localStorage.removeItem(DISCOVERY_MANUAL_REFRESH_KEY);
    if (discoveryStatus.error) {
      showError(`Discovery refresh failed: ${discoveryStatus.error}`);
    } else {
      showSuccess("Recommendations updated.");
    }
  }, [discoveryStatus, showError, showSuccess]);

  const applyBootstrapHealth = (payload: BootstrapPayload) => {
    setHealth(payload);
    setHealthIssue(null);
  };

  const [prevBootstrap, setPrevBootstrap] = useState<BootstrapPayload | null>(() => bootstrap);
  if (bootstrap && prevBootstrap !== bootstrap) {
    setPrevBootstrap(bootstrap);
    applyBootstrapHealth(bootstrap);
  }

  useEffect(() => {
    if (GUEST || !afterPaint) return;
    const checkApiHealth = async () => {
      if (document.visibilityState === "hidden") {
        return;
      }
      if (healthCheckInFlightRef.current) return;
      healthCheckInFlightRef.current = true;
      try {
        applyBootstrapHealth(await getBootstrapStatus());
      } catch {
        try {
          await parseResponse(
            healthClient.live.$get({}, { init: { signal: AbortSignal.timeout(5000) } }),
          );
          setHealthIssue("degraded");
        } catch {
          setHealthIssue("backend");
        }
        refreshAuth();
      } finally {
        healthCheckInFlightRef.current = false;
      }
    };

    checkApiHealth();
    const interval = setInterval(
      checkApiHealth,
      getBootstrapPollIntervalMs({ isConnected: appSocketConnected }),
    );
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        checkApiHealth();
      }
    };
    const handleFocus = () => {
      checkApiHealth();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
    };
  }, [afterPaint, appSocketConnected, isAuthenticated, refreshAuth]);

  return (
    <AurralAccountProvider>
      <Outlet context={{ healthIssue, health }} />
    </AurralAccountProvider>
  );
}

const GuestImport =
  import.meta.env.VITE_HOSTED && !GUEST
    ? lazy(() => import("./hosted/guest/GuestImport.tsx"))
    : () => null;

function ProtectedLayoutNotices({
  afterPaint,
  wrappedSeason,
}: {
  afterPaint: boolean;
  wrappedSeason: boolean;
}) {
  const { healthIssue, health } = useOutletContext<AppOutletContext>();
  return (
    <>
      {afterPaint ? (
        <Suspense fallback={null}>
          <GuestImport />
          {HOSTED && health ? <ServerVersionNotice bootstrap={health} /> : null}
          <SpotifyReconnectNotice />
          <StarPrompt />
          <ConnectBackupAnnouncement />
          {wrappedSeason ? <WrappedAnnouncement /> : null}
        </Suspense>
      ) : null}
      {healthIssue === "degraded" && (
        <StatusWarning title="Aurral is responding slowly" message="Try again in a minute." />
      )}
      {healthIssue === "backend" && (
        <div className="app-status-banner app-status-banner--error">
          <XCircle className="app-status-banner__icon app-status-banner__icon--error" />
          <p className="app-status-banner__text app-status-banner__text--error">
            Cannot reach Aurral. Check the server connection.
          </p>
        </div>
      )}
      {healthIssue !== "backend" && health?.status === "ok" && !health.rootFolderConfigured && (
        <StatusWarning
          title="No Library folder selected"
          message="Choose a Library folder in Settings → Library."
        />
      )}
    </>
  );
}

const PluginLinksDialog = lazy(() => import("./components/PluginLinksDialog"));
const PluginPlaylistPreviewDialog = lazy(
  () => import("./components/PluginPlaylistPreviewDialog.tsx"),
);

function ProtectedLayout() {
  const [links, setLinks] = useState<PluginLinks | null>(null);
  useLanternPreview();
  usePluginActionResults();
  const pluginPrompt = usePluginActionPrompt();
  const pluginPlaylistPreview = usePluginPlaylistPreview();
  const afterPaint = useAfterPaint();
  const wrappedSeason = useWrappedSeason();
  const { user } = useAuth();

  return (
    <PluginLinksContext value={setLinks}>
      <DiscoverRecentProvider>
        <PlaylistBulkActionsProvider>
          <Layout
            headerActions={
              !GUEST && afterPaint ? (
                <Suspense fallback={null}>
                  <UpdateIndicator visible={!user || user.role === "admin"} />
                </Suspense>
              ) : null
            }
          >
            {!GUEST && (
              <ProtectedLayoutNotices
                afterPaint={afterPaint}
                wrappedSeason={Boolean(wrappedSeason)}
              />
            )}
            <Suspense fallback={<PageLoader />}>
              <Outlet />
            </Suspense>
            {pluginPrompt.prompt ? (
              <Suspense fallback={null}>
                <PluginActionPrompt {...pluginPrompt.prompt} onClose={pluginPrompt.close} />
              </Suspense>
            ) : null}
            {pluginPlaylistPreview.preview ? (
              <Suspense fallback={null}>
                <PluginPlaylistPreviewDialog
                  preview={pluginPlaylistPreview.preview}
                  onClose={pluginPlaylistPreview.close}
                />
              </Suspense>
            ) : null}
          </Layout>
        </PlaylistBulkActionsProvider>
      </DiscoverRecentProvider>
      {links && (
        <Suspense fallback={null}>
          <PluginLinksDialog result={links} onClose={() => setLinks(null)} />
        </Suspense>
      )}
    </PluginLinksContext>
  );
}

function AuthGate() {
  const context = useOutletContext<AppOutletContext>();
  return (
    <ProtectedRoute>
      <Outlet context={context} />
    </ProtectedRoute>
  );
}

const Connect =
  import.meta.env.VITE_HOSTED && GUEST
    ? lazy(() => import("./hosted/screens.tsx").then(({ Connect }) => ({ default: Connect })))
    : () => null;

const appRoutes = createRoutesFromElements(
  <Route
    element={<AppContent />}
    errorElement={
      <div className="app-loading app-loading--screen">
        <CrashScreen />
      </div>
    }
  >
    {!GUEST && (
      <Route
        path="/sso/complete"
        element={
          <Suspense fallback={<ScreenLoader />}>
            <SsoComplete />
          </Suspense>
        }
      />
    )}
    {!HOSTED && (
      <Route
        path="/pair"
        element={
          <Suspense fallback={<ScreenLoader />}>
            <PairPage />
          </Suspense>
        }
      />
    )}
    <Route element={<AuthGate />}>
      {!GUEST && (
        <Route
          path="/welcome"
          element={
            <Suspense fallback={<ScreenLoader />}>
              <Welcome />
            </Suspense>
          }
        />
      )}
      <Route element={<ProtectedLayout />}>
        <Route errorElement={<CrashScreen />}>
          <Route path="/" element={<DiscoverPage />} />
          <Route path="/search" element={<SearchResultsPage />} />
          <Route
            path="/discover/playlists/:provider/:playlistId"
            element={<BrowsePlaylistDetailPage />}
          />
          <Route path="/discover/explore" element={<DiscoverPlaylistsPage explore />} />
          <Route path="/discover/explore/:categoryId" element={<DiscoverPlaylistCategoryPage />} />
          <Route path="/discover/playlists" element={<DiscoverPlaylistsPage />} />
          <Route
            path="/discover/playlists/:categoryId"
            element={<DiscoverPlaylistCategoryPage />}
          />
          <Route path="/discover/releases" element={<ReleasesPage />} />
          <Route path="/discover/trending" element={<TrendingPage />} />
          <Route path="/discover/trending/genres/:genreId" element={<TrendingGenrePage />} />
          <Route path="/shows" element={<Navigate to="/shows/all" replace />} />
          <Route path="/shows/:filter" element={<ShowsPage />} />
          <Route path="/discover/recommended/:view?" element={<LegacyRecommendationsRedirect />} />
          <Route
            path="/library/playlists"
            element={
              <PermissionRoute permission="accessPlaylists">
                <PlaylistsPage />
              </PermissionRoute>
            }
          />
          <Route
            path="/library/playlists/:playlistId"
            element={
              <PermissionRoute permission="accessPlaylists">
                <PlaylistDetailPage />
              </PermissionRoute>
            }
          />
          <Route path="/album/:ref" element={<AlbumPage />} />
          <Route path="/favorites" element={<FavoritesPage />} />
          <Route path="/library/favorites" element={<LegacyFavoritesRedirect />} />
          <Route
            path="/playlists"
            element={
              <PermissionRoute permission="accessPlaylists">
                <PlaylistRedirect />
              </PermissionRoute>
            }
          />
          <Route path="/artist/:mbid/albums" element={<ArtistReleaseListPage mode="releases" />} />
          <Route path="/artist/:mbid/release/:ref" element={<LegacyAlbumRedirect />} />
          <Route
            path="/artist/:mbid/appears-on"
            element={<ArtistReleaseListPage mode="appearsOn" />}
          />
          <Route path="/artist/:mbid" element={<ArtistDetailsPage />} />
          <Route path="/label/:mbid" element={<LabelPage />} />
          <Route path="/go/:kind" element={<ResolveLinkPage />} />
          {!GUEST && (
            <>
              <Route path="/discover/bridge" element={<SongBridgePage />} />
              <Route path="/library/album/:ref" element={<LegacyAlbumRedirect />} />
              <Route path="/library/artist/:artistId" element={<ArtistDetailsPage />} />

              <Route path="/library/album-artists" element={<LegacyAlbumArtistsRedirect />} />
              <Route path="/library/:section?" element={<LibraryPage />} />
              <Route
                path="/flows"
                element={
                  <PermissionRoute permission="accessFlows">
                    <FlowsPage />
                  </PermissionRoute>
                }
              />
              <Route
                path="/flows/:flowId"
                element={
                  <PermissionRoute permission="accessFlows">
                    <FlowDetailPage />
                  </PermissionRoute>
                }
              />

              <Route path="/wrapped" element={<WrappedPage />} />
              <Route path="/friends/:handle" element={<FriendPage />} />
              <Route path="/people/:username" element={<PersonPage />} />
              <Route
                path="/blocklist"
                element={<Navigate to="/?settings=listening/blocklist" replace />}
              />
              <Route path="/share/import" element={<ShareImportPage />} />
              <Route path="/plugins/:pluginId/*" element={<PluginPage />} />
              <Route path="/plugins/:pluginId" element={<PluginPage />} />

              <Route path="/activity/:view?" element={<ActivityPage />} />
            </>
          )}
        </Route>
      </Route>
      <Route
        path="*"
        element={
          GUEST ? (
            <Suspense fallback={<ScreenLoader />}>
              <Connect />
            </Suspense>
          ) : (
            <Navigate to="/" replace />
          )
        }
      />
    </Route>
  </Route>,
);

const appRouter = createBrowserRouter(appRoutes, { basename: getAppBasePath() });

function DeferredAppChrome() {
  const afterPaint = useAfterPaint();
  if (!afterPaint) return null;
  return (
    <Suspense fallback={null}>
      <ThemeSync />
      {!HOSTED && <ReloadPrompt />}
    </Suspense>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <AuthProvider>
          <AudioQueueProvider>
            <LoungeProvider>
              <DownloadPlaybackProvider>
                <ShareProvider>
                  <RouterProvider router={appRouter} />
                  {!GUEST && <DeferredAppChrome />}
                </ShareProvider>
              </DownloadPlaybackProvider>
            </LoungeProvider>
          </AudioQueueProvider>
        </AuthProvider>
      </ToastProvider>
    </QueryClientProvider>
  );
}

export default App;
