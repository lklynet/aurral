import { useState } from "react";
import { resolveVersionSkew, type VersionSkew } from "../../../lib/versionSkew.ts";
import { useAuth } from "../contexts/AuthContext";
import { activeServer, HOSTED, serverLabel, serverScoped } from "../utils/server.ts";
import { AlertTriangle, X } from "./icons";
import TooltipButton from "./TooltipButton";

const dismissalKey = (skew: VersionSkew) =>
  serverScoped(`aurral:version-skew-dismissed:${skew.clientVersion}:${skew.serverVersion}`);

const readDismissed = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};

export default function ServerVersionBanner() {
  const { bootstrap } = useAuth();
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  if (!HOSTED || !bootstrap) return null;

  const skew = resolveVersionSkew({
    serverVersion: bootstrap.appVersion,
    clientVersion: import.meta.env.VITE_APP_VERSION,
    serverFeatures: bootstrap.api?.features,
  });
  if (!skew) return null;

  const key = dismissalKey(skew);
  if (dismissedKey === key || readDismissed(key)) return null;

  const dismiss = () => {
    try {
      localStorage.setItem(key, "1");
    } catch {}
    setDismissedKey(key);
  };

  const name = activeServer ? serverLabel(activeServer) : "This server";

  return (
    <div className="app-status-banner app-status-banner--warning app-status-banner--dismissible">
      <AlertTriangle className="app-status-banner__icon app-status-banner__icon--warning" />
      <p className="app-status-banner__text app-status-banner__text--warning">
        {name} is running Aurral{" "}
        <span className="app-status-banner__version">{skew.serverVersion}</span>. Some features may
        not be available until the server is updated.
      </p>
      <TooltipButton label="Dismiss" className="btn btn-ghost btn-icon" onClick={dismiss}>
        <X aria-hidden="true" />
      </TooltipButton>
    </div>
  );
}
