import { useEffect } from "react";
import { useToast } from "../contexts/ToastContext";

type StatusWarningProps = {
  title: string;
  message: string;
  version?: string;
  dismissalKey?: string;
};

export default function StatusWarning({
  title,
  message,
  version,
  dismissalKey,
}: StatusWarningProps) {
  const { addToast, removeToast } = useToast();

  useEffect(() => {
    if (dismissalKey) {
      try {
        if (localStorage.getItem(dismissalKey) === "1") return;
      } catch {}
    }

    let active = true;
    const id = addToast(
      {
        duration: Infinity,
        message: (
          <details className="status-warning">
            <summary>
              {title}
              <span>Details</span>
              <span>Less</span>
            </summary>
            <p>{message}</p>
            {version && <code>{version}</code>}
          </details>
        ),
        onClose: () => {
          if (!active || !dismissalKey) return;
          try {
            localStorage.setItem(dismissalKey, "1");
          } catch {}
        },
      },
      "warning",
    );

    return () => {
      active = false;
      removeToast(id);
    };
  }, [addToast, removeToast, title, message, version, dismissalKey]);

  return null;
}
