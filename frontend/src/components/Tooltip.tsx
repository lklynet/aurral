import {
  cloneElement,
  createContext,
  useContext,
  isValidElement,
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type AriaAttributes,
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { MODAL_INITIAL_FOCUS_ATTRIBUTE } from "../hooks/useModalDialog.ts";
import { getTooltipDescribedBy, hasAccessibleTextContent } from "./tooltip-accessibility.ts";
import {
  createTooltipInteractionState,
  isHoverPointer,
  subscribeToTooltipDismiss,
} from "./tooltip-interaction.ts";

export const TooltipWindow = createContext<Window | null>(
  typeof window === "undefined" ? null : window,
);

type TooltipPlacement = "side" | "top";
type TooltipSource = "focus" | "pointer";

interface TriggerProps {
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  "aria-expanded"?: boolean | "true" | "false";
  "aria-haspopup"?: AriaAttributes["aria-haspopup"];
  "aria-hidden"?: boolean | "true" | "false";
  alt?: string;
  role?: string;
  children?: ReactNode;
  onBlur?: (event: FocusEvent<HTMLElement>) => void;
  onFocus?: (event: FocusEvent<HTMLElement>) => void;
  onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onPointerEnter?: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave?: (event: PointerEvent<HTMLElement>) => void;
}

function needsTooltipLabel(element: ReactNode) {
  if (!isValidElement<TriggerProps>(element) || typeof element.type !== "string") return false;

  const { type, props } = element;
  const isControl =
    ["a", "button", "input", "select", "textarea"].includes(type) ||
    (["button", "checkbox", "link", "radio", "switch"] as (string | undefined)[]).includes(
      props.role,
    );
  if (!isControl) return false;

  return !(
    props["aria-label"] ||
    props["aria-labelledby"] ||
    props.alt ||
    hasAccessibleTextContent(props.children)
  );
}

interface TooltipProps {
  content?: ReactNode;
  placement?: TooltipPlacement;
  delay?: number;
  children: ReactNode;
}

function computeSideLeft(
  viewport: Window,
  rightPosition: number,
  leftPosition: number,
  tooltipWidth: number,
  edge: number,
  maxLeft: number,
) {
  if (rightPosition + tooltipWidth <= viewport.innerWidth - edge) return rightPosition;
  if (leftPosition >= edge) return leftPosition;
  return Math.min(Math.max(edge, rightPosition), maxLeft);
}

function computeTooltipCoords(
  viewport: Window,
  triggerRect: DOMRect,
  tooltipWidth: number,
  tooltipHeight: number,
  placement: TooltipPlacement,
) {
  const edge = 8;
  const gap = 8;
  const maxLeft = Math.max(edge, viewport.innerWidth - tooltipWidth - edge);

  if (placement === "top") {
    const centeredLeft = triggerRect.left + triggerRect.width / 2 - tooltipWidth / 2;
    const aboveTop = triggerRect.top - gap - tooltipHeight / 2;
    const belowTop = triggerRect.bottom + gap + tooltipHeight / 2;
    return {
      left: `${Math.min(Math.max(edge, centeredLeft), maxLeft)}px`,
      top: `${aboveTop - tooltipHeight / 2 >= edge ? aboveTop : belowTop}px`,
    };
  }

  const left = computeSideLeft(
    viewport,
    triggerRect.right + gap,
    triggerRect.left - gap - tooltipWidth,
    tooltipWidth,
    edge,
    maxLeft,
  );
  const centerY = triggerRect.top + triggerRect.height / 2;
  const minTop = edge + tooltipHeight / 2;
  const maxTop = Math.max(minTop, viewport.innerHeight - edge - tooltipHeight / 2);
  const top = Math.min(Math.max(minTop, centerY), maxTop);
  return { left: `${left}px`, top: `${top}px` };
}

function TooltipTrigger({
  element,
  ...triggerProps
}: TriggerProps & { element: ReactElement<TriggerProps> }) {
  return cloneElement(element, triggerProps);
}

function isMenuTriggerExpanded(props: TriggerProps) {
  return (
    String(props["aria-haspopup"] ?? false) !== "false" && String(props["aria-expanded"]) === "true"
  );
}

export default function Tooltip({
  content,
  placement = "side",
  delay = 0,
  children,
}: TooltipProps) {
  const viewport = useContext(TooltipWindow);
  const tooltipId = useId();
  const tooltipRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const interactionRef = useRef<ReturnType<typeof createTooltipInteractionState> | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [tooltipPosition, setTooltipPosition] = useState<{ left: string; top: string } | null>(
    null,
  );
  const [isTooltipVisible, setIsTooltipVisible] = useState(false);

  const getInteraction = useCallback(() => {
    if (!interactionRef.current) interactionRef.current = createTooltipInteractionState();
    return interactionRef.current;
  }, []);

  const updateTooltipPosition = useCallback(() => {
    const trigger = triggerRef.current;
    const tooltip = tooltipRef.current;
    if (!trigger || !tooltip || !viewport) return;
    setTooltipPosition(
      computeTooltipCoords(
        viewport,
        trigger.getBoundingClientRect(),
        tooltip.offsetWidth,
        tooltip.offsetHeight,
        placement,
      ),
    );
  }, [placement, viewport]);

  const showTooltip = useCallback(
    (trigger: HTMLElement, source: TooltipSource) => {
      const interaction = getInteraction();
      triggerRef.current = trigger;
      interaction.enter(source);
      updateTooltipPosition();
      setIsTooltipVisible(interaction.isVisible());
    },
    [getInteraction, updateTooltipPosition],
  );

  const cancelPendingShow = useCallback(() => {
    if (showTimerRef.current) clearTimeout(showTimerRef.current);
    showTimerRef.current = null;
  }, []);

  const scheduleShowTooltip = useCallback(
    (trigger: HTMLElement) => {
      cancelPendingShow();
      if (delay <= 0) return showTooltip(trigger, "pointer");
      showTimerRef.current = setTimeout(() => {
        showTimerRef.current = null;
        showTooltip(trigger, "pointer");
      }, delay);
    },
    [cancelPendingShow, delay, showTooltip],
  );

  useEffect(() => cancelPendingShow, [cancelPendingShow]);

  const hideTooltip = useCallback(
    (source: TooltipSource) => {
      const interaction = getInteraction();
      interaction.leave(source);
      setIsTooltipVisible(interaction.isVisible());
    },
    [getInteraction],
  );

  const dismissTooltip = useCallback(() => {
    getInteraction().dismiss();
    setIsTooltipVisible(false);
  }, [getInteraction]);

  const dismissForModal = useEffectEvent(() => {
    cancelPendingShow();
    dismissTooltip();
  });

  useEffect(() => subscribeToTooltipDismiss(dismissForModal), []);

  useEffect(() => {
    if (!isTooltipVisible || !viewport) return undefined;

    const handleViewportChange = () => updateTooltipPosition();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") dismissTooltip();
    };
    viewport.addEventListener("resize", handleViewportChange);
    viewport.addEventListener("scroll", handleViewportChange, true);
    viewport.addEventListener("keydown", handleKeyDown);
    return () => {
      viewport.removeEventListener("resize", handleViewportChange);
      viewport.removeEventListener("scroll", handleViewportChange, true);
      viewport.removeEventListener("keydown", handleKeyDown);
    };
  }, [dismissTooltip, isTooltipVisible, updateTooltipPosition, viewport]);

  if (!isValidElement<TriggerProps>(children) || content == null || content === "") return children;

  const shown = isTooltipVisible && !isMenuTriggerExpanded(children.props);
  const needsLabel = needsTooltipLabel(children);
  const tooltipProvidesLabel = needsLabel || children.props["aria-label"] === String(content);
  return (
    <>
      <TooltipTrigger
        element={children}
        aria-describedby={getTooltipDescribedBy({
          existingDescribedBy: children.props["aria-describedby"],
          tooltipId,
          isVisible: shown,
          tooltipProvidesLabel,
        })}
        aria-label={needsLabel ? String(content) : children.props["aria-label"]}
        onBlur={(event) => {
          children.props.onBlur?.(event);
          hideTooltip("focus");
        }}
        onFocus={(event) => {
          children.props.onFocus?.(event);
          if (
            !event.currentTarget.hasAttribute(MODAL_INITIAL_FOCUS_ATTRIBUTE) &&
            event.target.matches(":focus-visible")
          )
            showTooltip(event.currentTarget, "focus");
        }}
        onPointerDown={(event) => {
          children.props.onPointerDown?.(event);
          cancelPendingShow();
        }}
        onPointerEnter={(event) => {
          children.props.onPointerEnter?.(event);
          if (!isHoverPointer(event.pointerType)) return;
          scheduleShowTooltip(event.currentTarget);
        }}
        onPointerLeave={(event) => {
          children.props.onPointerLeave?.(event);
          cancelPendingShow();
          hideTooltip("pointer");
        }}
      />
      {viewport
        ? createPortal(
            <span
              ref={tooltipRef}
              id={tooltipId}
              className="aurral-tooltip"
              role="tooltip"
              aria-hidden={!shown}
              style={{
                ...tooltipPosition,
                opacity: shown ? 1 : 0,
                visibility: shown ? "visible" : "hidden",
              }}
            >
              {content}
            </span>,
            viewport.document.body,
          )
        : null}
    </>
  );
}
