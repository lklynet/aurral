import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { parseResponse, type InferResponseType } from "hono/client";
import { useAudioQueueActions } from "../contexts/audioQueueContext";
import { useToast } from "../contexts/ToastContext";
import { useAuth } from "../contexts/AuthContext";
import { useDebouncedValue } from "../hooks/useDebouncedValue";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { libraryRadioClient } from "../utils/api/clients/libraryRadio";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core";
import { normalizeStreamQueueTrack } from "../utils/audioQueue";
import { normalizePlaylistTrackEntry } from "../utils/staticPlaylists";
import CreatePlaylistModal from "../components/CreatePlaylistModal";
import { PlaylistArtworkThumb } from "../components/PlaylistArtworkThumb";
import { DotLoader } from "../components/DotLoader";
import { ArrowLeft, Play, Plus, RefreshCw, Repeat } from "../components/icons";
import RouteLink from "../components/RouteLink";
import StatePanel from "../components/StatePanel";
import TooltipButton from "../components/TooltipButton";
import { TrackList } from "../components/TrackList";
import { useSongMenu, useSongSelectionMenu } from "../components/TrackActions";
import { formatAlbumDuration, formatDuration } from "./library/libraryShared";
import "./Explore.css";
import "./SongBridge.css";

const client = libraryRadioClient.bridge;
type Song = InferResponseType<typeof client.$get, 200>["tracks"][number];

const MIN_LENGTH = 5;
const MAX_LENGTH = 20;
const DEFAULT_LENGTH = 8;

function SongLabel({ song, role }: { song: Song; role?: string }) {
  return (
    <>
      <PlaylistArtworkThumb
        name={song.album}
        artworkUrl={resolveAuthenticatedApiAssetUrl(song.artworkUrl)}
        sizes="40px"
      />
      <span className="bridge-song__text">
        <strong>{song.title}</strong>
        <small>{role ? `${role} · ${song.artist}` : song.artist}</small>
      </span>
    </>
  );
}

