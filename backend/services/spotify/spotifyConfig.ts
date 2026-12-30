const AURRAL_SPOTIFY_URL = "https://data.aurral.org/spotify";
export const SPOTIFY_API_BASE = "https://api.spotify.com/v1";
export const SPOTIFY_SCOPES = "playlist-read-private playlist-read-collaborative user-library-read";

const { SPOTIFY_CLIENT_ID, SPOTIFY_OAUTH_REDIRECT_URI, SPOTIFY_OAUTH_RENEW_URI } = process.env;
const ownApp =
  SPOTIFY_CLIENT_ID && SPOTIFY_OAUTH_REDIRECT_URI && SPOTIFY_OAUTH_RENEW_URI
    ? {
        clientId: SPOTIFY_CLIENT_ID,
        redirectUri: SPOTIFY_OAUTH_REDIRECT_URI,
        renewUri: SPOTIFY_OAUTH_RENEW_URI,
      }
    : null;

export function buildSpotifyOAuthUrl(callbackUrl: string) {
  if (!ownApp) {
    return `${AURRAL_SPOTIFY_URL}/connect?${new URLSearchParams({ callback: callbackUrl })}`;
  }
  const params = new URLSearchParams({
    client_id: ownApp.clientId,
    response_type: "code",
    redirect_uri: ownApp.redirectUri,
    scope: SPOTIFY_SCOPES,
    state: callbackUrl,
    show_dialog: "true",
  });
  return `https://accounts.spotify.com/authorize?${params.toString()}`;
}

export function spotifyRenewRequest(refreshToken: string): { url: URL; init: RequestInit } {
  if (ownApp) {
    const url = new URL(ownApp.renewUri);
    url.searchParams.set("refresh_token", refreshToken);
    return { url, init: { method: "GET" } };
  }
  return {
    url: new URL(`${AURRAL_SPOTIFY_URL}/renew`),
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    },
  };
}
