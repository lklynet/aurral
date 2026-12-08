import { API_FEATURES } from "./apiContract.ts";
import {
  compareNightlyVersions,
  compareReleaseVersions,
  parseNightlyVersion,
  parseReleaseVersion,
} from "./release-version.ts";

export type VersionSkew = {
  serverVersion: string;
  clientVersion: string;
};

function isServerVersionBehind(server: string, client: string) {
  const serverRelease = parseReleaseVersion(server);
  const clientRelease = parseReleaseVersion(client);
  if (serverRelease && clientRelease)
    return compareReleaseVersions(serverRelease, clientRelease) < 0;
  const serverNightly = parseNightlyVersion(server);
  const clientNightly = parseNightlyVersion(client);
  if (serverNightly && clientNightly)
    return compareNightlyVersions(serverNightly, clientNightly) < 0;
  return Boolean(serverRelease && clientNightly);
}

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

  if (!isServerVersionBehind(server, client) && !missingFeature) return null;
  return { serverVersion: server, clientVersion: client };
}
