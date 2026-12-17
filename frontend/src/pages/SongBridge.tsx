import { useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import { useAuth } from "../contexts/AuthContext";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { libraryRadioClient } from "../utils/api/clients/libraryRadio";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { normalizeStreamQueueTrack } from "../utils/audioQueue";
import { normalizePlaylistTrackEntry } from "../utils/staticPlaylists";
import { ModalShell } from "../components/PlaylistModals";
import CreatePlaylistModal from "../components/CreatePlaylistModal";
import { PlaylistArtworkThumb } from "../components/PlaylistArtworkThumb";
import { DotLoader } from "../components/DotLoader";
import { Play, RefreshCw, Repeat } from "../components/icons";
import StatePanel from "../components/StatePanel";
import TooltipButton from "../components/TooltipButton";
import { TrackList } from "../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../components/TrackActions";
import { formatAlbumDuration, formatDuration } from "./library/libraryShared";
import "./SongBridge.css";

const client = libraryRadioClient.bridge;
type Song = InferResponseType<typeof client.$get, 200>["tracks"][number];

function songLabel(song: Song) {
  return (
    <>
      <PlaylistArtworkThumb
        name={song.album}
        artworkUrl={resolveAuthenticatedApiAssetUrl(song.artworkUrl)}
        sizes="48px"
      />
      <span className="bridge-song__text">
        <strong>{song.title}</strong>
        <small>{song.artist}</small>
      </span>
    </>
  );
}

function SongSearch({
  title,
  other,
  onChoose,
  onCancel,
}: {
  title: string;
  other?: Song;
  onChoose: (song: Song) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  const q = useDebouncedValue(input.trim(), 200);
  const results = useQuery({
    queryKey: ["bridge-songs", q],
    queryFn: ({ signal }) => parseResponse(client.$get({ query: { q } }, { init: { signal } })),
    gcTime: 0,
    retry: false,
  });
  const songs = results.data?.tracks.filter((song) => song.id !== other?.id) ?? [];
  const pending = input.trim() !== q || results.isLoading;
  function matches() {
    if (pending) return <DotLoader label="Finding songs" />;
    if (results.isError)
      return (
        <StatePanel role="alert" title="Couldn’t load songs" onRetry={() => results.refetch()} />
      );
    if (!songs.length) return <StatePanel role="status" title="No analyzed songs match" />;
    return songs.map((song) => (
      <button
        type="button"
        key={song.id}
        className="btn btn-ghost bridge-song"
        aria-label={`${song.title} by ${song.artist}`}
        onClick={() => onChoose(song)}
      >
        {songLabel(song)}
      </button>
    ));
  }
  return (
    <ModalShell
      open
      title={title}
      initialFocusRef={ref}
      onClose={onCancel}
      className="bridge-search"
    >
      <input
        ref={ref}
        className="input input--tall"
        type="search"
        placeholder="Search your Library"
        aria-label="Search your Library"
        value={input}
        maxLength={180}
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && !pending && songs[0])
            onChoose(songs[0]);
        }}
      />
      <div className="bridge-results">{matches()}</div>
    </ModalShell>
  );
}

function Endpoint({ title, song, change }: { title: string; song: Song; change: () => void }) {
  return (
    <div>
      <h4>{title}</h4>
      <div className="bridge-song">
        {songLabel(song)}
        <button
          type="button"
          className="btn btn-ghost bridge-change"
          aria-label={`Change ${song.title}`}
          onClick={change}
        >
          Change
        </button>
      </div>
    </div>
  );
}

function BridgeTracks({ tracks, play }: { tracks: Song[]; play: (id: string) => void }) {
  const menu = useSongMenu();
  const selection = useSongSelectionMenu();
  const picks = tracks.slice(1, -1).map((t) => ({
    key: t.id,
    song: { ...t, artistName: t.artist, trackName: t.title, albumName: t.album },
    queueTrack: normalizeStreamQueueTrack(t),
  }));
  return (
    <>
      <TrackList
        label="In between"
        variant="compact"
        selectionMenu={selection(picks)}
        rows={picks.map(({ key, song, queueTrack }, i) => ({
          key,
          number: i + 2,
          title: song.title,
          subtitle: song.artist,
          time: formatDuration(song.durationMs),
          cover: { src: resolveAuthenticatedApiAssetUrl(song.artworkUrl), label: song.album },
          onPlay: () => play(song.id),
          libraryTrackId: song.libraryTrackId,
          ...menu(song, queueTrack),
        }))}
      />
      <small role="status">
        {tracks.length} songs ·{" "}
        {formatAlbumDuration(tracks.reduce((total, t) => total + (t.durationMs ?? 0), 0))}
      </small>
    </>
  );
}

