import {
  desktopDownloadUrl,
  type AurralDesktop,
  type UpdateChannel,
  type UpdateState,
} from "../../../lib/desktop.ts";
import { onPhone } from "../utils/server.ts";
import { ExternalLink } from "./icons";

function updateAction(
  bridge: AurralDesktop,
  update: Exclude<UpdateState, { status: "off" | "failed" }>,
  availableLabel: (version: string) => string,
  restartWhenReady: boolean,
) {
  switch (update.status) {
    case "available":
      return {
        label: availableLabel(update.version),
        run: () => bridge.invoke("update:download", restartWhenReady),
      };
    case "downloading":
      return { label: `Downloading ${update.percent}%` };
    case "ready":
      return {
        label: onPhone ? "Install update" : "Restart to update",
        run: () => bridge.invoke("update:install"),
      };
    case "checking":
      return { label: "Checking…" };
    case "current":
      return { label: "Up to date" };
    case "idle":
      return { label: "Check for updates", run: () => bridge.invoke("update:check") };
  }
}

export function DesktopUpdateButton({
  bridge,
  update,
  channel,
  availableLabel,
  restartWhenReady,
}: {
  bridge: AurralDesktop;
  update: UpdateState;
  channel: UpdateChannel;
  availableLabel: (version: string) => string;
  restartWhenReady: boolean;
}) {
  if (update.status === "off") return null;
  if (update.status === "failed") {
    return (
      <a
        href={desktopDownloadUrl(channel)}
        target="_blank"
        rel="noopener noreferrer"
        className="btn btn-secondary btn-sm"
      >
        Download
        <ExternalLink aria-hidden="true" />
      </a>
    );
  }
  const action = updateAction(bridge, update, availableLabel, restartWhenReady);
  const primary = update.status === "available" || update.status === "ready";
  return (
    <button
      type="button"
      className={`btn btn-sm ${primary ? "btn-primary" : "btn-secondary"}`}
      disabled={!action.run}
      onClick={() => void action.run?.()}
    >
      {action.label}
    </button>
  );
}
