import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { flushSync } from "react-dom";
import { ChevronLeft } from "./icons";
import TooltipButton from "./TooltipButton";

const PlayerQueuePanel = lazy(() =>
  import("./PlayerQueue").then((module) => ({ default: module.PlayerQueuePanel })),
);

const DOCKED_QUERY = "(min-width: 1024px)";
const RAIL_OPEN_KEY = "playerRailOpen";
const RAIL_VIEW_KEY = "playerRailView";
const RAIL_WIDTH_KEY = "playerRailWidth";
const RAIL_EXIT_MS = 260;
const RAIL_WIDTH_MIN = 288;
const RAIL_WIDTH_MAX = 480;
const RAIL_WIDTH_DEFAULT = 352;

export const PANEL_VIEWS = [
  { id: "now", label: "Now" },
  { id: "queue", label: "Queue" },
  { id: "lyrics", label: "Lyrics" },
  { id: "friends", label: "Friends" },
] as const;

export type PlayerPanelView = (typeof PANEL_VIEWS)[number]["id"];

function readStored(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

const railWidthMax = () =>
  Math.max(RAIL_WIDTH_MIN, Math.min(RAIL_WIDTH_MAX, Math.floor(window.innerWidth * 0.4)));

const clampRailWidth = (width: number) =>
  Math.max(RAIL_WIDTH_MIN, Math.min(railWidthMax(), Math.round(width)));

function readRailWidth() {
  const width = Number.parseInt(String(readStored(RAIL_WIDTH_KEY)), 10);
  return width >= RAIL_WIDTH_MIN && width <= RAIL_WIDTH_MAX ? width : RAIL_WIDTH_DEFAULT;
}

type RailResizeSession = { pointerId: number; startX: number; startWidth: number };

function useRailWidth() {
  const [width, setWidthState] = useState(readRailWidth);
  const widthRef = useRef(width);
  const sessionRef = useRef<RailResizeSession | null>(null);
  const [resizing, setResizing] = useState(false);

  const setWidth = useCallback((next: number, persist: boolean) => {
    const clamped = clampRailWidth(next);
    widthRef.current = clamped;
    setWidthState(clamped);
    if (persist) store(RAIL_WIDTH_KEY, String(clamped));
  }, []);

  const handleProps = {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault();
      sessionRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startWidth: Math.min(widthRef.current, railWidthMax()),
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      setResizing(true);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      setWidth(session.startWidth + session.startX - event.clientX, false);
    },
    onPointerEnd: (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      sessionRef.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      setResizing(false);
      store(RAIL_WIDTH_KEY, String(widthRef.current));
    },
    onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const step = event.shiftKey ? 24 : 8;
      let next = Math.min(widthRef.current, railWidthMax());
      if (event.key === "ArrowLeft") next += step;
      else if (event.key === "ArrowRight") next -= step;
      else if (event.key === "Home") next = RAIL_WIDTH_MIN;
      else if (event.key === "End") next = railWidthMax();
      else return;
      event.preventDefault();
      setWidth(next, true);
    },
    onDoubleClick: () => setWidth(RAIL_WIDTH_DEFAULT, true),
  };

  return { width, maxWidth: railWidthMax(), resizing, handleProps };
}

export function usePlayerRail() {
  const id = useId();
  const edgeRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const [open, setOpenState] = useState(
    () => window.matchMedia(DOCKED_QUERY).matches && readStored(RAIL_OPEN_KEY) === "true",
  );
  const [view, setViewState] = useState<PlayerPanelView>(
    () => PANEL_VIEWS.find((entry) => entry.id === readStored(RAIL_VIEW_KEY))?.id ?? "now",
  );

  const setOpen = useCallback(
    (next: boolean) => {
      const moveFocus = !next && !!document.getElementById(id)?.contains(document.activeElement);
      flushSync(() => setOpenState(next));
      store(RAIL_OPEN_KEY, String(next));
      if (moveFocus) edgeRef.current?.focus({ preventScroll: true });
    },
    [id],
  );

  const setView = useCallback((next: PlayerPanelView) => {
    setViewState(next);
    store(RAIL_VIEW_KEY, next);
  }, []);

  const show = useCallback(
    (next: PlayerPanelView) => {
      setView(next);
      setOpen(true);
    },
    [setOpen, setView],
  );

  return { id, open, view, edgeRef, closeRef, setOpen, setView, show };
}

export type PlayerRailState = ReturnType<typeof usePlayerRail>;

function PlayerRailEdge({ rail, hidden }: { rail: PlayerRailState; hidden: boolean }) {
  return (
    <TooltipButton
      ref={rail.edgeRef}
      label="Show panel"
      className={`btn btn-ghost player-rail-edge${hidden ? " is-open" : ""}`}
      onClick={() => rail.setOpen(true)}
    >
      <ChevronLeft />
    </TooltipButton>
  );
}

export function PlayerRail({ rail }: { rail: PlayerRailState }) {
  const [mounted, setMounted] = useState(rail.open);
  const [expanded, setExpanded] = useState(rail.open);
  const { edgeRef, closeRef } = rail;
  const { width, maxWidth, resizing, handleProps } = useRailWidth();
  if (rail.open && !mounted) setMounted(true);
  if (!rail.open && expanded) setExpanded(false);

  useEffect(() => {
    if (rail.open) {
      if (expanded) return undefined;
      let frameId = window.requestAnimationFrame(() => {
        frameId = window.requestAnimationFrame(() => {
          const moveFocus = document.activeElement === edgeRef.current;
          flushSync(() => setExpanded(true));
          if (moveFocus) closeRef.current?.focus({ preventScroll: true });
        });
      });
      return () => window.cancelAnimationFrame(frameId);
    }
    if (!mounted) return undefined;
    const timeoutId = window.setTimeout(() => setMounted(false), RAIL_EXIT_MS);
    return () => window.clearTimeout(timeoutId);
  }, [rail.open, expanded, mounted, edgeRef, closeRef]);

  return (
    <>
      <PlayerRailEdge rail={rail} hidden={expanded} />
      {expanded ? (
        <div
          className={`player-rail-resize-handle${resizing ? " is-active" : ""}`}
          role="separator"
          aria-label="Resize panel"
          aria-orientation="vertical"
          aria-valuemin={RAIL_WIDTH_MIN}
          aria-valuemax={maxWidth}
          aria-valuenow={Math.min(width, maxWidth)}
          tabIndex={0}
          onPointerDown={handleProps.onPointerDown}
          onPointerMove={handleProps.onPointerMove}
          onPointerUp={handleProps.onPointerEnd}
          onPointerCancel={handleProps.onPointerEnd}
          onLostPointerCapture={handleProps.onPointerEnd}
          onDoubleClick={handleProps.onDoubleClick}
          onKeyDown={handleProps.onKeyDown}
        />
      ) : null}
      <div
        className={`player-rail${expanded ? " is-open" : ""}${resizing ? " is-resizing" : ""}`}
        style={{ "--player-panel-width": `${width}px` }}
      >
        {mounted ? (
          <Suspense fallback={null}>
            <PlayerQueuePanel rail={rail} />
          </Suspense>
        ) : null}
      </div>
    </>
  );
}
