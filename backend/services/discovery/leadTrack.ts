import { titleMatchText } from "../trackMatching/nativeMatcher.ts";

const MIN_LEAD_TRACK_MS = 60_000;

type AlbumTrack = { title: string; durationMs: number | null; popular?: boolean };

/** The song that best introduces an album, rather than whichever comes first on it. */
export function leadTrack<T extends AlbumTrack>(
  tracks: T[],
  albumName: string,
  singles: ReadonlySet<string> = new Set(),
): T | undefined {
  const songs = tracks.filter((track) => track.title.trim());
  const full = songs.filter((track) => (track.durationMs ?? 0) >= MIN_LEAD_TRACK_MS);
  const title = (track: T) => titleMatchText(track.title);
  const album = titleMatchText(albumName);
  return (
    full.find((track) => singles.has(title(track))) ??
    full.find((track) => track.popular) ??
    full.find((track) => title(track) === album) ??
    full[0] ??
    songs[0]
  );
}
