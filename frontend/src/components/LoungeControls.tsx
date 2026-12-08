import { useEffect, useRef, useState } from "react";
import type { LoungeGuestSearchResult } from "../../../lib/lounge.ts";
import { useLounge } from "../contexts/LoungeContext.tsx";
import { useToast } from "../contexts/ToastContext.tsx";
import { resolveAuthenticatedApiAssetUrl } from "../utils/api/core.ts";
import ArtworkImage from "./ArtworkImage.tsx";
import { Headphones, Music, Plus, RefreshCw, X } from "./icons.tsx";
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

function describeInviteButton(tunnelPending: boolean, tunnelReady: boolean) {
  if (tunnelPending) {
    return { label: "Starting link...", tooltip: "Starting external share tunnel" };
  }
  if (tunnelReady) {
    return { label: "Copy link", tooltip: "Copy public Lounge link and code" };
  }
  return {
    label: "Link unavailable",
    tooltip: "Requires cloudflared or Aurral Connect for external links",
  };
}

export function LoungePlayerButton({ onOpenQueue }: { onOpenQueue?: () => void }) {
  const { lounge, lounges, busy, startLounge } = useLounge();

  if (lounge) {
    return (
      <button
        type="button"
        className="lounge-player-pill"
        onClick={onOpenQueue}
        aria-label={`Lounge live with ${lounge.participants.length} listening`}
      >
        <span className="lounge-dot lounge-dot--host" aria-hidden="true" />
        <span>Lounge</span>
      </button>
    );
  }

  const handleStart = async () => {
    const created = await startLounge();
    if (created) onOpenQueue?.();
  };

  return (
    <TooltipButton
      tooltipPlacement="top"
      label={lounges.length > 0 ? "Start a Lounge (active Lounge on server)" : "Start a Lounge"}
      className="btn btn-ghost btn-icon btn-xs lounge-player-trigger"
      disabled={busy}
      onClick={() => void handleStart()}
    >
      <Headphones className="artist-icon-sm" aria-hidden="true" />
      {lounges.length > 0 ? <span className="lounge-trigger-dot" aria-hidden="true" /> : null}
    </TooltipButton>
  );
}

