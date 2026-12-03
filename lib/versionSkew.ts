import { API_FEATURES } from "./apiContract.ts";
import {
  compareReleaseVersions,
  parseNightlyVersion,
  parseReleaseVersion,
} from "./release-version.ts";

export type VersionSkew = {
  serverVersion: string;
  clientVersion: string;
};

export function resolveVersionSkew({
  serverVersion,
  clientVersion,
  serverFeatures,
}: {
  serverVersion: string | null | undefined;
  clientVersion: string | null | undefined;
  serverFeatures?: readonly string[];
}): VersionSkew | null {
  const server = String(serverVersion || "").trim();
  const client = String(clientVersion || "").trim();
  if (!server || !client || server === client) return null;

  const missingFeature =
    serverFeatures !== undefined &&
    API_FEATURES.some((feature) => !serverFeatures.includes(feature));

  const serverRelease = parseReleaseVersion(server);
  const clientRelease = parseReleaseVersion(client);
  const serverNightly = parseNightlyVersion(server);
  const clientNightly = parseNightlyVersion(client);

  let serverBehind = false;
  if (serverRelease && clientRelease) {
    serverBehind = compareReleaseVersions(serverRelease, clientRelease) < 0;
  } else if (serverNightly && clientNightly) {
    serverBehind = serverNightly.run < clientNightly.run;
  } else if (serverRelease && clientNightly) {
    serverBehind = true;
  }

  if (!serverBehind && !missingFeature) return null;
  return { serverVersion: server, clientVersion: client };
}
