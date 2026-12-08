import "./LoungeControls.css";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { LoungeGuestSearchResult } from "../../../lib/lounge.ts";
import { useLounge } from "../contexts/LoungeContext.tsx";
import { useToast } from "../contexts/ToastContext.tsx";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import ArtworkImage from "./ArtworkImage.tsx";
import { AlertCircle, Copy, Music, Plus, RefreshCw, X } from "./icons.tsx";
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
  const pending = role === "host" && (state === "starting" || state === "off");
  const unreachable = role === "host" && state === "unreachable";
  const ready = state === "online" && Boolean(lounge?.inviteUrl);
  let note =
    "Listeners on this server can join from Friends. Guest links need Connect or cloudflared.";
  if (pending) note = "Starting external invite...";
  else if (unreachable) {
    note =
      "Listeners on this server can join from Friends. External invite is temporarily unreachable.";
  }
  return { ready, note };
}

function formatLoungeCount(count: number, isListening: boolean) {
  return `${count} ${isListening ? "listening" : "in room"}`;
}

function formatInviteCopyText(inviteUrl: string, accessCode?: string) {
  if (!accessCode) return { text: inviteUrl, notice: "Copied Lounge invite" };
  return {
    text: `${inviteUrl} (code: ${accessCode})`,
    notice: `Copied invite and code ${accessCode}`,
  };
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
  const timerRef = useRef<number | null>(null);
  const searchSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeRef = useRef({ loungeId, query: "" });

  useEffect(() => {
    activeRef.current = { loungeId, query };
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      searchSeqRef.current += 1;
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [loungeId]);

  const isStaleSearch = (seq: number, expectedLoungeId: string, term: string) =>
    !mountedRef.current ||
    seq !== searchSeqRef.current ||
    activeRef.current.loungeId !== expectedLoungeId ||
    activeRef.current.query.trim() !== term;

  const runSearch = useCallback(
    async (term: string) => {
      if (!term) return;
      const seq = ++searchSeqRef.current;
      const expectedLoungeId = activeRef.current.loungeId;
      setStatus("loading");
      try {
        const matches = await searchLibrary(term);
        if (isStaleSearch(seq, expectedLoungeId, term)) return;
        setResults(matches);
        setStatus("done");
      } catch {
        if (isStaleSearch(seq, expectedLoungeId, term)) return;
        setResults([]);
        setStatus("error");
      }
    },
    [searchLibrary],
  );

  useEffect(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    const trimmed = query.trim();
    if (!trimmed) {
      searchSeqRef.current += 1;
      return undefined;
    }
    timerRef.current = window.setTimeout(() => void runSearch(trimmed), 220);
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [query, runSearch]);

  const setRowState = (key: string, next: QueueRowState) => {
    setRowStates((prev) => {
      const copy = new Map(prev);
      copy.set(key, next);
      return copy;
    });
  };

  const handleQueue = async (item: LoungeGuestSearchResult, key: string) => {
    const seq = searchSeqRef.current;
    const expectedLoungeId = activeRef.current.loungeId;
    const expectedQuery = activeRef.current.query.trim();
    setRowState(key, "pending");
    const ok = await enqueueTrack(item.albumId, item.trackId);
    if (isStaleSearch(seq, expectedLoungeId, expectedQuery)) return;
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
          setQuery(next);
          setResults([]);
          setRowStates(new Map());
          setStatus("idle");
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
  syncError,
  onCopyInvite,
  onCopyCode,
  onRegenerateCode,
  onToggleQueue,
  onRetrySync,
}: {
  tunnel: ReturnType<typeof resolveTunnelState>;
  accessCode?: string;
  guestQueueEnabled: boolean;
  syncError: string | null;
  onCopyInvite: () => void;
  onCopyCode: (code: string) => void;
  onRegenerateCode: () => void;
  onToggleQueue: () => void;
  onRetrySync: () => void;
}) {
  const toggleId = useId();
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
    if (!lounge.inviteUrl) {
      showError("Lounge invite link isn't ready yet.");
      return;
    }
    const { text, notice } = formatInviteCopyText(lounge.inviteUrl, lounge.accessCode);
    void copyText(text, notice);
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
          syncError={syncError}
          onCopyInvite={handleCopyInvite}
          onCopyCode={(code) => void copyText(code, `Copied code ${code}`)}
          onRegenerateCode={() => void regenerateCode()}
          onToggleQueue={() => void toggleGuestQueue()}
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
  const { lounge, role } = useLounge();
  if (!lounge || role !== "listener") return null;

  return (
    <section className="player-queue__section" aria-label="Up next in Lounge">
      <div className="player-queue__section-header">
        <h3 className="player-queue__heading">Up next</h3>
      </div>
      {lounge.queue.length === 0 ? (
        <p className="player-queue__empty">
          {lounge.guestQueueEnabled
            ? "Nothing queued yet. Search above to add a track."
            : "Nothing queued yet."}
        </p>
      ) : (
        <ol className="player-queue__list">
          {lounge.queue.map((track) => {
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
                <span className="lounge-row-duration">{formatDuration(track.durationMs)}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
