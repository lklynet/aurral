import { AURRAL_MARK_PATH } from "../SuiteLockup.tsx";
import { imageSizes, preferredImage } from "../../../../lib/imageSizes.ts";
import {
  layoutPlaylistCover,
  letterSpacing,
  SAMPLE,
  SIZE,
  type PlaylistCover,
} from "../../../../lib/playlistCoverTemplates.ts";
import { loadCanvasImage } from "../../utils/imageColors.ts";

const font = (size: number) => `900 ${size}px "Archivo Variable", sans-serif`;
const resolution = 512;

function canvas(width: number, height: number) {
  const element = document.createElement("canvas");
  element.width = width;
  element.height = height;
  const ctx = element.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  return ctx;
}

async function photoSource(url?: string | null) {
  if (!url?.startsWith("https://")) return null;
  const source = imageSizes(url).find(({ width }) => width >= 500)?.url ?? preferredImage(url);
  return loadCanvasImage(source).catch(() => null);
}

function crop(image: HTMLImageElement, width: number, height: number, grayscale?: boolean) {
  const ctx = canvas(
    Math.round((width * resolution) / SIZE),
    Math.round((height * resolution) / SIZE),
  );
  const scale = Math.max(
    ctx.canvas.width / image.naturalWidth,
    ctx.canvas.height / image.naturalHeight,
  );
  const w = image.naturalWidth * scale;
  const h = image.naturalHeight * scale;
  if (grayscale) ctx.filter = "grayscale(1) contrast(1.12)";
  ctx.drawImage(image, (ctx.canvas.width - w) / 2, (ctx.canvas.height - h) / 2, w, h);
  return ctx.canvas;
}

type Lettering = { text: string; size: number; color: string };

export async function renderGuestCover(cover: PlaylistCover, source?: string | null) {
  const [image] = await Promise.all([
    photoSource(source),
    document.fonts.load(font(100), cover.title).catch(() => null),
  ]);
  const ctx = canvas(resolution, resolution);
  ctx.scale(resolution / SIZE, resolution / SIZE);
  function setFont(size: number) {
    ctx.font = font(size);
    ctx.letterSpacing = `${letterSpacing(size)}px`;
  }
  const { photo, art, lines } = await layoutPlaylistCover<HTMLCanvasElement, Lettering>(
    image ? cover : { ...cover, layout: "plain" },
    {
      markPath: AURRAL_MARK_PATH,
      line(text, size, color) {
        setFont(size);
        return { buffer: { text, size, color }, width: ctx.measureText(text).width };
      },
      cap(size) {
        setFont(size);
        return { capTop: 0, capLeft: 0, capHeight: ctx.measureText("H").actualBoundingBoxAscent };
      },
      fitPhoto(width, height, grayscale) {
        if (!image) throw new Error("Missing playlist photo");
        return crop(image, width, height, grayscale);
      },
      jpeg: (photo) => photo.toDataURL("image/jpeg", 0.9).split(",")[1] ?? "",
      sample(photo) {
        const pixels = canvas(SAMPLE, SAMPLE);
        pixels.drawImage(photo, 0, 0, SAMPLE, SAMPLE);
        return pixels.getImageData(0, 0, SAMPLE, SAMPLE).data;
      },
    },
  );
  if (photo) ctx.drawImage(photo, 0, 0, SIZE, SIZE);
  const layer = await loadCanvasImage(
    "data:image/svg+xml;charset=utf-8," + encodeURIComponent(art),
  );
  ctx.drawImage(layer, 0, 0, SIZE, SIZE);
  for (const { input, left, top } of lines) {
    setFont(input.size);
    ctx.fillStyle = input.color;
    ctx.fillText(input.text, left, top + ctx.measureText("H").actualBoundingBoxAscent);
  }
  return ctx.canvas.toDataURL("image/jpeg", 0.9);
}
