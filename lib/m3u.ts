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
  return text.replace(
    /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#[xX]([\da-fA-F]+));/g,
    (match, name?: string, decimal?: string, hex?: string) => {
      if (name) return NAMED_ESCAPES[name] ?? match;
      const code = Number(hex ? `0x${hex}` : decimal);
      const printable = code >= 0x20 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
      return printable ? String.fromCodePoint(code) : match;
    },
  );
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
    return decodeURIComponent(location.replace(/^file:(?:\/\/localhost(?=\/|$))?\/*/i, "/"));
  } catch {
    return location;
  }
}

function cleanPathSegments(rawSegments: string[]) {
  const segments: string[] = [];
  for (const [index, seg] of rawSegments.entries()) {
    if (index === 0 && /^[a-z]:$/i.test(seg)) continue;
    if (seg === ".") continue;
    if (seg === "..") {
      segments.pop();
      continue;
    }
    segments.push(seg);
  }
  return segments;
}

function splitArtistAlbumSegments(segments: string[]) {
  if (segments.length < 3) return { artist: undefined, album: null };
  return { artist: segments.at(-3), album: segments.at(-2) ?? null };
}

function fromPath(location: string) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(location) && !/^file:/i.test(location)) return null;
  const segments = cleanPathSegments(
    decodePath(location)
      .split(/[\\/]+/)
      .filter(Boolean)
      .map(readEscapes),
  );
  const base = segments.at(-1)?.replace(EXTENSION, "").trim();
  if (!base) return null;
  const title = base.replace(TRACK_NUMBER, "").trim() || base;
  const { artist, album } = splitArtistAlbumSegments(segments);
  const named = splitDisplay(title);
  if (named && (!artist || named.artistName.toLowerCase() === artist.toLowerCase())) {
    return { ...named, albumName: album };
  }
  return { artistName: artist ?? null, trackName: title, albumName: artist ? album : null };
}

function parseDirectiveLine(line: string, info: EntryInfo, currentName: string | null) {
  const extinf = /^#EXTINF:\s*(-?\d+(?:\.\d+)?)[^,]*,(.*)$/i.exec(line);
  if (extinf) {
    const ms = Math.round(Number(extinf[1]) * 1000);
    return {
      name: currentName,
      info: {
        ...info,
        display: readEscapes(extinf[2] ?? "").trim(),
        durationMs: Number.isFinite(ms) && ms > 0 ? ms : null,
      },
    };
  }
  if (/^#PLAYLIST:/i.test(line)) {
    return { name: readEscapes(line.slice(10)).trim() || currentName, info };
  }
  if (/^#EXTART:/i.test(line)) {
    return { name: currentName, info: { ...info, artist: readEscapes(line.slice(8)).trim() } };
  }
  if (/^#EXTALB:/i.test(line)) {
    return { name: currentName, info: { ...info, album: readEscapes(line.slice(8)).trim() } };
  }
  return { name: currentName, info };
}

function resolveDisplayTitle(
  info: EntryInfo,
  display: { artistName: string; trackName: string } | null,
) {
  if (!info.display) return display?.trackName;
  if (!display) return info.display;
  if (info.artist && display.artistName.toLowerCase() !== info.artist.toLowerCase()) {
    return info.display;
  }
  return display.trackName;
}

const firstNonEmpty = (...values: (string | null | undefined)[]) =>
  values.find((value) => Boolean(value)) ?? null;

function resolveM3uTrackEntry(line: string, info: EntryInfo): M3uTrack | null {
  const location = line.replace(/^"(.*)"$/, "$1");
  const decoded = decodePath(location);
  const path = fromPath(location);
  const display = info.display ? splitDisplay(info.display) : null;
  const artistName = firstNonEmpty(info.artist, display?.artistName, path?.artistName);
  const trackName = firstNonEmpty(resolveDisplayTitle(info, display), path?.trackName);
  if (!artistName || !trackName) return null;
  return {
    artistName,
    trackName,
    albumName: firstNonEmpty(info.album, path?.albumName),
    durationMs: info.durationMs ?? null,
    path: decoded.startsWith("/") ? decoded : null,
  };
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
      ({ name, info } = parseDirectiveLine(line, info, name));
      continue;
    }
    const track = resolveM3uTrackEntry(line, info);
    info = {};
    if (!track) {
      skipped += 1;
      continue;
    }
    const key = `${track.artistName.toLowerCase()}\u0000${track.trackName.toLowerCase()}`;
    if (seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    tracks.push(track);
  }
  return { name, tracks, skipped };
}

// parseM3u decodes escapes, so text that already looks like one is escaped. A
// lone "&" stays, because most apps show it as written.
const oneLine = (value: string | null | undefined) =>
  String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/&(?=#?\w+;)/g, "&amp;")
    .trim();
const pathPart = (value: string) => value.replace(/[\\/]/g, "_").replace(/^[#.]+/, "_");

export function buildM3u(
  name: string,
  tracks: {
    artistName?: string | null;
    trackName?: string | null;
    albumName?: string | null;
    durationMs?: number | null;
  }[],
) {
  const lines = ["#EXTM3U", `#PLAYLIST:${oneLine(name)}`];
  for (const track of tracks) {
    const artist = oneLine(track.artistName);
    const title = oneLine(track.trackName);
    const album = oneLine(track.albumName);
    if (!artist || !title) continue;
    const seconds =
      typeof track.durationMs === "number" && Number.isFinite(track.durationMs) && track.durationMs > 0
        ? Math.round(track.durationMs / 1000)
        : -1;
    // Readers split at the first " - ", so an artist that has one goes in EXTART alone.
    const display = artist.includes(" - ") ? title : `${artist} - ${title}`;
    lines.push(`#EXTINF:${seconds},${display}`, `#EXTART:${artist}`);
    if (album) lines.push(`#EXTALB:${album}`);
    lines.push([artist, ...(album ? [album] : []), title].map(pathPart).join("/"));
  }
  return `${lines.join("\n")}\n`;
}
