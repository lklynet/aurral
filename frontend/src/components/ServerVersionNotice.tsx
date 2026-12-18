import { resolveVersionSkew } from "../../../lib/versionSkew.ts";
import type { BootstrapPayload } from "../utils/appHealth.ts";
import { activeServer, serverLabel, serverScoped } from "../utils/server.ts";
import StatusWarning from "./StatusWarning";

export default function ServerVersionNotice({ bootstrap }: { bootstrap: BootstrapPayload }) {
  const skew = resolveVersionSkew({
    serverVersion: bootstrap.appVersion,
    clientVersion: import.meta.env.VITE_APP_VERSION,
    serverFeatures: bootstrap.api.features,
  });
  if (!skew) return null;

  const name = activeServer ? serverLabel(activeServer) : "This server";
  return (
    <StatusWarning
      title={`${name} needs an update`}
      message="Some features may be unavailable."
      version={skew.serverVersion}
      dismissalKey={serverScoped(
        `aurral:version-skew-dismissed:${skew.clientVersion}:${skew.serverVersion}`,
      )}
    />
  );
}
