import type { LibraryScanStatus } from "./libraryShared.tsx";

const count = (value: number) => value.toLocaleString();

function describe(status: LibraryScanStatus | null) {
  const progress = status?.progress;
  if (!progress) return status?.status === "queued" ? "Waiting to scan" : "Starting scan";
  const { stage, done, total } = progress;
  if (stage === "counting")
    return total ? `Counting files: ${count(done)} of ${count(total)} folders` : "Counting files";
  if (stage === "files")
    return total ? `Scanning files: ${count(done)} of ${count(total)}` : "Scanning files";
  return "Finishing up";
}

export function LibraryScanProgress({ status }: { status: LibraryScanStatus | null }) {
  const { done = 0, total = 0 } = status?.progress ?? {};
  const percent = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const label = describe(status);
  return (
    <div className="native-library-scan">
      <span>{label}</span>
      <span
        className="native-library-scan__bar"
        role="progressbar"
        aria-label="Library scan"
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
