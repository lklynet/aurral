import type { PlaylistCoverLayout } from "./playlistCoverTemplates.ts";
import getSharp from "./sharpConfig.ts";

export const mediaWorkerCommands = {
  async analyzeSmartRepeat(filePath: string) {
    const { analyzeSmartRepeatFile } = await import("./smartRepeatAnalysis.ts");
    return analyzeSmartRepeatFile(filePath);
  },

  async inspectImage(base64: string, maxPixels: number) {
    const sharp = await getSharp();
    const metadata = await sharp(Buffer.from(base64, "base64"), {
      animated: false,
      limitInputPixels: maxPixels,
    }).metadata();
    return {
      width: metadata.width,
      height: metadata.height,
      format: metadata.format,
    };
  },

  async optimizeImage(base64: string, maxPx: number, quality: number, maxPixels: number) {
    const sharp = await getSharp();
    const output = await sharp(Buffer.from(base64, "base64"), {
      animated: false,
      limitInputPixels: maxPixels,
    })
      .rotate()
      .resize({
        width: maxPx,
        height: maxPx,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality })
      .toBuffer();
    return output.toString("base64");
  },

  async inspectAndOptimizeImage(
    base64: string,
    expectedFormats: string[],
    optimize: boolean,
    maxPx: number,
    quality: number,
    maxPixels: number,
  ) {
    const sharp = await getSharp();
    const image = sharp(Buffer.from(base64, "base64"), {
      animated: false,
      limitInputPixels: maxPixels,
    });
    const metadata = await image.metadata();
    if (!metadata.width || !metadata.height || !expectedFormats.includes(metadata.format)) {
      return { mismatch: true as const };
    }
    if (!optimize) {
      return {
        mismatch: false as const,
        metadata: { width: metadata.width, height: metadata.height, format: metadata.format },
        optimizedBase64: null as string | null,
      };
    }
    const output = await image
      .rotate()
      .resize({
        width: maxPx,
        height: maxPx,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality })
      .toBuffer();
    return {
      mismatch: false as const,
      metadata: { width: metadata.width, height: metadata.height, format: metadata.format },
      optimizedBase64: output.toString("base64"),
    };
  },

  async resizeImageFile(filePath: string, width: number, maxPixels: number) {
    const sharp = await getSharp();
    const image = sharp(filePath, { animated: false, limitInputPixels: maxPixels });
    const { width: sourceWidth = 0, height: sourceHeight = 0 } = await image.metadata();
    if (Math.max(sourceWidth, sourceHeight) <= width) return null;
    const output = await image
      .rotate()
      .resize({ width, height: width, fit: "inside" })
      .webp({ quality: 80 })
      .toBuffer();
    return output.toString("base64");
  },

  async encodeFolderCover(base64: string, marker: string) {
    const sharp = await getSharp();
    const output = await sharp(Buffer.from(base64, "base64"))
      .jpeg({ quality: 90 })
      .withExif({ IFD0: { ImageDescription: marker } })
      .toBuffer();
    return output.toString("base64");
  },

  async hasExifMarker(filePath: string, marker: string) {
    try {
      const sharp = await getSharp();
      const { exif } = await sharp(filePath).metadata();
      return Boolean(exif?.includes(marker));
    } catch {
      return false;
    }
  },

  async encodePlaylistArtwork(base64: string, quality: number) {
    const sharp = await getSharp();
    const output = await sharp(Buffer.from(base64, "base64"), { animated: false })
      .rotate()
      .resize(1000, 1000, { fit: "cover" })
      .webp({ quality })
      .toBuffer();
    return output.toString("base64");
  },

  async renderPlaylistCover(input: {
    title: string;
    imageBase64: string | null;
    layout: PlaylistCoverLayout;
    color: number;
  }): Promise<string> {
    const { renderPlaylistCover } = await import("./playlistCoverTemplates.ts");
    const output = await renderPlaylistCover({
      title: input.title,
      imageBuffer: input.imageBase64 ? Buffer.from(input.imageBase64, "base64") : null,
      layout: input.layout,
      color: input.color,
    });
    return output.toString("base64");
  },

  async sampleImageRgb24(filePath: string) {
    const sharp = await getSharp();
    const output = await sharp(filePath)
      .resize(24, 24, { fit: "cover" })
      .removeAlpha()
      .raw()
      .toBuffer();
    return output.toString("base64");
  },

  async youtubeVideoSearch(query: string) {
    const { youtubeVideoSearch } = await import("./apiClients/youtube.ts");
    return youtubeVideoSearch.search(query);
  },

  async youtubeArtistVideoSearch(artistName: string, channelId: string | null) {
    const { youtubeArtistVideoSearch } = await import("./apiClients/youtube.ts");
    return youtubeArtistVideoSearch.fetch(artistName, channelId);
  },

  async youtubeMusicPlaylist(playlistId: string, forceRefresh: boolean) {
    const { youtubeMusicPlaylistClient } = await import("./importLists/youtubeMusicPlaylists.ts");
    return youtubeMusicPlaylistClient.getPlaylist(playlistId, { forceRefresh });
  },
};

export type MediaWorkerCommands = typeof mediaWorkerCommands;
