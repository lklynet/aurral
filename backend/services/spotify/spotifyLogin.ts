import { createHash, randomBytes } from "node:crypto";
import * as v from "valibot";
import { SPOTIFY_LOGIN_URL } from "./spotifyConfig.ts";

const LOOKUP_TIMEOUT_MS = 15_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

const spotifyAppSchema = v.object({
  url: v.pipe(v.string(), v.url(), v.startsWith("https://")),
  clientId: v.pipe(v.string(), v.nonEmpty()),
  redirectUrl: v.pipe(v.string(), v.url()),
});
type SpotifyApp = v.InferOutput<typeof spotifyAppSchema>;

let lastApp: SpotifyApp | null = null;
const signIns = new Map<number, { verifier: string; expiresAt: number }>();

// Aurral's server only says which Spotify app to use. A 503 means Spotify is turned off.
// In any other failure the last answer still works.
export async function lookUpSpotifyApp(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const response = await fetch(SPOTIFY_LOGIN_URL, {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(() => null);
  signal?.throwIfAborted();
  if (response?.status === 503) lastApp = null;
  if (response?.ok) {
    const result = v.safeParse(spotifyAppSchema, await response.json().catch(() => null));
    if (result.success) lastApp = result.output;
  } else {
    await response?.body?.cancel();
  }
  return lastApp;
}

// The verifier stays on this server, so a sign-in code is useless to anyone else who sees it.
export function startSpotifySignIn(userId: number) {
  const verifier = randomBytes(48).toString("base64url");
  signIns.set(userId, { verifier, expiresAt: Date.now() + SIGN_IN_TIMEOUT_MS });
  return createHash("sha256").update(verifier).digest("base64url");
}

export function takeSpotifySignIn(userId: number) {
  const signIn = signIns.get(userId);
  signIns.delete(userId);
  return signIn && signIn.expiresAt > Date.now() ? signIn.verifier : null;
}