function SongPicker({
  title,
  searchLabel,
  other,
  autoFocus,
  onChoose,
  onCancel,
}: {
  title: string;
  searchLabel: string;
  other?: Song;
  autoFocus?: boolean;
  onChoose: (song: Song) => void;
  onCancel?: () => void;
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

  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);

  const songs = results.data?.tracks.filter((song) => song.id !== other?.id) ?? [];
  const pending = input.trim() !== q || results.isLoading;

  function matches() {
    if (pending) return <DotLoader label="Finding songs" />;
    if (results.isError)
      return (
        <StatePanel role="alert" title="Couldn’t load songs" onRetry={() => results.refetch()} />
      );
    if (!songs.length)
      return (
        <StatePanel role="status" title={q ? "No analyzed songs match" : "No analyzed songs yet"} />
      );
    return songs.map((song) => (
      <button
        type="button"
        key={song.id}
        className="btn btn-ghost bridge-song"
        aria-label={`${song.title} by ${song.artist}`}
        onClick={() => onChoose(song)}
      >
        <SongLabel song={song} />
        <span className="bridge-song__time">{formatDuration(song.durationMs)}</span>
      </button>
    ));
  }

  return (
    <div
      className="bridge-picker"
      onKeyDown={(event) => {
        if (event.key === "Escape" && onCancel) {
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="bridge-picker__head">
        <h2>{title}</h2>
        {onCancel && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      <input
        ref={ref}
        className="input input--tall"
        type="search"
        placeholder="Search your Library"
        aria-label={searchLabel}
        value={input}
        maxLength={180}
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && !pending && songs[0])
            onChoose(songs[0]);
        }}
      />
      <div className="bridge-results">{matches()}</div>
    </div>
  );
}

function Endpoint({
  role,
  song,
  editing,
  onChange,
}: {
  role: string;
  song: Song;
  editing: boolean;
  onChange: () => void;
}) {
  return (
    <div className="bridge-endpoint">
      <SongLabel song={song} role={role} />
      <button
        type="button"
        className="btn btn-ghost bridge-change"
        aria-label={`Change ${role.toLowerCase()} song, ${song.title}`}
        aria-expanded={editing}
        onClick={onChange}
      >
        {editing ? "Close" : "Change"}
      </button>
    </div>
  );
}

function LengthControl({
  canChooseLength,
  draftLength,
  tracks,
  pending,
  onDraftChange,
  onCommit,
}: {
  canChooseLength: boolean;
  draftLength: number;
  tracks: Song[];
  pending: boolean;
  onDraftChange: (next: number) => void;
  onCommit: (next: number) => void;
}) {
  const draggingRef = useRef(false);
  const totalDurationMs = tracks.reduce((total, t) => total + (t.durationMs ?? 0), 0);

  if (!canChooseLength) {
    if (!tracks.length) return null;
    return (
      <span className="bridge-toolbar__meta" role="status">
        <strong>{tracks.length} songs</strong> · {formatAlbumDuration(totalDurationMs)}
      </span>
    );
  }

  const showDuration = tracks.length > 0 && draftLength === tracks.length && !pending;
  return (
    <div className="bridge-slider-wrap">
      <span className="bridge-toolbar__meta" role="status">
        <strong>{draftLength} songs</strong>
        {showDuration ? ` · ${formatAlbumDuration(totalDurationMs)}` : null}
      </span>
      <input
        type="range"
        min={MIN_LENGTH}
        max={MAX_LENGTH}
        step={1}
        value={draftLength}
        className="bridge-slider"
        aria-label="Mix length"
        aria-valuetext={`${draftLength} songs`}
        onChange={(event) => onDraftChange(Number(event.target.value))}
        onPointerDown={() => {
          draggingRef.current = true;
        }}
        onPointerUp={(event) => {
          draggingRef.current = false;
          onCommit(Number(event.currentTarget.value));
        }}
        onPointerCancel={(event) => {
          draggingRef.current = false;
          onCommit(Number(event.currentTarget.value));
        }}
        onKeyUp={(event) => {
          if (!draggingRef.current) onCommit(Number(event.currentTarget.value));
        }}
        onBlur={(event) => {
          draggingRef.current = false;
          onCommit(Number(event.currentTarget.value));
        }}
      />
    </div>
  );
}

function BridgeTracks({ tracks, play }: { tracks: Song[]; play: (id: string) => void }) {
  const menu = useSongMenu();
  const selection = useSongSelectionMenu();
  const picks = tracks.map((t) => ({
    key: t.id,
    song: { ...t, artistName: t.artist, trackName: t.title, albumName: t.album },
    queueTrack: normalizeStreamQueueTrack(t),
  }));
  return (
    <TrackList
      label="Bridge mix"
      variant="compact"
      selectionMenu={selection(picks)}
      rows={picks.map(({ key, song, queueTrack }, i) => ({
        key,
        number: i + 1,
        title: song.title,
        subtitle: song.artist,
        time: formatDuration(song.durationMs),
        cover: { src: resolveAuthenticatedApiAssetUrl(song.artworkUrl), label: song.album },
        onPlay: () => play(song.id),
        libraryTrackId: song.libraryTrackId,
        ...menu(song, queueTrack),
      }))}
    />
  );
}

function BridgePickerGrid({
  start,
  end,
  onClearStart,
  onClearEnd,
  onChooseStart,
  onChooseEnd,
}: {
  start?: Song;
  end?: Song;
  onClearStart: () => void;
  onClearEnd: () => void;
  onChooseStart: (song: Song) => void;
  onChooseEnd: (song: Song) => void;
}) {
  return (
    <div className="bridge-pickers">
      {start ? (
        <div className="bridge-picked-col">
          <h2>Start with</h2>
          <Endpoint role="Start" song={start} editing={false} onChange={onClearStart} />
        </div>
      ) : (
        <SongPicker
          title="Start with"
          searchLabel="Search start song"
          other={end}
          autoFocus
          onChoose={onChooseStart}
        />
      )}
      {end ? (
        <div className="bridge-picked-col">
          <h2>End with</h2>
          <Endpoint role="End" song={end} editing={false} onChange={onClearEnd} />
        </div>
      ) : (
        <SongPicker
          title="End with"
          searchLabel="Search end song"
          other={start}
          autoFocus={Boolean(start)}
          onChoose={onChooseEnd}
        />
      )}
    </div>
  );
}

function BridgeResults({
  tracks,
  length,
  pending,
  error,
  onRetry,
  onPlay,
}: {
  tracks: Song[];
  length: number;
  pending: boolean;
  error: boolean;
  onRetry: () => void;
  onPlay: (id: string) => void;
}) {
  if (pending) return <DotLoader label="Building mix" />;
  if (error) return <StatePanel role="alert" title="Couldn’t build this mix" onRetry={onRetry} />;
  if (tracks.length) return <BridgeTracks tracks={tracks} play={onPlay} />;
  return (
    <StatePanel
      role="status"
      title="Not enough matching songs"
      message={
        length > MIN_LENGTH
          ? "Try a shorter mix or change either song."
          : "Change either song to try another mix."
      }
    />
  );
}

function BridgeWorkspace({
  start,
  end,
  editing,
  tracks,
  length,
  draftLength,
  canChooseLength,
  pending,
  error,
  onEdit,
  onSwap,
  onBuild,
  onDraftLength,
  onCommitLength,
  onReroll,
  onPlay,
}: {
  start: Song;
  end: Song;
  editing: "start" | "end" | null;
  tracks: Song[];
  length: number;
  draftLength: number;
  canChooseLength: boolean;
  pending: boolean;
  error: boolean;
  onEdit: (slot: "start" | "end" | null) => void;
  onSwap: () => void;
  onBuild: (a: Song, b: Song, targetLength: number) => void;
  onDraftLength: (next: number) => void;
  onCommitLength: (next: number) => void;
  onReroll: () => void;
  onPlay: (id: string) => void;
}) {
  return (
    <div className="bridge-workspace">
      <div className="bridge-ends">
        <Endpoint
          role="Start"
          song={start}
          editing={editing === "start"}
          onChange={() => onEdit(editing === "start" ? null : "start")}
        />
        <TooltipButton
          className="btn btn-ghost btn-icon-square bridge-swap"
          label="Swap songs"
          onClick={onSwap}
        >
          <Repeat aria-hidden="true" />
        </TooltipButton>
        <Endpoint
          role="End"
          song={end}
          editing={editing === "end"}
          onChange={() => onEdit(editing === "end" ? null : "end")}
        />
      </div>

      {editing && (
        <div className="bridge-inline-picker">
          <SongPicker
            key={editing}
            title={editing === "start" ? "Change start song" : "Change end song"}
            searchLabel={editing === "start" ? "Search start song" : "Search end song"}
            other={editing === "start" ? end : start}
            autoFocus
            onChoose={(song) =>
              editing === "start"
                ? onBuild(song, end, draftLength)
                : onBuild(start, song, draftLength)
            }
            onCancel={() => onEdit(null)}
          />
        </div>
      )}

      <div className="bridge-toolbar">
        <LengthControl
          canChooseLength={canChooseLength}
          draftLength={draftLength}
          tracks={tracks}
          pending={pending}
          onDraftChange={onDraftLength}
          onCommit={onCommitLength}
        />
        {tracks.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={pending}
            onClick={onReroll}
          >
            <RefreshCw aria-hidden="true" />
            Try another mix
          </button>
        )}
      </div>

      <div className="bridge-tracks">
        <BridgeResults
          tracks={tracks}
          length={length}
          pending={pending}
          error={error}
          onRetry={() => onBuild(start, end, length)}
          onPlay={onPlay}
        />
      </div>
    </div>
  );
}

