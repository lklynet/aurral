import { createHash, randomInt } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { guessArtistMbid } from "./artistMatch.ts";
import { getArtistImage } from "./imageService.ts";
import { buildStableImageProxyUrl, fetchRemoteImage, warmImageProxy } from "./imageProxyService.ts";
import {
  PLAYLIST_COVER_COLORS,
  renderPlaylistCover,
  type PlaylistCoverLayout,
} from "./playlistCoverTemplates.ts";
import { writePlaylistArtworkBuffer } from "./playlistArtwork.ts";
import type { PlaylistArtworkState, PlaylistArtworkStyle } from "./playlistArtworkState.ts";
import { shuffle } from "../../lib/shuffle.ts";

export type PlaylistArtworkArtist = { artistName: string; artistMbid?: string | null };

export function getArtworkContentTypeForExtension(extension: string) {
  const normalized = extension.toLowerCase();
  if (normalized === ".webp") return "image/webp";
  if (normalized === ".jpg" || normalized === ".jpeg") return "image/jpeg";
  return "image/png";
}

export async function readPlaylistImageBuffer(url: string) {
  const source = buildStableImageProxyUrl(url) || url;
  if (/^https?:\/\//i.test(source)) return (await fetchRemoteImage(source)).buffer;
  const entry = await warmImageProxy(source);
  return fs.readFile(entry.imagePath);
}

export function playlistArtistSignature(artists: PlaylistArtworkArtist[]) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        [
          ...new Set(
            artists.map(
              (artist) => `${artist.artistName.trim().toLowerCase()}:${artist.artistMbid || ""}`,
            ),
          ),
        ].sort(),
      ),
    )
    .digest("hex");
}

export type PlaylistCoverPick = {
  style: PlaylistArtworkStyle;
  artistKey: string | null;
  color: number;
};

function uniqueArtists(artists: PlaylistArtworkArtist[]) {
  const unique = new Map<string, PlaylistArtworkArtist>();
  for (const artist of artists) {
    const key = artist.artistName.trim().toLowerCase();
    if (key && (!unique.has(key) || !unique.get(key)?.artistMbid)) unique.set(key, artist);
  }
  return unique;
}

async function loadArtistImage(artist: PlaylistArtworkArtist) {
  try {
    const mbid = artist.artistMbid || (await guessArtistMbid(artist.artistName));
    if (!mbid) return null;
    const image = await getArtistImage(mbid);
    const url =
      image.images.find((entry) => !entry.types.some((type) => /front|album|cover/i.test(type)))
        ?.image || null;
    return url ? await readPlaylistImageBuffer(url) : null;
  } catch {
    return null;
  }
}

async function pickArtistImage(artists: PlaylistArtworkArtist[], previousKey?: string | null) {
  const unique = uniqueArtists(artists);
  const candidates = shuffle(
    [...unique.entries()].filter(([key]) => key !== previousKey),
    randomInt,
  );
  const selected = candidates.slice(0, 6);
  const previous = previousKey ? unique.get(previousKey) : null;
  if (previous && previousKey) selected.push([previousKey, previous]);
  for (const [artistKey, artist] of selected) {
    const buffer = await loadArtistImage(artist);
    if (buffer) return { artistKey, buffer };
  }
  return null;
}

export async function shufflePlaylistCover({
  artists,
  style,
  previous = null,
}: {
  artists: PlaylistArtworkArtist[];
  style: PlaylistArtworkStyle;
  previous?: Pick<PlaylistArtworkState, "artistKey" | "color"> | null;
}) {
  const image = style === "artist" ? await pickArtistImage(artists, previous?.artistKey) : null;
  let color: number;
  if (previous?.color == null) color = randomInt(PLAYLIST_COVER_COLORS.length);
  else color = image ? previous.color : (previous.color + 1) % PLAYLIST_COVER_COLORS.length;
  return {
    pick: { style, artistKey: image?.artistKey ?? null, color } satisfies PlaylistCoverPick,
    imageBuffer: image?.buffer ?? null,
  };
}

async function loadPickedImage(artists: PlaylistArtworkArtist[], pick: PlaylistCoverPick) {
  const artist =
    pick.style === "artist" && pick.artistKey ? uniqueArtists(artists).get(pick.artistKey) : null;
  return artist ? loadArtistImage(artist) : null;
}

export async function renderPickedPlaylistCover({
  title,
  artists,
  pick,
  layout = "cover",
}: {
  title: string;
  artists: PlaylistArtworkArtist[];
  pick: PlaylistCoverPick;
  layout?: PlaylistCoverLayout;
}) {
  return renderPlaylistCover({
    title,
    imageBuffer: await loadPickedImage(artists, pick),
    layout,
    color: pick.color,
  });
}

async function resolvePlaylistArtworkChoice(options: {
  artists: PlaylistArtworkArtist[];
  style: PlaylistArtworkStyle;
  previous: PlaylistArtworkState | null;
  pick: PlaylistCoverPick | null;
  keepPhoto: boolean;
}) {
  const chosen = options.pick
    ? { pick: options.pick, imageBuffer: await loadPickedImage(options.artists, options.pick) }
    : await shufflePlaylistCover({
        artists: options.artists,
        style: options.style,
        previous: options.previous,
      });
  if (
    options.keepPhoto &&
    chosen.pick.style === "artist" &&
    chosen.pick.artistKey &&
    !chosen.imageBuffer
  ) {
    throw new Error("Artist photo unavailable");
  }
  return chosen;
}

export async function writeGeneratedPlaylistArtwork(options: {
  outputPath: string;
  title: string;
  artists?: PlaylistArtworkArtist[];
  style?: PlaylistArtworkStyle;
  layout?: PlaylistCoverLayout;
  previous?: PlaylistArtworkState | null;
  pick?: PlaylistCoverPick | null;
  keepPhoto?: boolean;
}) {
  const { outputPath, title } = options;
  const artists = options.artists ?? [];
  const chosen = await resolvePlaylistArtworkChoice({
    artists,
    style: options.style ?? "artist",
    previous: options.previous ?? null,
    pick: options.pick ?? null,
    keepPhoto: Boolean(options.keepPhoto),
  });
  const buffer = await renderPlaylistCover({
    title,
    imageBuffer: chosen.imageBuffer,
    layout: options.layout ?? "cover",
    color: chosen.pick.color,
  });
  const target = path.join(
    path.dirname(outputPath),
    `${path.basename(outputPath, path.extname(outputPath))}.webp`,
  );
  await writePlaylistArtworkBuffer(buffer, target);
  for (const extension of [".jpg", ".png"])
    await fs.unlink(target.slice(0, -5) + extension).catch(() => {});
  const mode = chosen.pick.style;
  return {
    outputPath: target,
    state: {
      mode,
      title,
      artistKey: chosen.imageBuffer ? chosen.pick.artistKey : null,
      color: chosen.pick.color,
      sourceUrl: null,
      fallbackSignature:
        mode === "artist" && !chosen.imageBuffer ? playlistArtistSignature(artists) : null,
    } satisfies PlaylistArtworkState,
  };
}
