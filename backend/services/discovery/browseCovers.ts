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
const queue = new PQueue({ concurrency: 2 });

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

async function pruneCovers() {
  const names = await fs.readdir(COVER_DIR);
  if (names.length <= MAX_COVERS) return;
  const files = await Promise.all(
    names.map(async (name) => {
      const file = path.join(COVER_DIR, name);
      return { file, mtime: (await fs.stat(file).catch(() => null))?.mtimeMs ?? 0 };
    }),
  );
  files.sort((left, right) => left.mtime - right.mtime);
  await Promise.all(
    files.slice(0, files.length - MAX_COVERS).map(({ file }) => fs.unlink(file).catch(() => {})),
  );
}

async function renderCover(cover: BrowseCover, file: string) {
  const { title, layout, color, artist } = cover;
  const buffer = artist
    ? await renderPickedPlaylistCover({
        title,
        artists: [artist],
        pick: { style: "artist", artistKey: artist.artistName.trim().toLowerCase(), color },
        layout,
      })
    : await renderPlaylistCover({
        title,
        color,
        layout,
        imageBuffer: cover.image
          ? await readPlaylistImageBuffer(cover.image).catch(() => null)
          : null,
      });
  await fs.mkdir(COVER_DIR, { recursive: true });
  await writePlaylistArtworkBuffer(buffer, file);
  await pruneCovers();
  return file;
}

export async function browseCoverFile(cover: BrowseCover) {
  const key = browseCoverKey(cover);
  const file = path.join(COVER_DIR, `${key}.webp`);
  if (await fs.stat(file).catch(() => null)) return file;
  let render = renders.get(key);
  if (!render) {
    render = queue.add(() => renderCover(cover, file)).finally(() => renders.delete(key));
    renders.set(key, render);
  }
  return render;
}
