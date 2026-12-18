import { parseResponse, type InferRequestType } from "hono/client";
import { readImportedHistory } from "../../spotifyExportFiles.ts";
import { discoveryClient } from "../clients/discovery.ts";
import { historyServersClient } from "../clients/historyServers.ts";
import { plexClient } from "../clients/plex.ts";
import { usersClient } from "../clients/users.ts";

export const SPOTIFY_PRIVACY_URL = "https://www.spotify.com/account/privacy/";
export const GOOGLE_TAKEOUT_URL = "https://takeout.google.com/";

export async function importHistoryFiles(files: File[]) {
  const artists = await readImportedHistory(files);
  if (artists.length === 0)
    throw new Error("No listening history in those files. Takeout exports need to be JSON.");
  return parseResponse(discoveryClient["spotify-import"].$put({ json: { artists } }));
}

export const saveListeningHistory = (
  json: InferRequestType<(typeof usersClient.me)["listening-history"]["$patch"]>["json"],
) => parseResponse(usersClient.me["listening-history"].$patch({ json }));

export const HISTORY_SERVERS = ["navidrome", "plex", "jellyfin"] as const;
export type HistoryServerProvider = (typeof HISTORY_SERVERS)[number];
export type LoginHistoryServer = Exclude<HistoryServerProvider, "plex">;
const LABELS: Record<HistoryServerProvider, string> = {
  navidrome: "Navidrome",
  plex: "Plex",
  jellyfin: "Jellyfin",
};

export const HISTORY_SERVER_FIELDS: Record<
  LoginHistoryServer,
  { label: string; url: string; username: string; secret: string; help: string }
> = {
  navidrome: {
    label: "Navidrome",
    url: "http://navidrome:4533",
    username: "Username",
    secret: "Password",
    help: "Imports the plays Navidrome records for this user.",
  },
  jellyfin: {
    label: "Jellyfin",
    url: "http://jellyfin:8096",
    username: "Username",
    secret: "API key",
    help: "Needs the Playback Reporting plugin. Create the API key in Dashboard, API Keys.",
  },
};

export const historyServerLabel = (provider: HistoryServerProvider) => LABELS[provider];

export const connectHistoryServer = (
  provider: LoginHistoryServer,
  json: InferRequestType<(typeof historyServersClient)[":provider"]["$put"]>["json"],
) => parseResponse(historyServersClient[":provider"].$put({ param: { provider }, json }));

export const saveHistoryServerUrl = (provider: LoginHistoryServer, url: string) =>
  parseResponse(
    historyServersClient[":provider"].server.$put({ param: { provider }, json: { url } }),
  );

export const removeHistoryServerUrl = (provider: LoginHistoryServer) =>
  parseResponse(historyServersClient[":provider"].server.$delete({ param: { provider } }));

const POLL_MS = 2000;
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

export async function signInWithPlex(serverUrl?: string) {
  const popup = window.open("", "plex-sign-in", "width=600,height=700");
  if (!popup) throw new Error("Allow pop-ups to sign in with Plex");
  try {
    const { id, authUrl } = await parseResponse(plexClient["sign-in"].$post());
    popup.location.href = authUrl;
    for (const deadline = Date.now() + SIGN_IN_TIMEOUT_MS; Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const { done } = await parseResponse(
        plexClient["sign-in"][":id"].$post({ param: { id }, json: { serverUrl } }),
      );
      if (done) return;
      if (popup.closed) throw new Error("The Plex sign-in was closed");
    }
    throw new Error("The Plex sign-in timed out");
  } finally {
    popup.close();
  }
}