function BridgeHeaderActions({
  ready,
  canChooseLength,
  canSave,
  draftLength,
  tracks,
  pending,
  onPlay,
  onSave,
  onDraftLength,
  onCommitLength,
}: {
  ready: boolean;
  canChooseLength: boolean;
  canSave: boolean;
  draftLength: number;
  tracks: Song[];
  pending: boolean;
  onPlay: () => void;
  onSave: () => void;
  onDraftLength: (next: number) => void;
  onCommitLength: (next: number) => void;
}) {
  if (ready && tracks.length > 0) {
    return (
      <div className="bridge-page__actions">
        <button className="btn btn-primary bridge-play-btn" type="button" onClick={onPlay}>
          <Play aria-hidden="true" />
          Play mix
        </button>
        {canSave && (
          <button className="btn btn-secondary" type="button" onClick={onSave}>
            <Plus aria-hidden="true" />
            Save as playlist
          </button>
        )}
      </div>
    );
  }
  if (!ready && canChooseLength) {
    return (
      <div className="bridge-page__length">
        <LengthControl
          canChooseLength
          draftLength={draftLength}
          tracks={tracks}
          pending={pending}
          onDraftChange={onDraftLength}
          onCommit={onCommitLength}
        />
      </div>
    );
  }
  return null;
}

