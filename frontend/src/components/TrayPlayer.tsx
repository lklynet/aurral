import {
  useContext,
  useEffect,
  useRef,
  useState,
  useEffectEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import type { AurralDesktop } from "../../../lib/desktop.ts";
import { versionLabel } from "../../../lib/release-version.ts";
import { useAudioConnect, useAudioQueue } from "../contexts/audioQueueContext";
import { ActiveToasts, useToast } from "../contexts/ToastContext";
import { useCollectionTint } from "../hooks/useCollectionTint";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useDesktopUpdate } from "../hooks/useDesktopUpdate";
import { usePlayerFavorite } from "../hooks/useTrackFavorites";
import ActivityPanel from "../pages/activity/ActivityPanel";
import { librarySearchQuery, LIBRARY_SEARCH_LIMIT } from "../utils/api/endpoints/search";
import { playbackSubtitle, type QueueTrack } from "../utils/audioQueue";
import type { SearchItem } from "../utils/searchNavigation";
import { DesktopUpdateButton } from "./DesktopUpdateButton";
import { FavoriteButton } from "./FavoriteButton";
import { NowPlayingSheetControls, PlayerArtwork, PlayerVolumeControl } from "./GlobalPlayerBar";
import { Bell, ExternalLink, ListMusic, Music, Play, Search, X } from "./icons";
import { PlayerSeek } from "./PlayerProgress";
import { songQueueTrack } from "./SearchSongList";
import StatePanel from "./StatePanel";
import { TooltipWindow } from "./Tooltip";
import TooltipButton from "./TooltipButton";
import "./TrayPlayer.css";

function Cover({ track, small = false }: { track: QueueTrack; small?: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <PlayerArtwork
      className="tray-cover"
      src={track.artwork}
      failedArtwork={failed}
      sizes={small ? "40px" : "88px"}
      onError={setFailed}
    />
  );
}

function TrackRow({
  track,
  selected,
  play,
}: {
  track: QueueTrack;
  selected?: boolean;
  play: () => void;
}) {
  return (
    <button
      type="button"
      className="tray-song"
      aria-label={`Play ${track.title} by ${track.artist}`}
      aria-current={selected}
      onClick={play}
    >
      <Cover track={track} small />
      <span className="tray-meta">
        <strong>{track.title}</strong>
        <span>{playbackSubtitle(track, track.artist, track.album)}</span>
      </span>
      <Play aria-hidden="true" />
    </button>
  );
}

function Player() {
  const audio = useAudioQueue();
  const { currentTrack: track, playbackError, upcoming } = audio;
  const { controlledDevice } = useAudioConnect();
  const favorite = usePlayerFavorite(track);
  const [queue, setQueue] = useState(false);
  if (!track)
    return (
      <StatePanel
        icon={<Music />}
        title="Nothing playing"
        message="Search your Library to play a song."
      />
    );
  return (
    <>
      <div className="tray-track">
        <Cover track={track} />
        <div className="tray-meta">
          <strong>{track.title}</strong>
          <span>{playbackSubtitle(track, track.artist)}</span>
          {track.album && <span>{track.album}</span>}
        </div>
        {favorite && <FavoriteButton {...favorite} label={track.title || "song"} />}
      </div>
      {controlledDevice && (
        <div className="now-playing__remote">Controlling {controlledDevice.name}</div>
      )}
      {playbackError && (
        <div className="tray-error" role="alert">
          {playbackError}
        </div>
      )}
      <PlayerSeek variant="sheet" />
      <NowPlayingSheetControls
        isPlaying={audio.isPlaying}
        isStarting={audio.isStarting}
        isLoading={audio.isLoading}
        repeatMode={audio.repeatMode}
        onPlayPrevious={audio.playPrevious}
        onTogglePlayPause={audio.togglePlayPause}
        onPlayNext={audio.playNext}
        onToggleRepeat={audio.toggleRepeat}
      />
      <div className="now-playing__volume">
        <PlayerVolumeControl />
        <TooltipButton
          className="btn btn-ghost btn-icon"
          label="Up next"
          aria-expanded={queue}
          onClick={() => setQueue(!queue)}
        >
          <ListMusic />
        </TooltipButton>
      </div>
      {queue && (
        <section className="tray-list" aria-label="Up next">
          {upcoming.length === 0 && <StatePanel title="Nothing up next" />}
          {upcoming.slice(0, 5).map(({ track: next, index }) => (
            <TrackRow key={next.entryId} track={next} play={() => audio.skipTo(index)} />
          ))}
        </section>
      )}
    </>
  );
}

