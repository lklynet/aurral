import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { AlertCircle, AlertTriangle, CheckCircle, Info, X, type IconComponent } from "./icons";

const TOAST_ICONS = {
  success: CheckCircle,
  error: AlertCircle,
  info: Info,
  warning: AlertTriangle,
};

export type ToastType = keyof typeof TOAST_ICONS;

const TOAST_EXIT_DURATION = 180;

export type ToastContent = {
  title?: ReactNode;
  message?: ReactNode;
  artwork?: string[];
  icon?: IconComponent;
  action?: { label: string; onClick: () => void };
  duration?: number;
  onClose?: () => void;
} & ({ title: ReactNode } | { message: ReactNode });

export type ToastItem = ToastContent & { id: string; type: ToastType; duration: number };

interface ToastProps {
  toast: ToastItem;
  onDismiss: (id: string) => void;
  index: number;
}

function Toast({ toast, onDismiss, index }: ToastProps) {
  const { id, type, title, message, artwork, icon, action, duration } = toast;
  const [isExiting, setIsExiting] = useState(false);
  const timerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const remainingRef = useRef(duration);
  const startedAtRef = useRef<number | null>(null);
  const interactionRef = useRef(false);
  const dismissedRef = useRef(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    clearTimer();
    startedAtRef.current = null;
    setIsExiting(true);
    exitTimerRef.current = window.setTimeout(() => {
      onDismiss(id);
    }, TOAST_EXIT_DURATION);
  }, [clearTimer, id, onDismiss]);

  const pauseTimer = useCallback(() => {
    if (startedAtRef.current === null) return;
    remainingRef.current = Math.max(0, remainingRef.current - (Date.now() - startedAtRef.current));
    startedAtRef.current = null;
    clearTimer();
  }, [clearTimer]);

  const startTimer = useCallback(() => {
    if (
      dismissedRef.current ||
      interactionRef.current ||
      document.visibilityState !== "visible" ||
      !document.hasFocus() ||
      startedAtRef.current !== null
    ) {
      return;
    }

    if (remainingRef.current <= 0) {
      dismiss();
      return;
    }
    if (remainingRef.current === Infinity) return;

    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(dismiss, remainingRef.current);
  }, [dismiss]);

  const syncTimer = useCallback(() => {
    if (document.visibilityState !== "visible" || !document.hasFocus()) {
      pauseTimer();
      return;
    }
    startTimer();
  }, [pauseTimer, startTimer]);

  useEffect(() => {
    remainingRef.current = duration;
    const handleVisibilityChange = () => syncTimer();

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleVisibilityChange);
    window.addEventListener("blur", handleVisibilityChange);
    syncTimer();

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleVisibilityChange);
      window.removeEventListener("blur", handleVisibilityChange);
      pauseTimer();
      clearTimer();
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
      }
    };
  }, [clearTimer, duration, pauseTimer, syncTimer]);

  const handleInteractionStart = () => {
    interactionRef.current = true;
    pauseTimer();
  };

  const handleInteractionEnd = (event: FocusEvent<HTMLDivElement> | MouseEvent<HTMLDivElement>) => {
    const next = event.relatedTarget instanceof Node ? event.relatedTarget : null;
    if (event.currentTarget.contains(next)) return;
    interactionRef.current = false;
    syncTimer();
  };

  const handleAction = () => {
    action?.onClick();
    dismiss();
  };

  const Icon = icon ?? TOAST_ICONS[type];

  return (
    <div
      className={`app-toast app-toast--${type}${isExiting ? " app-toast--exiting" : ""}`}
      style={{ "--toast-index": index }}
      onMouseEnter={handleInteractionStart}
      onMouseLeave={handleInteractionEnd}
      onFocusCapture={handleInteractionStart}
      onBlurCapture={handleInteractionEnd}
    >
      {artwork?.length ? (
        <div className="app-toast__artwork" aria-hidden="true">
          {(artwork.length < 4 ? artwork.slice(0, 1) : artwork).map((url) => (
            <img key={url} src={url} alt="" loading="lazy" />
          ))}
        </div>
      ) : (
        <div
          className={`app-toast__icon${icon ? " app-toast__icon--large" : ""}`}
          aria-hidden="true"
        >
          <Icon />
        </div>
      )}
      <div className="app-toast__content">
        {title && <div className="app-toast__title">{title}</div>}
        {message && (
          <div className={title ? "app-toast__description" : "app-toast__message"}>{message}</div>
        )}
      </div>
      {action && (
        <button type="button" className="app-toast__action" onClick={handleAction}>
          {action.label}
        </button>
      )}
      <button
        type="button"
        className="app-toast__close"
        onMouseDown={(event) => event.preventDefault()}
        onClick={dismiss}
        aria-label="Dismiss notification"
      >
        <X aria-hidden="true" />
      </button>
    </div>
  );
}

interface ToastContainerProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
  const container = (
    <div className="app-toast-container">
      <section
        className="app-toast-stack"
        aria-label="Notifications"
        aria-live="polite"
        tabIndex={-1}
      >
        {toasts.map((toast, index) => (
          <Toast key={toast.id} toast={toast} index={index} onDismiss={onDismiss} />
        ))}
      </section>
    </div>
  );
  if (typeof document === "undefined") return container;
  return createPortal(container, document.body);
}
