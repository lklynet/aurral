import "./LoungeControls.css";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { LoungeGuestSearchResult } from "../../../lib/lounge.ts";
import { useLounge } from "../contexts/LoungeContext.tsx";
import { useToast } from "../contexts/ToastContext.tsx";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import ArtworkImage from "./ArtworkImage.tsx";
import { AlertCircle, ArrowDown, ArrowUp, Copy, Music, Plus, RefreshCw, X } from "./icons.tsx";
import PillToggle from "./PillToggle.tsx";
import TooltipButton from "./TooltipButton.tsx";

const colorDotClass = (slot: number, isHost: boolean) =>
  isHost
    ? "lounge-dot lounge-dot--host"
    : `lounge-dot lounge-dot--${Math.max(1, Math.min(6, slot))}`;

function formatDuration(ms: number | null) {
  if (!ms || ms <= 0) return "";
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function resolveTunnelState(
  role: ReturnType<typeof useLounge>["role"],
  lounge: ReturnType<typeof useLounge>["lounge"],
) {
  const state = lounge?.tunnelState ?? "off";
  const local = state === "local";
  const pending = role === "host" && (state === "starting" || state === "off");
  const unreachable = role === "host" && state === "unreachable";
  const ready = (state === "online" || local) && Boolean(lounge?.inviteUrl);
  let note =
    "Listeners on this server can join from Friends. Guest links need Connect or cloudflared.";
  if (local) note = "Preparing invite link...";
  if (pending) note = "Setting up your guest link. This can take a few minutes.";
  else if (unreachable) {
    note =
      "Listeners on this server can join from Friends. External invite is temporarily unreachable.";
  }
  return { ready, note };
}

function formatLoungeCount(count: number, isListening: boolean) {
  return `${count} ${isListening ? "listening" : "in room"}`;
}

export function LoungeFriendsBanner({ onJoined }: { onJoined?: () => void }) {
  const { lounges, lounge, busy, joinLounge } = useLounge();

  const joinable = lounges.filter((item) => item.id !== lounge?.id);
  if (!joinable.length) return null;

  return (
    <div className="lounge-friends-list" aria-label="Live Lounges">
      {joinable.map((item) => (
        <div key={item.id} className="lounge-friends-row">
          <div className="lounge-friends-row__copy">
            <span className="lounge-dot lounge-dot--host" aria-hidden="true" />
            <div className="lounge-friends-row__text">
              <div className="lounge-friends-row__title">{item.hostName}&apos;s Lounge</div>
              <div className="lounge-friends-row__meta">
                {item.currentTrack
                  ? `${item.currentTrack.title} · ${formatLoungeCount(item.listenerCount, item.isPlaying)}`
                  : formatLoungeCount(item.listenerCount, false)}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            disabled={busy}
            onClick={async () => {
              const ok = await joinLounge(item.id);
              if (ok) onJoined?.();
            }}
          >
            Join
          </button>
        </div>
      ))}
    </div>
  );
}

type QueueRowState = "idle" | "pending" | "queued" | "error";

function queueActionText(state: QueueRowState) {
  if (state === "pending") return "Adding...";
  if (state === "queued") return "Queued";
  if (state === "error") return "Retry";
  return "Queue";
}

function ListenerSearchResults({
  results,
  rowStates,
  onQueue,
}: {
  results: LoungeGuestSearchResult[];
  rowStates: ReadonlyMap<string, QueueRowState>;
  onQueue: (item: LoungeGuestSearchResult, key: string) => void;
}) {
  return (
    <ul className="lounge-search__results">
      {results.map((item) => {
        const key = `${item.albumId}:${item.trackId}`;
        const rowState = rowStates.get(key) ?? "idle";
        return (
          <li key={key} className="lounge-search__row">
            <div className="lounge-search__meta">
              <span className="lounge-search__title">{item.title}</span>
              <span className="lounge-search__sub">
                {item.artist} · {item.album}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              disabled={rowState === "pending" || rowState === "queued"}
              onClick={() => onQueue(item, key)}
            >
              {rowState === "idle" ? <Plus className="artist-icon-xs" aria-hidden="true" /> : null}
              {queueActionText(rowState)}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ListenerSearchBox({ loungeId }: { loungeId: string }) {
  const { searchLibrary, enqueueTrack } = useLounge();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<LoungeGuestSearchResult[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [rowStates, setRowStates] = useState<Map<string, QueueRowState>>(new Map());
  const searchSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      searchSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [loungeId],
  );

  const runSearch = useCallback(
    async (term: string) => {
      if (!term) return;
      const seq = ++searchSeqRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setStatus("loading");
      try {
        const matches = await searchLibrary(term, controller.signal);
        if (seq !== searchSeqRef.current) return;
        setResults(matches);
        setRowStates(new Map());
        setStatus("done");
      } catch (error) {
        if (
          seq !== searchSeqRef.current ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        setResults([]);
        setStatus("error");
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [searchLibrary],
  );

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      searchSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      return undefined;
    }
    const timer = window.setTimeout(() => void runSearch(trimmed), 220);
    return () => window.clearTimeout(timer);
  }, [query, runSearch]);

  const setRowState = (key: string, next: QueueRowState) => {
    setRowStates((prev) => new Map(prev).set(key, next));
  };

  const handleQueue = async (item: LoungeGuestSearchResult, key: string) => {
    const seq = searchSeqRef.current;
    setRowState(key, "pending");
    const ok = await enqueueTrack(item.albumId, item.trackId);
    if (seq !== searchSeqRef.current) return;
    setRowState(key, ok ? "queued" : "error");
  };

  return (
    <div className="lounge-search">
      <input
        type="search"
        className="input lounge-search__input"
        value={query}
        onChange={(event) => {
          const next = event.target.value;
          searchSeqRef.current += 1;
          abortRef.current?.abort();
          abortRef.current = null;
          setQuery(next);
          if (!next.trim()) {
            setResults([]);
            setRowStates(new Map());
            setStatus("idle");
          } else {
            setStatus("loading");
          }
        }}
        placeholder="Search library to add..."
        aria-label="Search library to add to Lounge queue"
      />
      {status === "error" ? (
        <div className="lounge-search__error" role="alert">
          <AlertCircle className="artist-icon-xs lounge-search__error-icon" aria-hidden="true" />
          <span>Couldn&apos;t search the Library.</span>
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => void runSearch(query.trim())}
          >
            Try again
          </button>
        </div>
      ) : null}
      {status === "loading" && results.length === 0 ? (
        <p className="lounge-search__status">Searching...</p>
      ) : null}
      {status === "done" && results.length === 0 ? (
        <p className="lounge-search__status">No tracks found.</p>
      ) : null}
      {results.length > 0 ? (
        <ListenerSearchResults
          results={results}
          rowStates={rowStates}
          onQueue={(item, key) => void handleQueue(item, key)}
        />
      ) : null}
    </div>
  );
}

function LoungeListenersList({
  participants,
  canKick,
  onKick,
}: {
  participants: NonNullable<ReturnType<typeof useLounge>["lounge"]>["participants"];
  canKick: boolean;
  onKick: (participantId: string) => void;
}) {
  return (
    <ul className="lounge-listeners" aria-label="Listeners">
      {participants.map((person) => (
        <li key={person.id} className="lounge-listener">
          <span
            className={colorDotClass(person.colorSlot, person.kind === "host")}
            aria-hidden="true"
          />
          <span className="lounge-listener__name">{person.name}</span>
          {canKick && person.kind !== "host" ? (
            <TooltipButton
              label={`Remove ${person.name}`}
              className="btn btn-ghost btn-icon btn-xs lounge-listener__remove"
              onClick={() => onKick(person.id)}
            >
              <X className="artist-icon-xs" aria-hidden="true" />
            </TooltipButton>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function LoungeCodeControls({
  accessCode,
  onCopyCode,
  onRegenerateCode,
}: {
  accessCode: string;
  onCopyCode: (code: string) => void;
  onRegenerateCode: () => void;
}) {
  return (
    <div className="lounge-code-group">
      <TooltipButton
        label={`Copy access code ${accessCode}`}
        className="lounge-code-button"
        onClick={() => onCopyCode(accessCode)}
      >
        <span>Code</span>
        <span className="lounge-code-button__value">{accessCode}</span>
        <Copy className="artist-icon-xs" aria-hidden="true" />
      </TooltipButton>
      <TooltipButton
        label="Rotate access code"
        className="btn btn-ghost btn-icon btn-xs lounge-code-rotate"
        onClick={onRegenerateCode}
      >
        <RefreshCw className="artist-icon-xs" aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}

function HostLoungeControls({
  tunnel,
  accessCode,
  guestQueueEnabled,
  guestManageQueueEnabled,
  syncError,
  onCopyInvite,
  onCopyCode,
  onRegenerateCode,
  onToggleQueue,
  onToggleManageQueue,
  onRetrySync,
}: {
  tunnel: ReturnType<typeof resolveTunnelState>;
  accessCode?: string;
  guestQueueEnabled: boolean;
  guestManageQueueEnabled: boolean;
  syncError: string | null;
  onCopyInvite: () => void;
  onCopyCode: (code: string) => void;
  onRegenerateCode: () => void;
  onToggleQueue: () => void;
  onToggleManageQueue: () => void;
  onRetrySync: () => void;
}) {
  const toggleId = useId();
  const manageToggleId = useId();
  return (
    <>
      {syncError ? (
        <div className="lounge-sync-error" role="status">
          <AlertCircle className="artist-icon-xs lounge-search__error-icon" aria-hidden="true" />
          <span className="lounge-sync-error__text">{syncError}</span>
          <button type="button" className="btn btn-ghost btn-xs" onClick={onRetrySync}>
            Retry
          </button>
        </div>
      ) : null}
      {tunnel.ready ? (
        <div className="lounge-section__actions">
          <button type="button" className="btn btn-primary btn-xs" onClick={onCopyInvite}>
            Copy invite
          </button>
          {accessCode ? (
            <LoungeCodeControls
              accessCode={accessCode}
              onCopyCode={onCopyCode}
              onRegenerateCode={onRegenerateCode}
            />
          ) : null}
        </div>
      ) : (
        <p className="lounge-section__note">{tunnel.note}</p>
      )}
      <label className="lounge-toggle-row" htmlFor={toggleId}>
        <span>Allow listeners to add tracks</span>
        <PillToggle
          id={toggleId}
          checked={guestQueueEnabled}
          onChange={onToggleQueue}
          aria-label="Allow listeners to add tracks"
        />
      </label>
      <label className="lounge-toggle-row" htmlFor={manageToggleId}>
        <span>Allow listeners to manage the queue</span>
        <PillToggle
          id={manageToggleId}
          checked={guestManageQueueEnabled}
          onChange={onToggleManageQueue}
          aria-label="Allow listeners to manage the queue"
        />
      </label>
    </>
  );
}

export function LoungeQueuePanelHeader() {
  const {
    lounge,
    role,
    busy,
    syncError,
    retrySync,
    endLounge,
    leaveLounge,
    toggleGuestQueue,
    toggleGuestManageQueue,
    regenerateCode,
    kickParticipant,
  } = useLounge();
  const { showError, showSuccess } = useToast();

  const tunnel = resolveTunnelState(role, lounge);

  if (!lounge || !role) return null;

  const copyText = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      showSuccess(label);
    } catch {
      showError("Couldn't copy to clipboard.");
    }
  };

  const handleCopyInvite = () => {
    const { inviteUrl, accessCode } = lounge;
    if (!inviteUrl) {
      showError("Lounge invite link isn't ready yet.");
      return;
    }
    const invite = accessCode ? `${inviteUrl}#code=${accessCode}` : inviteUrl;
    void copyText(invite, "Copied Lounge invite");
  };

  const heading = role === "host" ? "Lounge" : `${lounge.hostName}'s Lounge`;
  const isListening = Boolean(lounge.playback.currentTrack && lounge.playback.isPlaying);

  return (
    <section className="player-queue__section lounge-section" aria-label="Active Lounge">
      <div className="lounge-section__top">
        <div className="lounge-section__title">
          <span className="lounge-dot lounge-dot--host" aria-hidden="true" />
          <h3 className="player-queue__heading">{heading}</h3>
          <span className="lounge-section__count">
            {formatLoungeCount(lounge.participants.length, isListening)}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-ghost-danger btn-xs lounge-section__exit"
          disabled={busy}
          onClick={role === "host" ? () => void endLounge() : () => void leaveLounge()}
        >
          {role === "host" ? "End" : "Leave"}
        </button>
      </div>

      {role === "host" ? (
        <HostLoungeControls
          tunnel={tunnel}
          accessCode={lounge.accessCode}
          guestQueueEnabled={lounge.guestQueueEnabled}
          guestManageQueueEnabled={lounge.guestManageQueueEnabled}
          syncError={syncError}
          onCopyInvite={handleCopyInvite}
          onCopyCode={(code) => void copyText(code, `Copied code ${code}`)}
          onRegenerateCode={() => void regenerateCode()}
          onToggleQueue={() => void toggleGuestQueue()}
          onToggleManageQueue={() => void toggleGuestManageQueue()}
          onRetrySync={retrySync}
        />
      ) : null}

      <LoungeListenersList
        participants={lounge.participants}
        canKick={role === "host"}
        onKick={(participantId) => void kickParticipant(participantId)}
      />

      {role === "listener" && lounge.guestQueueEnabled ? (
        <ListenerSearchBox key={lounge.id} loungeId={lounge.id} />
      ) : null}
      {role === "listener" && !lounge.guestQueueEnabled ? (
        <p className="lounge-section__note">The host locked the queue.</p>
      ) : null}
    </section>
  );
}

export function LoungeListenerQueueList() {
  const { lounge, role, removeQueuedTrack, reorderQueue } = useLounge();
  if (!lounge || role !== "listener") return null;

  const canManage = lounge.guestManageQueueEnabled;
  const moveTrack = (index: number, direction: -1 | 1) => {
    const entryIds = lounge.queue.map((track) => track.entryId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= entryIds.length) return;
    const current = entryIds[index];
    const other = entryIds[target];
    if (!current || !other) return;
    entryIds[index] = other;
    entryIds[target] = current;
    void reorderQueue(entryIds);
  };

  return (
    <section className="player-queue__section" aria-label="Up next in Lounge">
      <div className="player-queue__section-header">
        <h3 className="player-queue__heading">Up next</h3>
      </div>
      {lounge.queue.length === 0 ? (
        <p className="player-queue__empty">
          {lounge.guestQueueEnabled
            ? "Nothing queued yet. Search above or use Add to Lounge anywhere in Aurral."
            : "Nothing queued yet."}
        </p>
      ) : (
        <ol className="player-queue__list">
          {lounge.queue.map((track, index) => {
            const art = track.libraryAlbumId
              ? resolveAuthenticatedApiAssetUrl(
                  track.artworkUrl || `/api/library/artwork/album/${track.libraryAlbumId}`,
                )
              : null;
            return (
              <li key={track.entryId} className="player-queue__item lounge-readonly-row">
                <span className="player-queue__art" aria-hidden="true">
                  {art ? <ArtworkImage src={art} sizes="3rem" alt="" loading="lazy" /> : <Music />}
                </span>
                <span className="player-queue__copy">
                  <span className="player-queue__name">{track.title}</span>
                  <span className="lounge-row-attribution">
                    <span
                      className={colorDotClass(track.addedBy.colorSlot, track.addedBy.isHost)}
                      aria-hidden="true"
                    />
                    <span>
                      {track.artist} · {track.addedBy.name}
                    </span>
                  </span>
                </span>
                <span className="lounge-row-actions">
                  <span className="lounge-row-duration">{formatDuration(track.durationMs)}</span>
                  {canManage ? (
                    <span className="lounge-queue-manage">
                      <TooltipButton
                        label={`Move ${track.title} up`}
                        aria-label={`Move ${track.title} up`}
                        className="btn btn-ghost btn-icon btn-xs"
                        disabled={index <= 0}
                        onClick={() => moveTrack(index, -1)}
                      >
                        <ArrowUp className="artist-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                      <TooltipButton
                        label={`Move ${track.title} down`}
                        aria-label={`Move ${track.title} down`}
                        className="btn btn-ghost btn-icon btn-xs"
                        disabled={index >= lounge.queue.length - 1}
                        onClick={() => moveTrack(index, 1)}
                      >
                        <ArrowDown className="artist-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                      <TooltipButton
                        label={`Remove ${track.title} from queue`}
                        aria-label={`Remove ${track.title} from queue`}
                        className="btn btn-ghost btn-icon btn-xs"
                        onClick={() => void removeQueuedTrack(track.entryId)}
                      >
                        <X className="artist-icon-xs" aria-hidden="true" />
                      </TooltipButton>
                    </span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