function Notifications({ close, showApp }: { close: () => void; showApp: () => void }) {
  const toasts = useContext(ActiveToasts);
  const { removeToast } = useToast();
  return (
    <div
      className="tray-notifications"
      onClick={(event) => {
        if (
          event.nativeEvent
            .composedPath()
            .some((node) => "nodeName" in node && node.nodeName === "A")
        )
          showApp();
      }}
    >
      {toasts.map(({ id, title, message, action }) => (
        <div key={id} className="tray-alert">
          <div>
            {title && <strong>{title}</strong>}
            {message}
          </div>
          {action && (
            <button
              className="btn btn-secondary btn-xs"
              type="button"
              onClick={() => {
                action.onClick();
                removeToast(id);
                showApp();
              }}
            >
              {action.label}
            </button>
          )}
          <TooltipButton
            className="btn btn-ghost btn-icon"
            label="Dismiss notification"
            onClick={() => removeToast(id)}
          >
            <X />
          </TooltipButton>
        </div>
      ))}
      <ActivityPanel close={close} />
    </div>
  );
}

function Footer({ bridge }: { bridge: AurralDesktop }) {
  const app = useDesktopUpdate();
  const [running, setRunning] = useState(false);
  const [channel, setChannel] = useState<"stable" | "nightly">("stable");
  useEffect(() => {
    const stop = bridge.on("server:changed", (state) =>
      setRunning(state.status === "running" || state.status === "starting"),
    );
    void bridge
      .invoke("server:state")
      .then((state) => setRunning(state.status === "running" || state.status === "starting"));
    void bridge.invoke("settings:get").then((settings) => setChannel(settings.updateChannel));
    return stop;
  }, [bridge]);
  return (
    <footer>
      {app && (
        <DesktopUpdateButton
          bridge={bridge}
          update={app.update}
          channel={channel}
          availableLabel={(version) => `Download ${versionLabel(version)}`}
          restartWhenReady={false}
        />
      )}
      <button
        className="btn btn-ghost btn-sm"
        type="button"
        onClick={() => bridge.send("tray:quit")}
      >
        {running ? "Quit and stop server" : "Quit Aurral"}
      </button>
    </footer>
  );
}

export function traySongs(tracks: SearchItem[] = []) {
  return tracks
    .filter((song) => song.streamPath)
    .slice(0, 5)
    .map(songQueueTrack)
    .filter((track) => track !== null);
}

