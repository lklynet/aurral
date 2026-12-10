import type { Context } from "hono";
import type { AppEnv, RequestUser } from "../../middleware/requestUser.ts";
import { warmPublicImageUrl } from "../../services/imageProxyService.ts";
import {
  resolveArtworkUrl,
  resolveCustomArtwork,
  resolveLibraryArtwork,
  resolvePlaylistArtwork,
} from "../../services/subsonicLibraryService.ts";
import { podcastArtworkSource } from "../../services/subsonicPodcasts.ts";
import { sendImageFile } from "./sendImageFile.ts";

const notFound = (c: Context<AppEnv>) =>
  c.body("Cover art not found", 404, { "Content-Type": "text/plain; charset=utf-8" });

export async function sendCoverArt(
  c: Context<AppEnv>,
  id: string,
  size: number,
  user: RequestUser,
) {
  const podcastArt = podcastArtworkSource(user.id, id);
  if (podcastArt) {
    const artwork = await warmPublicImageUrl(podcastArt, "library");
    if (!artwork) return notFound(c);
    c.header("Cache-Control", "private, max-age=86400");
    return c.redirect(artwork, 302);
  }
  const customArtwork = resolveCustomArtwork(id, user);
  if (customArtwork) {
    c.header("Cache-Control", "private, max-age=31536000, immutable");
    const sent = await sendImageFile(c, customArtwork.filePath, size, {
      contentType: customArtwork.contentType,
      dotfiles: "deny",
    });
    return sent || notFound(c);
  }
  const playlistArtwork = await resolvePlaylistArtwork(id, user);
  if (playlistArtwork) {
    c.header(
      "Cache-Control",
      playlistArtwork.versioned ? "private, max-age=31536000, immutable" : "private, max-age=86400",
    );
    const sent = await sendImageFile(c, playlistArtwork.safePath, size);
    return sent || notFound(c);
  }
  const libraryArtwork = await resolveLibraryArtwork(id);
  if (libraryArtwork) {
    c.header("Cache-Control", "private, max-age=86400");
    const sent = await sendImageFile(c, libraryArtwork.filePath, size, {
      contentType: libraryArtwork.contentType,
      dotfiles: "deny",
    });
    return sent || notFound(c);
  }
  const artworkUrl = await resolveArtworkUrl(id);
  if (!artworkUrl) return notFound(c);
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  return c.redirect(artworkUrl, 302);
}
