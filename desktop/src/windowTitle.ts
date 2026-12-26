import type { NowPlaying } from "../../lib/desktop.ts";

export const trackLabel = ({ title, artist }: NonNullable<NowPlaying>) =>
  artist ? `${title} · ${artist}` : title;

// The song comes first because Windows cuts taskbar titles short.
export const windowTitle = (track: NowPlaying) =>
  track ? `${track.playing ? "" : "(Paused) "}${trackLabel(track)} · Aurral` : "Aurral";
