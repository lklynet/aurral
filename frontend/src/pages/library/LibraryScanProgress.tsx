import type { LibraryScanStatus } from "./libraryShared.tsx";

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

export function LibraryScanProgress({
  status,
  subject,
}: {
  status: LibraryScanStatus | null;
  subject?: string;
}) {
  const { done = 0, total = 0 } = status?.progress ?? {};
  const percent = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const label = describe(status, subject);
  return (
    <div className="native-library-scan">
      <span>{label}</span>
      <span
        className="native-library-scan__bar"
        role="progressbar"
        aria-label={subject ? `Rescan of ${subject}` : "Library scan"}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={label}
      >
        <span className="native-library-scan__fill" style={{ width: `${percent}%` }} />
      </span>
    </div>
  );
}
