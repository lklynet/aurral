import { SoundWave } from "./icons";

export default function PreviewChip({
  waveform = false,
  unavailable = false,
}: {
  waveform?: boolean;
  unavailable?: boolean;
}) {
  return (
    <span className="preview-chip">
      {waveform && !unavailable ? <SoundWave aria-hidden="true" /> : null}
      {unavailable ? "No preview" : "Preview"}
    </span>
  );
}
