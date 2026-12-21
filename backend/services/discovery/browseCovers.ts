import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { BrowseCover } from "./browseCoverSchema.ts";
import PQueue from "p-queue";
import { resolveAurralDataDir } from "../../config/data-dir.ts";
import { writePlaylistArtworkBuffer } from "../playlistArtwork.ts";
import { readPlaylistImageBuffer, renderPickedPlaylistCover } from "../playlistArtworkGenerator.ts";
import {
  PLAYLIST_COVER_FONT,
  playlistCoverColorFor,
  playlistLayoutForMixId,
  renderPlaylistCover,
  type PlaylistCoverLayout,
} from "../playlistCoverTemplates.ts";
import type { EditorialCoverStyle, PlaylistEdition } from "../providers/metadataMappers.ts";
import type { BrowseProvider } from "../../../lib/browsePlaylists.ts";

const COVER_DIR = path.join(resolveAurralDataDir(), "browse-covers");
const MAX_COVERS = 500;

export type { BrowseCover } from "./browseCoverSchema.ts";

const renders = new Map<string, Promise<string>>();
const queue = new PQueue({ concurrency: 4 });
let coverIndex: Map<string, number> | null = null;
let coverIndexPromise: Promise<Map<string, number>> | null = null;

const EDITORIAL_STYLE_LAYOUT: Record<EditorialCoverStyle, PlaylistCoverLayout> = {
  mood: "duotone",
  scene: "poster",
  label: "sleeve",
  era: "archive",
  chart: "cover",
  essentials: "portrait",
};

export function browseCoverStyle(
  provider: BrowseProvider,
  id: string,
  kind?: PlaylistEdition["kind"],
  coverStyle?: EditorialCoverStyle,
) {
  let layout: PlaylistCoverLayout = "cover";
  if (provider === "mix") layout = playlistLayoutForMixId(id);
  else if (coverStyle) layout = EDITORIAL_STYLE_LAYOUT[coverStyle];
  else if (id.startsWith("label-")) layout = "sleeve";
  else if (kind === "decade" || kind === "year" || kind === "blend") layout = "poster";
  else if (
    kind === "essentials" ||
    kind === "seasonal" ||
    id.startsWith("more-like-") ||
    id === "new-to-you"
  )
    layout = "portrait";
  return { layout, color: playlistCoverColorFor(`${provider}:${id}`) };
}

export const browseCoverKey = ({ title, layout, color, artist, image }: BrowseCover) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        PLAYLIST_COVER_FONT,
        layout,
        color,
        title,
        artist?.artistName ?? "",
        artist?.artistMbid ?? "",
        ...(image ? [image] : []),
      ]),
    )
    .digest("hex")
    .slice(0, 20);

export const browseCoverUrl = (provider: BrowseProvider, id: string, cover: BrowseCover) =>
  `/api/discover/playlists/${provider}/${encodeURIComponent(id)}/cover?v=${browseCoverKey(cover)}`;

async function ensureCoverIndex() {
  if (coverIndex) return coverIndex;
  if (!coverIndexPromise) {
    coverIndexPromise = (async () => {
      const names = await fs.readdir(COVER_DIR).catch(() => []);
      const files = await Promise.all(
        names.map(async (name) => ({
          name,
          mtime: (await fs.stat(path.join(COVER_DIR, name)).catch(() => null))?.mtimeMs ?? 0,
        })),
      );
      files.sort((left, right) => left.mtime - right.mtime);
      const index = new Map<string, number>();
      for (const { name, mtime } of files) index.set(name, mtime);
      coverIndex = index;
      return index;
    })();
  }
  return coverIndexPromise;
}

async function pruneCovers(writtenName: string) {
  const index = await ensureCoverIndex();
  index.delete(writtenName);
  index.set(writtenName, Date.now());
  if (index.size <= MAX_COVERS) return;
  const victims: string[] = [];
  for (const name of index.keys()) {
    if (index.size - victims.length <= MAX_COVERS) break;
    victims.push(name);
  }
  for (const name of victims) index.delete(name);
  await Promise.all(victims.map((name) => fs.unlink(path.join(COVER_DIR, name)).catch(() => {})));
}

async function renderCoverBuffer(cover: BrowseCover) {
  const { title, layout, color, artist } = cover;
  return artist
    ? renderPickedPlaylistCover({
        title,
        artists: [artist],
        pick: { style: "artist", artistKey: artist.artistName.trim().toLowerCase(), color },
        layout,
      })
    : renderPlaylistCover({
        title,
        color,
        layout,
        imageBuffer: cover.image
          ? await readPlaylistImageBuffer(cover.image).catch(() => null)
          : null,
      });
}

async function renderCover(cover: BrowseCover, file: string) {
  const buffer = await renderCoverBuffer(cover);
  await fs.mkdir(COVER_DIR, { recursive: true });
  await writePlaylistArtworkBuffer(buffer, file);
  await pruneCovers(path.basename(file));
  return file;
}

export async function readOrRenderBrowseCover(cover: BrowseCover) {
  const key = browseCoverKey(cover);
  const file = path.join(COVER_DIR, `${key}.webp`);
  const existing = await fs.readFile(file).catch(() => null);
  if (existing) return existing;
  return queue.add(() => renderCoverBuffer(cover));
}

export async function browseCoverFile(cover: BrowseCover) {
  const key = browseCoverKey(cover);
  const name = `${key}.webp`;
  const file = path.join(COVER_DIR, name);
  if (await fs.stat(file).catch(() => null)) {
    if (coverIndex?.has(name)) {
      coverIndex.delete(name);
      coverIndex.set(name, Date.now());
    }
    return file;
  }
  let render = renders.get(key);
  if (!render) {
    render = queue.add(() => renderCover(cover, file)).finally(() => renders.delete(key));
    renders.set(key, render);
  }
  return render;
}