export function LoungeFriendsBanner({ onJoined }: { onJoined?: () => void }) {
  const { lounges, lounge, busy, refreshLounges, joinLounge } = useLounge();

  useEffect(() => {
    void refreshLounges();
  }, [refreshLounges]);

  const joinable = lounges.filter((item) => item.id !== lounge?.id);
  if (!joinable.length) return null;

  return (
    <div className="lounge-friends-list" aria-label="Live Lounges">
      {joinable.map((item) => (
        <div key={item.id} className="lounge-friends-card">
          <div className="lounge-friends-card__copy">
            <span className="lounge-dot lounge-dot--host" aria-hidden="true" />
            <div className="lounge-friends-card__text">
              <div className="lounge-friends-card__title">{item.hostName}&apos;s Lounge</div>
              <div className="lounge-friends-card__meta">
                {item.currentTrack ? `${item.currentTrack.title} · ` : ""}
                {item.listenerCount} listening
              </div>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-xs"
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

function ListenerSearchBox() {
  const { searchLibrary, enqueueTrack } = useLounge();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<LoungeGuestSearchResult[]>([]);
  const [queuedIds, setQueuedIds] = useState<Set<string>>(new Set());
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    const trimmed = query.trim();
    if (!trimmed) return undefined;
    timerRef.current = window.setTimeout(() => {
      void searchLibrary(trimmed)
        .then(setResults)
        .catch(() => setResults([]));
    }, 220);
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, [query, searchLibrary]);

  return (
    <div className="lounge-search">
      <input
        type="search"
        className="input lounge-search__input"
        value={query}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          if (!next.trim()) setResults([]);
        }}
        placeholder="Search library to queue..."
        aria-label="Search library to add to Lounge queue"
      />
      {results.length > 0 ? (
        <ul className="lounge-search__results">
          {results.map((item) => {
            const key = `${item.albumId}:${item.trackId}`;
            const added = queuedIds.has(key);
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
                  disabled={added}
                  onClick={async () => {
                    const ok = await enqueueTrack(item.albumId, item.trackId);
                    if (ok) {
                      setQueuedIds((prev) => new Set(prev).add(key));
                    }
                  }}
                >
                  {added ? (
                    "Queued"
                  ) : (
                    <>
                      <Plus className="artist-icon-xs" aria-hidden="true" />
                      Queue
                    </>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

function HostLoungeActions({
  inviteButton,
  tunnelReady,
  guestQueueEnabled,
  busy,
  onCopyInvite,
  onToggleQueue,
  onEnd,
}: {
  inviteButton: { label: string; tooltip: string };
  tunnelReady: boolean;
  guestQueueEnabled: boolean;
  busy: boolean;
  onCopyInvite: () => void;
  onToggleQueue: () => void;
  onEnd: () => void;
}) {
  return (
    <div className="lounge-queue-header__actions">
      <TooltipButton
        label={inviteButton.tooltip}
        className="btn btn-primary btn-xs"
        disabled={!tunnelReady}
        onClick={onCopyInvite}
      >
        {inviteButton.label}
      </TooltipButton>
      <button type="button" className="btn btn-secondary btn-xs" onClick={onToggleQueue}>
        {guestQueueEnabled ? "Queue open" : "Queue locked"}
      </button>
      <button type="button" className="btn btn-ghost-danger btn-xs" disabled={busy} onClick={onEnd}>
        End
      </button>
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
    <div className="lounge-listeners">
      {participants.map((person) => (
        <span key={person.id} className="lounge-listener-chip">
          <span
            className={colorDotClass(person.colorSlot, person.kind === "host")}
            aria-hidden="true"
          />
          <span>{person.name}</span>
          {canKick && person.kind !== "host" ? (
            <button
              type="button"
              className="lounge-listener-chip__kick"
              aria-label={`Remove ${person.name}`}
              onClick={() => onKick(person.id)}
            >
              <X className="artist-icon-xs" aria-hidden="true" />
            </button>
          ) : null}
        </span>
      ))}
    </div>
  );
}

function resolveTunnelState(
  role: ReturnType<typeof useLounge>["role"],
  lounge: ReturnType<typeof useLounge>["lounge"],
) {
  const tunnelState = lounge?.tunnelState ?? "off";
  const pending = role === "host" && (tunnelState === "starting" || tunnelState === "off");
  const ready = tunnelState === "online" && Boolean(lounge?.inviteUrl);
  return { pending, ready, button: describeInviteButton(pending, ready) };
}

function formatInviteCopyText(inviteUrl: string, accessCode?: string) {
  if (!accessCode) return { text: inviteUrl, notice: "Copied Lounge link" };
  return {
    text: `${inviteUrl} (code: ${accessCode})`,
    notice: `Copied link and code ${accessCode}`,
  };
}

function useTunnelStatusRefresh(tunnelPending: boolean, refreshLounges: () => Promise<void>) {
  useEffect(() => {
    if (!tunnelPending) return undefined;
    const timer = window.setInterval(() => {
      void refreshLounges();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [refreshLounges, tunnelPending]);
}

function LoungeHeaderRight({
  role,
  accessCode,
  busy,
  onCopyCode,
  onRegenerateCode,
  onLeave,
}: {
  role: "host" | "listener";
  accessCode?: string;
  busy: boolean;
  onCopyCode: (code: string) => void;
  onRegenerateCode: () => void;
  onLeave: () => void;
}) {
  if (role === "host" && accessCode) {
    return (
      <div className="lounge-code-group">
        <TooltipButton
          label="Copy 4-digit access code"
          className="lounge-code-pill"
          onClick={() => onCopyCode(accessCode)}
        >
          {accessCode}
        </TooltipButton>
        <TooltipButton
          label="Rotate access code"
          className="btn btn-ghost btn-icon btn-xs"
          onClick={onRegenerateCode}
        >
          <RefreshCw className="artist-icon-xs" aria-hidden="true" />
        </TooltipButton>
      </div>
    );
  }
  return (
    <button type="button" className="btn btn-ghost-danger btn-xs" disabled={busy} onClick={onLeave}>
      Leave
    </button>
  );
}

export function LoungeQueuePanelHeader() {
  const {
    lounge,
    role,
    busy,
    refreshLounges,
    endLounge,
    leaveLounge,
    toggleGuestQueue,
    regenerateCode,
    kickParticipant,
  } = useLounge();
  const { showError, showSuccess } = useToast();

  const tunnel = resolveTunnelState(role, lounge);
  useTunnelStatusRefresh(tunnel.pending, refreshLounges);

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

  const titleText =
    role === "host"
      ? `Lounge live · ${lounge.participants.length}`
      : `${lounge.hostName}'s Lounge · ${lounge.participants.length}`;

  return (
    <section className="lounge-queue-header" aria-label="Active Lounge">
      <div className="lounge-queue-header__top">
        <span className="lounge-queue-header__title">
          <span className="lounge-dot lounge-dot--host" aria-hidden="true" />
          {titleText}
        </span>
        <LoungeHeaderRight
          role={role}
          accessCode={lounge.accessCode}
          busy={busy}
          onCopyCode={(code) => void copyText(code, `Copied code ${code}`)}
          onRegenerateCode={() => void regenerateCode()}
          onLeave={() => void leaveLounge()}
        />
      </div>

      {role === "host" ? (
        <HostLoungeActions
          inviteButton={tunnel.button}
          tunnelReady={tunnel.ready}
          guestQueueEnabled={lounge.guestQueueEnabled}
          busy={busy}
          onCopyInvite={handleCopyInvite}
          onToggleQueue={() => void toggleGuestQueue()}
          onEnd={() => void endLounge()}
        />
      ) : null}

      <LoungeListenersList
        participants={lounge.participants}
        canKick={role === "host"}
        onKick={(participantId) => void kickParticipant(participantId)}
      />

      {role === "listener" && lounge.guestQueueEnabled ? <ListenerSearchBox /> : null}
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
