import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Sharp from "sharp";
import getSharp from "./sharpConfig.ts";
import { requestMediaWorker, shouldOffloadMedia } from "./mediaWorkerClient.ts";

import {
  layoutPlaylistCover,
  letterSpacing,
  SAMPLE,
  type PlaylistCoverLayout,
} from "../../lib/playlistCoverTemplates.ts";
export {
  PLAYLIST_COVER_LAYOUTS,
  PLAYLIST_COVER_COLORS,
  isPlaylistCoverColor,
  pickTitleColor,
  playlistLayoutForMixId,
  playlistCoverColorFor,
  type PlaylistCoverLayout,
} from "../../lib/playlistCoverTemplates.ts";

const ASSETS = fileURLToPath(new URL("../assets/", import.meta.url));
const FONT_FILE = path.join(ASSETS, "playlist-fonts/Archivo-Black.ttf");
export const PLAYLIST_COVER_FONT = "Archivo, Black";
const MARK_PATH =
  fs.readFileSync(path.join(ASSETS, "aurral-mark.svg"), "utf8").match(/ d="([^"]+)"/)?.[1] ?? "";

type SharpModule = typeof Sharp;
type Line = { buffer: Buffer; width: number };
const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
async function samplePhotoColors(sharp: SharpModule, photo: Buffer) {
  return sharp(photo).resize(SAMPLE, SAMPLE, { fit: "fill" }).removeAlpha().raw().toBuffer();
}

function coverText(sharp: SharpModule) {
  const rendered = new Map<string, Promise<Line>>();
  const line = (text: string, size: number, color: string) => {
    const key = `${size}:${color}:${text}`;
    let result = rendered.get(key);
    if (!result) {
      result = sharp({
        text: {
          text: `<span foreground="${color}" letter_spacing="${Math.round(letterSpacing(size) * 1024)}">${xml(text)}</span>`,
          font: `${PLAYLIST_COVER_FONT} ${size}`,
          fontfile: FONT_FILE,
          dpi: 72,
          rgba: true,
        },
      })
        .png()
        .toBuffer({ resolveWithObject: true })
        .then(({ data, info }) => ({ buffer: data, width: info.width }));
      rendered.set(key, result);
    }
    return result;
  };

  const cap = async (size: number) => {
    const { info } = await sharp({
      text: {
        text: "H",
        font: `${PLAYLIST_COVER_FONT} ${size}`,
        fontfile: FONT_FILE,
        dpi: 72,
        rgba: true,
      },
    })
      .trim({ threshold: 1 })
      .png()
      .toBuffer({ resolveWithObject: true });
    return {
      capTop: -(info.trimOffsetTop ?? 0),
      capLeft: -(info.trimOffsetLeft ?? 0),
      capHeight: info.height,
    };
  };
  return { line, cap };
}

const fitPhoto = (
  sharp: SharpModule,
  image: Buffer,
  width: number,
  height: number,
  grayscale = false,
) => {
  const pipeline = sharp(image, { animated: false })
    .rotate()
    .resize(width, height, { fit: "cover", position: "attention" });
  return (grayscale ? pipeline.grayscale().linear(1.12, -14) : pipeline)
    .removeAlpha()
    .jpeg({ quality: 90 })
    .toBuffer();
};

export async function renderPlaylistCover({
  title,
  imageBuffer,
  layout = "cover",
  color = 0,
}: {
  title: string;
  imageBuffer?: Buffer | null;
  layout?: PlaylistCoverLayout;
  color?: number;
}): Promise<Buffer> {
  if (shouldOffloadMedia()) {
    const encoded = await requestMediaWorker("renderPlaylistCover", [
      { title, imageBase64: imageBuffer ? imageBuffer.toString("base64") : null, layout, color },
    ]);
    return Buffer.from(encoded, "base64");
  }
  const sharp = await getSharp();
  const { photo, art, lines } = await layoutPlaylistCover<Buffer, Buffer>(
    { title, layout: imageBuffer ? layout : "plain", color },
    {
      ...coverText(sharp),
      markPath: MARK_PATH,
      fitPhoto: (w, h, gray) => {
        if (!imageBuffer) throw new Error("Missing playlist photo");
        return fitPhoto(sharp, imageBuffer, w, h, gray);
      },
      jpeg: (photo) => photo.toString("base64"),
      sample: (photo) => samplePhotoColors(sharp, photo),
    },
  );
  const overlay = Buffer.from(art);
  return sharp(photo ?? overlay)
    .composite(photo ? [{ input: overlay }, ...lines] : lines)
    .webp({ quality: 85 })
    .toBuffer();
}
