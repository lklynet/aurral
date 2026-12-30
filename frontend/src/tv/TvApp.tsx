import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, useEffect, useEffectEvent, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/archivo";
import "../index.css";
import { ConfirmModal } from "../components/ConfirmModal.tsx";
import { DotLoader } from "../components/DotLoader.tsx";
import FullscreenPlayer from "../components/FullscreenPlayer.tsx";
import { AudioQueueProvider } from "../contexts/AudioQueueProvider.tsx";
import { useAudioConnect, useAudioQueue } from "../contexts/audioQueueContext.ts";
import { AuthProvider, useAuth } from "../contexts/AuthContext.tsx";
import { AurralAccountProvider } from "../contexts/AurralAccountContext.tsx";
import { LoungeProvider } from "../contexts/LoungeContext.tsx";
import { ToastProvider } from "../contexts/ToastContext.tsx";
import { useSiteLogo } from "../hooks/useSiteLogo.ts";
import { useWebSocketStatus } from "../hooks/useWebSocket.ts";
import Login from "../pages/Login.tsx";
import { queryClient } from "../queryClient.ts";
import { startErrorReporting } from "../utils/errorReporting.ts";
import { QUEUE_STORAGE_KEY } from "../utils/queueStorage.ts";
import { activeServer, hostOf } from "../utils/server.ts";

const openPlayerSettings = () =>
  document.querySelector<HTMLElement>(".fullscreen-player__corner button")?.click();

/** The remote drives the player directly, so no button on it needs focus. */
function useRemote(enabled: boolean) {
  const { togglePlayPause, playNext, playPrevious } = useAudioQueue();
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (document.querySelector("[role='menu']")) return;
    const actions = new Map([
      ["Enter", togglePlayPause],
      ["ArrowLeft", playPrevious],
      ["ArrowRight", playNext],
      ["ArrowUp", openPlayerSettings],
      ["ArrowDown", openPlayerSettings],
    ]);
    const action = actions.get(event.key);
    if (!action) return;
    event.preventDefault();
    if (!event.repeat) action();
  });
  useEffect(() => {
    if (!enabled) return undefined;
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
}

function SignOut() {
  const { logout } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={() => setConfirming(true)}>
        Sign out
      </button>
      <ConfirmModal
        open={confirming}
        title="Sign out of this TV?"
        body="You'll need to sign in again to play music here."
        confirmLabel="Sign out"
        busyLabel="Signing out…"
        busy={busy}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setBusy(true);
          void logout();
        }}
      />
    </>
  );
}

function Ready({ onOpenPlayer }: { onOpenPlayer: (() => void) | null }) {
  const { selfName, rosterReady } = useAudioConnect();
  const connected = useWebSocketStatus() && rosterReady;
  const { user } = useAuth();
  const logo = useSiteLogo();
  const playerButton = useRef<HTMLButtonElement>(null);
  const server = activeServer ? activeServer.name || hostOf(activeServer.address) : "";
  const canOpenPlayer = onOpenPlayer !== null;
  useEffect(() => {
    if (canOpenPlayer) playerButton.current?.focus();
  }, [canOpenPlayer]);
  return (
    <div className="tv-ready">
      <img src={logo.src} alt="Aurral" className={`tv-ready__logo${logo.className}`} />
      <h1 className="page-title">{connected ? `${selfName} is ready` : "Connecting…"}</h1>
      <p className="tv-ready__help">
        {connected
          ? `Play something in Aurral on your phone or computer. Then open Devices in the player and choose ${selfName}.`
          : `Looking for ${server}. Check that your server is on.`}
      </p>
      <div className="tv-ready__actions">
        {onOpenPlayer ? (
          <button
            ref={playerButton}
            type="button"
            className="btn btn-primary"
            onClick={onOpenPlayer}
          >
            Now playing
          </button>
        ) : null}
        <SignOut />
      </div>
      <p className="tv-ready__account">
        Signed in to {server} as {user?.username}
      </p>
    </div>
  );
}

function Receiver() {
  const { currentTrack, isPlaying } = useAudioQueue();
  const [playerOpen, setPlayerOpen] = useState(true);
  const [wasPlaying, setWasPlaying] = useState(isPlaying);
  if (wasPlaying !== isPlaying) {
    setWasPlaying(isPlaying);
    if (isPlaying) setPlayerOpen(true);
  }
  const showPlayer = currentTrack !== null && playerOpen;
  useRemote(showPlayer);
  return (
    <>
      <Ready onOpenPlayer={currentTrack && !playerOpen ? () => setPlayerOpen(true) : null} />
      {showPlayer ? (
        <FullscreenPlayer track={currentTrack} onClose={() => setPlayerOpen(false)} />
      ) : null}
    </>
  );
}

function TvScreen() {
  const { isLoading, isAuthenticated } = useAuth();
  if (isLoading) {
    return (
      <div className="app-loading app-loading--screen">
        <DotLoader size="2xl" />
      </div>
    );
  }
  return (
    <AurralAccountProvider>{isAuthenticated ? <Receiver /> : <Login />}</AurralAccountProvider>
  );
}

/** Track titles are links, which need a router even though there is nowhere to go. */
const router = createMemoryRouter([{ path: "*", element: <TvScreen /> }]);

export function mountTv() {
  startErrorReporting();
  // Last night's queue would hide the TV behind "Paused" on the phone that wants to use it.
  localStorage.removeItem(QUEUE_STORAGE_KEY);
  const root = document.getElementById("root");
  if (!root) throw new Error("Missing #root element");
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <AuthProvider>
            <AudioQueueProvider>
              <LoungeProvider>
                <RouterProvider router={router} />
              </LoungeProvider>
            </AudioQueueProvider>
          </AuthProvider>
        </ToastProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}
