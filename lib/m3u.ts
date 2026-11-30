export type M3uTrack = {
  artistName: string;
  trackName: string;
  albumName: string | null;
  durationMs: number | null;
  path: string | null;
};

type EntryInfo = { display?: string; durationMs?: number | null; artist?: string; album?: string };

const TRACK_NUMBER = /^(?:\d{1,2}[-.])?\d{1,3}\s*(?:[-._]\s*|\s+)/;
const EXTENSION = /\.[a-z0-9]{2,5}$/i;

const NAMED_ESCAPES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function readEscapes(text: string) {
  return text
    .replace(
      /&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#[xX]([\da-fA-F]{1,6}));/g,
      (match, name?: string, decimal?: string, hex?: string) => {
        if (name) return NAMED_ESCAPES[name] ?? match;
        const code = Number(hex ? `0x${hex}` : decimal);
        const printable = code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
        return printable ? String.fromCodePoint(code) : match;
      },
    )
    .trim();
}

function splitDisplay(display: string) {
  const index = display.indexOf(" - ");
  if (index <= 0) return null;
  const artistName = display.slice(0, index).trim();
  const trackName = display.slice(index + 3).trim();
  return artistName && trackName ? { artistName, trackName } : null;
}

function decodePath(location: string) {
  if (!/^file:/i.test(location)) return location;
  try {
    return decodeURIComponent(location.replace(/^file:\/*/i, "/"));
  } catch {
    return location;
  }
}

function fromPath(location: string) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location) && !/^file:/i.test(location)) return null;
  const segments = decodePath(location)
    .split(/[\\/]+/)
    .filter(Boolean);
  const base = segments.at(-1)?.replace(EXTENSION, "").trim();
  if (!base) return null;
  const title = base.replace(TRACK_NUMBER, "").trim() || base;
  const artist = segments.length >= 3 ? segments.at(-3) : undefined;
  const album = segments.length >= 3 ? segments.at(-2) : undefined;
  const named = splitDisplay(title);
  if (named && (!artist || named.artistName.toLowerCase() === artist.toLowerCase())) {
    return { ...named, albumName: album ?? null };
  }
  if (artist) return { artistName: artist, trackName: title, albumName: album ?? null };
  return named && { ...named, albumName: null };
}

export function parseM3u(content: string) {
  const tracks: M3uTrack[] = [];
  const seen = new Set<string>();
  let name: string | null = null;
  let info: EntryInfo = {};
  let skipped = 0;
  for (const raw of content.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const extinf = /^#EXTINF:\s*(-?\d+(?:\.\d+)?)[^,]*,(.*)$/i.exec(line);
      if (extinf) {
        const seconds = Number(extinf[1]);
        info = {
          ...info,
          display: (extinf[2] ?? "").trim(),
          durationMs: seconds > 0 ? Math.round(seconds * 1000) : null,
        };
      } else if (/^#PLAYLIST:/i.test(line)) name = readEscapes(line.slice(10)) || name;
      else if (/^#EXTART:/i.test(line)) info = { ...info, artist: line.slice(8).trim() };
      else if (/^#EXTALB:/i.test(line)) info = { ...info, album: line.slice(8).trim() };
      continue;
    }
    const location = line.replace(/^"(.*)"$/, "$1");
    const decoded = decodePath(location);
    const path = fromPath(location);
    const display = info.display ? splitDisplay(info.display) : null;
    const artistName = readEscapes(info.artist || display?.artistName || path?.artistName || "");
    const displayTitle =
      info.artist && display?.artistName.toLowerCase() !== info.artist.toLowerCase()
        ? info.display
        : display?.trackName;
    const trackName = readEscapes(displayTitle || path?.trackName || "");
    const entry = { durationMs: info.durationMs ?? null, album: info.album };
    info = {};
    if (!artistName || !trackName) {
      skipped += 1;
      continue;
    }
    const key = `${artistName.toLowerCase()}\u0000${trackName.toLowerCase()}`;
    if (seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    tracks.push({
      artistName,
      trackName,
      albumName: readEscapes(entry.album || path?.albumName || "") || null,
      durationMs: entry.durationMs,
      path: decoded.startsWith("/") ? decoded : null,
    });
  }
  return { name, tracks, skipped };
}