function Menu({
  bridge,
  popup,
  needsReview,
}: {
  bridge: AurralDesktop;
  popup: Window;
  needsReview: boolean;
}) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const [notifications, setNotifications] = useState(false);
  const toasts = useContext(ActiveToasts);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const { playTrack, currentTrack } = useAudioQueue();
  const tint = useCollectionTint(currentTrack?.artwork);
  const term = query.trim();
  const settled = useDebouncedValue(term, 100);
  const searching = term.length >= 2;
  const search = useQuery({
    ...librarySearchQuery(term, LIBRARY_SEARCH_LIMIT),
    enabled: searching && term === settled,
    retry: false,
  });
  const songs = traySongs(search.data?.tracks);
  const showApp = () => bridge.send("tray:showApp");
  const play = (track: QueueTrack) => {
    if (playTrack(track)) {
      setQuery("");
      input.current?.focus();
    }
  };

  useEffect(() => {
    // Observe in the visible window so sizing still runs when the opener is hidden.
    const view = popup.document.defaultView;
    if (!view) return;
    const observer = new view.ResizeObserver(() => {
      if (root.current) bridge.send("tray:resize", root.current.offsetHeight);
    });
    if (root.current) observer.observe(root.current);
    input.current?.focus();
    return () => observer.disconnect();
  }, [bridge, popup]);

  const escape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    if (notifications) setNotifications(false);
    else if (query) setQuery("");
    else return popup.close();
    input.current?.focus();
  });
  useEffect(() => {
    popup.addEventListener("keydown", escape);
    return () => popup.removeEventListener("keydown", escape);
  }, [popup]);

  function onKeyDown(event: ReactKeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.target !== input.current || !songs.length) return;
    if (event.key === "Enter" && songs[selected]) play(songs[selected]);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setSelected((selected + (event.key === "ArrowDown" ? 1 : -1) + songs.length) % songs.length);
    }
  }

  function results() {
    if (search.isError)
      return <StatePanel role="alert" title="Couldn’t load songs" onRetry={search.refetch} />;
    if (search.isPending)
      return <div role="status" aria-label="Searching Library" className="tray-loading" />;
    if (!songs.length) return <StatePanel role="status" title="No songs found" />;
    return songs.map((track, index) => (
      <TrackRow
        key={track.id}
        track={track}
        selected={index === selected}
        play={() => play(track)}
      />
    ));
  }

  return (
    <div
      className="tray-player"
      ref={root}
      onKeyDown={onKeyDown}
      style={{ "--tray-tint": tint ?? undefined }}
    >
      <header>
        <label className="tray-search">
          <Search aria-hidden="true" />
          <input
            type="search"
            ref={input}
            aria-label="Search Library"
            placeholder="Search Library"
            value={query}
            onFocus={() => setNotifications(false)}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
          />
        </label>
        <TooltipButton
          className="btn btn-ghost btn-icon tray-bell"
          label="Notifications"
          aria-expanded={notifications}
          onClick={() => setNotifications(!notifications)}
        >
          <Bell />
          {(needsReview || !!toasts.length) && <span className="app-activity-link__alert" />}
        </TooltipButton>
        <TooltipButton className="btn btn-ghost btn-icon" label="Open Aurral" onClick={showApp}>
          <ExternalLink />
        </TooltipButton>
      </header>
      {notifications && <Notifications close={() => setNotifications(false)} showApp={showApp} />}
      {!notifications && searching && (
        <section className="tray-list" aria-label="Library songs">
          {results()}
        </section>
      )}
      {!notifications && !searching && <Player />}
      <Footer bridge={bridge} />
    </div>
  );
}

export default function TrayPlayer({
  bridge,
  needsReview,
}: {
  bridge: AurralDesktop;
  needsReview: boolean;
}) {
  const [popup, setPopup] = useState<Window | null>(null);
  useEffect(() => {
    const stop = bridge.on("tray:open", (frame) => {
      const child = window.open("about:blank", frame);
      if (!child) return bridge.send("tray:showApp");
      const doc = child.document;
      doc.title = "Aurral";
      doc.documentElement.lang = document.documentElement.lang;
      const syncTheme = () => {
        doc.documentElement.style.cssText = document.documentElement.style.cssText;
        doc.documentElement.dataset.theme = document.documentElement.dataset.theme;
      };
      syncTheme();
      const theme = new MutationObserver(syncTheme);
      theme.observe(document.documentElement, { attributeFilter: ["style", "data-theme"] });
      for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
        doc.head.append(sheet.cloneNode(true));
      }
      child.addEventListener(
        "pagehide",
        () => {
          theme.disconnect();
          setPopup((current) => (current === child ? null : current));
        },
        { once: true },
      );
      setPopup(child);
    });
    bridge.send("tray:ready", true);
    return () => {
      stop();
      bridge.send("tray:ready", false);
    };
  }, [bridge]);

  return popup && !popup.closed
    ? createPortal(
        <TooltipWindow value={popup}>
          <Menu bridge={bridge} needsReview={needsReview} popup={popup} />
        </TooltipWindow>,
        popup.document.body,
      )
    : null;
}