export default function SongBridge({ onClose }: { onClose: () => void }) {
  const { showInfo } = useToast();
  const { hasPermission } = useAuth();
  const { playQueue } = useAudioQueueActions();
  const [start, setStart] = useState<Song>();
  const [end, setEnd] = useState<Song>();
  const [editing, setEditing] = useState<"start" | "end" | null>("start");
  const [saving, setSaving] = useState(false);
  const mix = useMutation({
    mutationFn: ({ from, to, avoid }: { from: number; to: number; avoid: number[] }) =>
      parseResponse(client.$post({ json: { from, to, avoid } })),
    retry: false,
  });
  const tracks = mix.data?.tracks ?? [];
  function build(a: Song, b: Song, avoid: number[] = []) {
    setStart(a);
    setEnd(b);
    setEditing(null);
    mix.mutate(
      { from: a.libraryTrackId, to: b.libraryTrackId, avoid },
      {
        onSuccess: ({ tracks }) => {
          if (
            avoid.length &&
            tracks.length &&
            avoid.every((id, i) => tracks[i + 1]?.libraryTrackId === id)
          )
            showInfo("Couldn’t find a different mix for these songs");
        },
      },
    );
  }
  function choose(song: Song) {
    if (editing === "start" && end) build(song, end);
    else if (editing === "end" && start) build(start, song);
    else {
      setStart(song);
      setEditing("end");
    }
  }
  function picker() {
    const first = editing === "start";
    return (
      <SongSearch
        key={editing}
        title={first ? "Start with" : "End with"}
        other={first ? end : start}
        onChoose={choose}
        onCancel={start && end ? () => setEditing(null) : onClose}
      />
    );
  }

  if (editing || !start || !end) return picker();
  const name = `${start.title} to ${end.title}`;
  function play(startTrackId?: string) {
    if (
      playQueue(tracks.map(normalizeStreamQueueTrack), {
        source: { type: "song-bridge", id: tracks.map((t) => t.id).join(","), label: name },
        startTrackId,
      })
    )
      onClose();
  }
  function preview() {
    if (mix.isPending) return <DotLoader label="Finding songs" />;
    if (mix.isError)
      return <StatePanel role="alert" title="Couldn’t build this mix" onRetry={retry} />;
    if (tracks.length) return <BridgeTracks tracks={tracks} play={play} />;
    return (
      <StatePanel
        role="status"
        title="Not enough matching songs"
        message="Change either song to try another mix."
      />
    );
  }
  const retry = () =>
    build(
      start,
      end,
      tracks.slice(1, -1).map((song) => song.libraryTrackId),
    );
  return (
    <>
      <ModalShell
        open
        title="Bridge two songs"
        className="song-bridge"
        onClose={onClose}
        footer={
          tracks.length > 0 && (
            <>
              <button className="btn btn-primary" type="button" onClick={() => play()}>
                <Play aria-hidden="true" />
                Play mix
              </button>
              {hasPermission("accessPlaylists") && (
                <button className="btn btn-ghost" type="button" onClick={() => setSaving(true)}>
                  Save as playlist
                </button>
              )}
            </>
          )
        }
      >
        <div className="bridge-ends">
          <Endpoint title="Start with" song={start} change={() => setEditing("start")} />
          <TooltipButton
            className="btn btn-ghost btn-icon-square"
            label="Swap songs"
            onClick={() => build(end, start)}
          >
            <Repeat aria-hidden="true" />
          </TooltipButton>
          <Endpoint title="End with" song={end} change={() => setEditing("end")} />
        </div>
        <div className="bridge-middle">
          <div className="bridge-heading">
            <h4>In between</h4>
            {!!tracks.length && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={retry}>
                <RefreshCw aria-hidden="true" />
                Try again
              </button>
            )}
          </div>
          {preview()}
        </div>
      </ModalShell>
      {saving && (
        <CreatePlaylistModal
          defaultName={name.slice(0, 200)}
          tracks={tracks.map(normalizePlaylistTrackEntry).filter((t) => t !== null)}
          onClose={() => setSaving(false)}
          onCreated={onClose}
        />
      )}
    </>
  );
}