export default function SongBridge() {
  useDocumentTitle("Bridge two songs");
  const { showInfo } = useToast();
  const { hasPermission, hasFeature } = useAuth();
  const { playQueue } = useAudioQueueActions();
  const canBridge = hasFeature("songBridge");
  const canChooseLength = hasFeature("songBridgeLength");
  const initialLength = canChooseLength ? DEFAULT_LENGTH : MIN_LENGTH;
  const [start, setStart] = useState<Song>();
  const [end, setEnd] = useState<Song>();
  const [editing, setEditing] = useState<"start" | "end" | null>(null);
  const [length, setLength] = useState(initialLength);
  const [draftLength, setDraftLength] = useState(initialLength);
  const [tracks, setTracks] = useState<Song[]>([]);
  const [saving, setSaving] = useState(false);
  const requestRef = useRef(0);

  const mix = useMutation({
    mutationFn: ({
      from,
      to,
      avoid,
      targetLength,
    }: {
      from: number;
      to: number;
      avoid: number[];
      targetLength: number;
    }) =>
      parseResponse(
        client.$post({
          json: canChooseLength ? { from, to, avoid, length: targetLength } : { from, to, avoid },
        }),
      ),
    retry: false,
  });

  function build(a: Song, b: Song, targetLength: number, avoid: number[] = []) {
    const requestId = ++requestRef.current;
    setStart(a);
    setEnd(b);
    setLength(targetLength);
    setDraftLength(targetLength);
    setEditing(null);
    mix.mutate(
      { from: a.libraryTrackId, to: b.libraryTrackId, avoid, targetLength },
      {
        onSuccess: ({ tracks: next }) => {
          if (requestRef.current !== requestId) return;
          setTracks(next);
          if (
            avoid.length &&
            next.length === avoid.length + 2 &&
            avoid.every((id, i) => next[i + 1]?.libraryTrackId === id)
          ) {
            showInfo("Couldn’t find a different mix for these songs");
          }
        },
      },
    );
  }

  function commitLength(next: number) {
    setDraftLength(next);
    if (next === length) return;
    setLength(next);
    if (start && end) build(start, end, next);
  }

  if (!canBridge) {
    return (
      <div className="discover-home bridge-page">
        <header className="explore-heading">
          <RouteLink className="section-show-all" to="/">
            <ArrowLeft aria-hidden="true" />
            For you
          </RouteLink>
          <h1 className="page-title">Bridge two songs</h1>
        </header>
        <StatePanel
          role="status"
          title="Bridge two songs isn’t available"
          message="This server doesn’t support song bridges."
        >
          <RouteLink className="btn btn-secondary" to="/">
            Back to For you
          </RouteLink>
        </StatePanel>
      </div>
    );
  }

  const name = start && end ? `${start.title} to ${end.title}` : "Bridge two songs";

  function play(startTrackId?: string) {
    if (!tracks.length) return;
    playQueue(tracks.map(normalizeStreamQueueTrack), {
      source: { type: "song-bridge", id: tracks.map((t) => t.id).join(","), label: name },
      startTrackId,
    });
  }

  return (
    <div className="discover-home bridge-page">
      <header className="explore-heading bridge-page__header">
        <div className="bridge-page__title">
          <RouteLink className="section-show-all" to="/">
            <ArrowLeft aria-hidden="true" />
            For you
          </RouteLink>
          <h1 className="page-title">Bridge two songs</h1>
        </div>
        <BridgeHeaderActions
          ready={Boolean(start && end)}
          canChooseLength={canChooseLength}
          canSave={hasPermission("accessPlaylists")}
          draftLength={draftLength}
          tracks={tracks}
          pending={mix.isPending}
          onPlay={() => play()}
          onSave={() => setSaving(true)}
          onDraftLength={setDraftLength}
          onCommitLength={commitLength}
        />
      </header>

      {start && end ? (
        <BridgeWorkspace
          start={start}
          end={end}
          editing={editing}
          tracks={tracks}
          length={length}
          draftLength={draftLength}
          canChooseLength={canChooseLength}
          pending={mix.isPending}
          error={mix.isError}
          onEdit={setEditing}
          onSwap={() => build(end, start, draftLength)}
          onBuild={build}
          onDraftLength={setDraftLength}
          onCommitLength={commitLength}
          onReroll={() =>
            build(
              start,
              end,
              length,
              tracks.slice(1, -1).map((song) => song.libraryTrackId),
            )
          }
          onPlay={play}
        />
      ) : (
        <BridgePickerGrid
          start={start}
          end={end}
          onClearStart={() => setStart(undefined)}
          onClearEnd={() => setEnd(undefined)}
          onChooseStart={(song) => (end ? build(song, end, draftLength) : setStart(song))}
          onChooseEnd={(song) => (start ? build(start, song, draftLength) : setEnd(song))}
        />
      )}

      {saving && (
        <CreatePlaylistModal
          defaultName={name.slice(0, 200)}
          tracks={tracks.map(normalizePlaylistTrackEntry).filter((t) => t !== null)}
          onClose={() => setSaving(false)}
        />
      )}
    </div>
  );
}
