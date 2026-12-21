import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { create as contentDisposition } from "content-disposition";
import { sendAudioFile } from "./audioFileStream.ts";
import { selectCanonicalFile } from "./canonicalFileSelector.ts";
import { parseFriendMediaPath } from "./friendLibraries/friendLibraryStore.ts";
import {
  getLibraryAlbumIdsByReference,
  getLibraryForAlbumReferences,
  getLibraryTrack,
} from "./libraryQueryService.ts";
import { planZip, zipStream } from "./zip.ts";

const safeName = (name: string) =>
  name.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").replace(/^[\s.]+|[\s.]+$/g, "") || "Untitled";

function localFiles({ albums, artists, tracks }: ReturnType<typeof getLibraryForAlbumReferences>) {
  const [album] = albums;
  if (!album) return null;
  const artist = artists.find((item) => item.id === album.artistId);
  const files = tracks.flatMap((track) => {
    const relation = track.albums.find((item) => item.albumId === album.id);
    if (!relation) return [];
    const file = selectCanonicalFile(
      track.files.filter(
        (item) => item.available && item.source !== "friend" && !parseFriendMediaPath(item.path),
      ),
      album.id,
      album.managed,
    );
    if (!file) return [];
    return [{ ...relation, path: file.path }];
  });
  if (!files.length) return null;
  files.sort((a, b) => a.discNumber - b.discNumber || a.trackNumber - b.trackNumber);
  const artistName = artist?.name || album.albumArtist || "Unknown Artist";
  const name = safeName(`${artistName} - ${album.title}`);
  return { name, files };
}

export function resolveDownloadableAlbum(albumId: string) {
  return localFiles(getLibraryForAlbumReferences({ references: [albumId], availableOnly: true }));
}

export function resolveDownloadableTrack(albumReference: string, trackId: string) {
  const albumId = getLibraryAlbumIdsByReference([albumReference]).get(albumReference);
  if (!albumId) return null;
  return localFiles(getLibraryTrack({ albumId, trackId, availableOnly: true }));
}

type Download = NonNullable<ReturnType<typeof resolveDownloadableAlbum>>;

function prepareFiles(download: Download) {
  const multiDisc = new Set(download.files.map((file) => file.discNumber)).size > 1;
  const used = new Set<string>();
  return download.files.map((file) => {
    const parsed = path.parse(file.path);
    const extension = parsed.ext.replace(/[\\:*?"<>|\p{Cc}]/gu, "_");
    const folder = multiDisc ? `Disc ${file.discNumber}/` : "";
    const base = `${folder}${safeName(parsed.name)}`;
    let name = base + extension;
    for (let copy = 2; used.has(name.toLowerCase()); copy++) {
      name = `${base} (${copy})${extension}`;
    }
    used.add(name.toLowerCase());
    return {
      path: file.path,
      name: download.files.length === 1 ? name : `${download.name}/${name}`,
    };
  });
}

type Files = ReturnType<typeof prepareFiles>;

function attachment(res: ServerResponse, name: string) {
  res.setHeader("Content-Disposition", contentDisposition(name));
  res.setHeader("Cache-Control", "private, no-store, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
}

async function sendFiles(req: IncomingMessage, res: ServerResponse, name: string, files: Files) {
  const [single] = files;
  if (single && files.length === 1) {
    if (!(await stat(single.path)).isFile()) return false;
    attachment(res, single.name);
    return sendAudioFile(req, res, single.path, single.path, { includeLoudness: false });
  }
  const plan = await planZip(files);
  attachment(res, `${name}.zip`);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Length", plan.totalSize);
  if (req.method === "HEAD") res.end();
  else await pipeline(zipStream(plan), res);
  return true;
}

const isResponseGone = (res: ServerResponse) => res.destroyed;

export async function sendDownload(req: IncomingMessage, res: ServerResponse, download: Download) {
  if (isResponseGone(res)) return true;
  try {
    return await sendFiles(req, res, download.name, prepareFiles(download));
  } catch (error) {
    if (isResponseGone(res)) return true;
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
