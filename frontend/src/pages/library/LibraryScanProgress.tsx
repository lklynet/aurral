import TooltipButton from "../../components/TooltipButton";
import { useOptionalAuth } from "../../contexts/AuthContext";
import { userToggle } from "../../hooks/userToggle.ts";
import type { LibraryScanStatus } from "./libraryShared.tsx";

const barOnlyToggle = userToggle("library-scan-bar-only", false);

const count = (value: number) => value.toLocaleString();

function describe(status: LibraryScanStatus | null, subject: string | undefined) {
  const progress = status?.progress;
  if (!progress) {
    if (status?.status === "queued")
      return subject ? `Waiting to rescan ${subject}` : "Waiting to scan";
    return subject ? `Rescanning ${subject}` : "Starting scan";
  }
  const { stage, done, total } = progress;
  if (stage === "counting")
    return total ? `Counting files: ${count(done)} of ${count(total)} folders` : "Counting files";
  if (stage === "files") {
    const action = subject ? `Rescanning ${subject}` : "Scanning files";
    return total ? `${action}: ${count(done)} of ${count(total)}` : action;
  }
  return "Finishing up";
}

function resolveScanProgress(status: LibraryScanStatus | null, subject: string | undefined) {
  const { done = 0, total = 0 } = status?.progress ?? {};
  const percent = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const label = describe(status, subject) + (total ? ` (${percent}%)` : "");
  return { percent, label };
}

export function LibraryScanProgress({
  status,
  subject,
}: {
  status: LibraryScanStatus | null;
  subject?: string;
}) {
  const { percent, label } = resolveScanProgress(status, subject);
  const userId = useOptionalAuth()?.user?.id;
  const barOnly = barOnlyToggle.use();
  const action = barOnly ? "Show scan details" : "Show only the bar";
  return (
    <TooltipButton
      className={`native-library-scan${barOnly ? " is-bar-only" : ""}`}
      label={barOnly ? label : action}
      aria-label={`${label}. ${action}`}
      onClick={() => barOnlyToggle.set(userId, !barOnly)}
    >
      {barOnly ? null : <span>{label}</span>}
      <span className="native-library-scan__bar" aria-hidden="true">
        <span className="native-library-scan__fill" style={{ width: `${percent}%` }} />
      </span>
    </TooltipButton>
  );
}
