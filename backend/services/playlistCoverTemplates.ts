import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Sharp from "sharp";
import getSharp from "./sharpConfig.ts";
import { requestMediaWorker, shouldOffloadMedia } from "./mediaWorkerClient.ts";

export const PLAYLIST_COVER_LAYOUTS = [
  "cover",
  "mix",
  "radio",
  "plain",
  "poster",
  "portrait",
  "duotone",
  "sleeve",
  "archive",
] as const;
export type PlaylistCoverLayout = (typeof PLAYLIST_COVER_LAYOUTS)[number];

const RADIO_MIX_PREFIXES = ["radio-", "artist-"];
const MIX_LAYOUT_IDS = new Set(["on-repeat", "rewind", "rediscover"]);
const MIX_LAYOUT_PREFIXES = ["daily-", "decade-", "blend-", "friend-blend-"];

export function playlistLayoutForMixId(id: string): PlaylistCoverLayout {
  if (RADIO_MIX_PREFIXES.some((prefix) => id.startsWith(prefix))) return "radio";
  if (MIX_LAYOUT_IDS.has(id) || MIX_LAYOUT_PREFIXES.some((prefix) => id.startsWith(prefix)))
    return "mix";
  return "cover";
}

export const PLAYLIST_COVER_COLORS = [
  "#e0533d",
  "#e8913a",
  "#e3c23d",
  "#4f9e5c",
  "#2a9690",
  "#3d74db",
  "#7458d6",
  "#d24f8a",
] as const;

export const isPlaylistCoverColor = (value: unknown): value is number =>
  Number.isInteger(value) &&
  typeof value === "number" &&
  value >= 0 &&
  value < PLAYLIST_COVER_COLORS.length;

export function playlistCoverColorFor(seed: string) {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return hash % PLAYLIST_COVER_COLORS.length;
}

const SIZE = 1000;
const INSET = 50;
const SYNC_BADGE_SPACE = 200;
const LEFT_TITLE_WIDTH = SIZE - INSET - SYNC_BADGE_SPACE;
const ASSETS = fileURLToPath(new URL("../assets/", import.meta.url));
const FONT_FILE = path.join(ASSETS, "playlist-fonts/Archivo-Black.ttf");
export const PLAYLIST_COVER_FONT = "Archivo, Black";
const MARK_PATH =
  fs.readFileSync(path.join(ASSETS, "aurral-mark.svg"), "utf8").match(/ d="([^"]+)"/)?.[1] ?? "";

type Rgb = [number, number, number];
type SharpModule = typeof Sharp;
type Line = { buffer: Buffer; width: number };
type TitleBlock = {
  lines: Line[];
  lead: number;
  capTop: number;
  capLeft: number;
  capHeight: number;
};

const xml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const toHex = (rgb: Rgb) =>
  `#${rgb
    .map((value) =>
      Math.round(clamp(value, 0, 255))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
const fromHex = (hex: string): Rgb => [
  parseInt(hex.slice(1, 3), 16),
  parseInt(hex.slice(3, 5), 16),
  parseInt(hex.slice(5, 7), 16),
];

function luminance(rgb: Rgb) {
  const [r, g, b] = rgb.map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function contrast(a: Rgb, b: Rgb) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

function toHsl([red, green, blue]: Rgb): Rgb {
  const r = red / 255;
  const g = green / 255;
  const b = blue / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  if (max === min) return [0, 0, lightness];
  const delta = max - min;
  const saturation = lightness > 0.5 ? delta / (2 - max - min) : delta / (max + min);
  let hue: number;
  if (max === r) hue = (g - b) / delta + (g < b ? 6 : 0);
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  return [hue / 6, saturation, lightness];
}

function fromHsl(hue: number, saturation: number, lightness: number): Rgb {
  const chroma = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number) => {
    const k = (offset + hue * 12) % 12;
    return (lightness - chroma * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return [channel(0), channel(8), channel(4)];
}

const SAMPLE = 64;

async function samplePhotoColors(sharp: SharpModule, photo: Buffer) {
  const data = await sharp(photo)
    .resize(SAMPLE, SAMPLE, { fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer();
  const pixel = (index: number): Rgb => [
    data[index * 3] ?? 0,
    data[index * 3 + 1] ?? 0,
    data[index * 3 + 2] ?? 0,
  ];
  const region = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    shadeOpacity = 0,
    shadeHeight = 0.56,
  ) => {
    const sum: Rgb = [0, 0, 0];
    const luminances: number[] = [];
    for (let y = Math.floor(y0 * SAMPLE); y < y1 * SAMPLE; y++) {
      const factor =
        shadeOpacity > 0 ? 1 - shadeOpacity * Math.max(0, 1 - y / SAMPLE / shadeHeight) : 1;
      for (let x = Math.floor(x0 * SAMPLE); x < x1 * SAMPLE; x++) {
        const [r, g, b] = pixel(y * SAMPLE + x);
        const rgb: Rgb = [r * factor, g * factor, b * factor];
        sum[0] += rgb[0];
        sum[1] += rgb[1];
        sum[2] += rgb[2];
        luminances.push(luminance(rgb));
      }
    }
    luminances.sort((a, b) => a - b);
    const count = luminances.length || 1;
    const at = (fraction: number) =>
      luminances[Math.min(count - 1, Math.floor(count * fraction))] ?? 0;
    return {
      average: [sum[0] / count, sum[1] / count, sum[2] / count] as Rgb,
      low: at(0.15),
      high: at(0.85),
    };
  };
  const bins = Array.from({ length: 12 }, () => ({ weight: 0, x: 0, y: 0, saturation: 0 }));
  for (let index = 0; index < SAMPLE * SAMPLE; index++) {
    const [hue, saturation, lightness] = toHsl(pixel(index));
    if (saturation < 0.2 || lightness < 0.12 || lightness > 0.9) continue;
    const weight = saturation * (1 - Math.abs(lightness - 0.5) * 1.4);
    const bin = bins[Math.floor(hue * 12) % 12];
    if (!bin) continue;
    bin.weight += weight;
    bin.x += Math.cos(hue * 2 * Math.PI) * weight;
    bin.y += Math.sin(hue * 2 * Math.PI) * weight;
    bin.saturation += saturation * weight;
  }
  return {
    titleRegion: (shadeOpacity = 0, shadeHeight = 0.56) =>
      region(0, 0, 0.85, 0.35, shadeOpacity, shadeHeight),
    markBackground: region(0.86, 0.9, 0.98, 0.98).average,
    hues: bins
      .filter((bin) => bin.weight > SAMPLE * SAMPLE * 0.015)
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 2)
      .map((bin) => ({
        hue: (Math.atan2(bin.y, bin.x) / (2 * Math.PI) + 1) % 1,
        saturation: bin.saturation / bin.weight,
      })),
  };
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const prefersLight = (background: Rgb) =>
  contrast(WHITE, background) >= contrast(BLACK, background);

const contrastLuminance = (a: number, b: number) =>
  (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

export function pickTitleColor(
  hues: { hue: number; saturation: number }[],
  background: Rgb,
  guardLuminance?: number,
) {
  const light = prefersLight(background);
  for (const { hue, saturation } of hues) {
    const tint = clamp(saturation * 1.15, 0.55, 0.9);
    for (const lightness of light ? [0.7, 0.78, 0.86, 0.93] : [0.32, 0.24, 0.16, 0.1]) {
      const rgb = fromHsl(hue, tint, lightness);
      if (contrast(rgb, background) < 4.5) continue;
      if (guardLuminance != null && contrastLuminance(luminance(rgb), guardLuminance) < 3.2)
        continue;
      return toHex(rgb);
    }
  }
  return light ? "#ffffff" : "#000000";
}

const markColor = (background: Rgb) => (prefersLight(background) ? "#ffffff" : "#000000");

function mark(color: string, width = 84) {
  const scale = width / 650;
  const height = 485 * scale;
  return `<g transform="translate(${SIZE - INSET - width} ${SIZE - INSET - height}) scale(${scale})"><path d="${MARK_PATH}" fill="${color}"/></g>`;
}

function wavePath(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  amplitude: number,
  waves: number,
) {
  const steps = 80;
  const points: string[] = [];
  const edge = (t: number) => amplitude * Math.sin(t * waves * 2 * Math.PI);
  for (let i = 0; i <= steps; i++)
    points.push(
      `${(x1 + edge(i / steps)).toFixed(1)} ${(y0 + ((y1 - y0) * i) / steps).toFixed(1)}`,
    );
  for (let i = steps; i >= 0; i--)
    points.push(
      `${(x0 - edge(i / steps)).toFixed(1)} ${(y0 + ((y1 - y0) * i) / steps).toFixed(1)}`,
    );
  return `M${points.join("L")}Z`;
}

const svg = (body: string) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${body}</svg>`,
  );

function createTypesetter(sharp: SharpModule) {
  const rendered = new Map<string, Promise<Line>>();
  const line = (text: string, size: number, color: string) => {
    const key = `${size}:${color}:${text}`;
    let result = rendered.get(key);
    if (!result) {
      result = sharp({
        text: {
          text: `<span foreground="${color}" letter_spacing="${Math.round(-0.035 * size * 1024)}">${xml(text)}</span>`,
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

  const wrap = async (
    words: string[],
    size: number,
    color: string,
    maxWidth: number,
    split: boolean,
  ) => {
    const lines: string[] = [];
    let current = "";
    let overflow = false;
    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      if ((await line(next, size, color)).width <= maxWidth) {
        current = next;
        continue;
      }
      if (current) lines.push(current);
      current = word;
      if ((await line(word, size, color)).width <= maxWidth) continue;
      if (!split) overflow = true;
      else {
        let piece = "";
        for (const char of Array.from(word)) {
          if (piece && (await line(piece + char, size, color)).width > maxWidth) {
            lines.push(piece);
            piece = "";
          }
          piece += char;
        }
        current = piece;
      }
    }
    if (current) lines.push(current);
    return { lines, overflow };
  };

  return async function typeset(
    title: string,
    options: { size: number; maxWidth: number; maxLines: number; color: string; upper?: boolean },
  ): Promise<TitleBlock> {
    const text = options.upper ? title.toLocaleUpperCase() : title;
    const words = text.split(/\s+/).filter(Boolean);
    const minimum = Math.round(options.size * 0.55);
    let size = options.size;
    let lines: string[] = [];
    for (;;) {
      const last = size <= minimum;
      const result = await wrap(words, size, options.color, options.maxWidth, last);
      lines = result.lines;
      if (last || (!result.overflow && lines.length <= options.maxLines)) break;
      size = Math.max(minimum, Math.round(size * 0.9));
    }
    if (lines.length > options.maxLines) {
      lines = lines.slice(0, options.maxLines);
      let tail = lines.at(-1) ?? "";
      while (tail && (await line(`${tail}…`, size, options.color)).width > options.maxWidth)
        tail = Array.from(tail).slice(0, -1).join("").trimEnd();
      lines[lines.length - 1] = `${tail}…`;
    }
    const cap = await sharp({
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
      lines: await Promise.all(lines.map((text) => line(text, size, options.color))),
      lead: Math.round(size * 0.95),
      capTop: -(cap.info.trimOffsetTop ?? 0),
      capLeft: -(cap.info.trimOffsetLeft ?? 0),
      capHeight: cap.info.height,
    };
  };
}

const placeLeft = (block: TitleBlock, x: number, y: number) =>
  block.lines.map((line, index) => ({
    input: line.buffer,
    left: Math.round(x - block.capLeft),
    top: Math.round(y - block.capTop + index * block.lead),
  }));

const placeCentred = (block: TitleBlock, y: number) =>
  block.lines.map((line, index) => ({
    input: line.buffer,
    left: Math.round((SIZE - line.width) / 2),
    top: Math.round(y - block.capTop + index * block.lead),
  }));

const blockHeight = (block: TitleBlock) => block.capHeight + block.lead * (block.lines.length - 1);

type Typeset = ReturnType<typeof createTypesetter>;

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

async function drawCover(sharp: SharpModule, typeset: Typeset, title: string, image: Buffer) {
  const photo = await fitPhoto(sharp, image, SIZE, SIZE);
  const colors = await samplePhotoColors(sharp, photo);
  const raw = colors.titleRegion(0);
  const meanLuminance = luminance(raw.average);
  let shadeOpacity =
    (meanLuminance >= 0.06 && meanLuminance < 0.45) || (meanLuminance < 0.06 && raw.high >= 0.25)
      ? 0.62
      : 0;
  let shadeHeight = 0.56;
  let active = shadeOpacity > 0 ? colors.titleRegion(shadeOpacity, shadeHeight) : raw;
  const light = prefersLight(active.average);
  let guard = light ? active.high : active.low;
  let color = pickTitleColor(colors.hues, active.average, guard);
  if (light && contrastLuminance(luminance(fromHex(color)), guard) < 3.2) {
    shadeOpacity = 0.82;
    shadeHeight = 0.78;
    active = colors.titleRegion(shadeOpacity, shadeHeight);
    guard = active.high;
    color = pickTitleColor(colors.hues, active.average, guard);
  }
  const shade =
    shadeOpacity > 0
      ? `<defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="${shadeOpacity}"/><stop offset="1" stop-color="#000" stop-opacity="0"/></linearGradient></defs><rect width="${SIZE}" height="${SIZE * shadeHeight}" fill="url(#s)"/>`
      : "";
  const block = await typeset(title, {
    size: 168,
    maxWidth: LEFT_TITLE_WIDTH,
    maxLines: 2,
    color,
  });
  return sharp(photo)
    .composite([
      { input: svg(shade + mark(markColor(colors.markBackground))) },
      ...placeLeft(block, INSET, INSET),
    ])
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawMix(sharp: SharpModule, typeset: Typeset, title: string, image: Buffer) {
  const [x0, y0, x1, y1] = [96, 236, 904, 936];
  const width = x1 - x0 + 60;
  const photo = await fitPhoto(sharp, image, width, y1 - y0);
  const colors = await samplePhotoColors(sharp, photo);
  const block = await typeset(title, {
    size: 112,
    maxWidth: LEFT_TITLE_WIDTH,
    maxLines: 1,
    color: pickTitleColor(colors.hues, [0, 0, 0]),
  });
  const art = svg(
    `<rect width="${SIZE}" height="${SIZE}" fill="#000"/><defs><clipPath id="w"><path d="${wavePath(x0, y0, x1, y1, 22, 3.5)}"/></clipPath></defs><image clip-path="url(#w)" href="data:image/jpeg;base64,${photo.toString("base64")}" x="${x0 - 30}" y="${y0}" width="${width}" height="${y1 - y0}"/>${mark("#ffffff", 76)}`,
  );
  return sharp(art)
    .composite(placeLeft(block, INSET, INSET))
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawRadio(sharp: SharpModule, typeset: Typeset, title: string, image: Buffer) {
  const photo = await fitPhoto(sharp, image, SIZE, SIZE, true);
  const colors = await samplePhotoColors(sharp, photo);
  const block = await typeset(title, {
    size: 104,
    maxWidth: 640,
    maxLines: 2,
    color: "#ffffff",
    upper: true,
  });
  const width = Math.max(...block.lines.map((line) => line.width)) + 150;
  const height = blockHeight(block) + 104;
  const x0 = (SIZE - width) / 2;
  const y0 = 56;
  const label = `<path d="${wavePath(x0, y0, x0 + width, y0 + height, 16, 1.5)}" fill="#000"/>`;
  return sharp(photo)
    .composite([
      { input: svg(label + mark(markColor(colors.markBackground))) },
      ...placeCentred(block, y0 + 52),
    ])
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawPoster(
  sharp: SharpModule,
  typeset: Typeset,
  title: string,
  image: Buffer,
  color: number,
  round: boolean,
) {
  const [hue] = toHsl(fromHex(PLAYLIST_COVER_COLORS[color] ?? PLAYLIST_COVER_COLORS[0]));
  const fill = toHex(fromHsl(hue, 0.92, 0.72));
  const block = await typeset(title, {
    size: 174,
    maxWidth: LEFT_TITLE_WIDTH,
    maxLines: 2,
    color: "#101012",
  });
  const top = blockHeight(block) + INSET * 2;
  const width = round ? SIZE - 110 : SIZE;
  const height = round ? width : SIZE - top;
  const photo = await fitPhoto(sharp, image, width, height, !round);
  const mask = round
    ? `<circle cx="500" cy="${top + width / 2}" r="${width / 2}"/>`
    : `<path d="M0 ${top + 36} L${SIZE} ${top - 36} V${SIZE} H0Z"/>`;
  const art = svg(
    `<rect width="100%" height="100%" fill="${fill}"/><defs><clipPath id="photo">${mask}</clipPath></defs><image clip-path="url(#photo)" href="data:image/jpeg;base64,${photo.toString("base64")}" x="${(SIZE - width) / 2}" y="${round ? top : top - 36}" width="${width}" height="${round ? height : height + 36}" preserveAspectRatio="xMidYMid slice"/>${mark(round ? "#101012" : "#ffffff")}`,
  );
  return sharp(art)
    .composite(placeLeft(block, INSET, INSET))
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawDuotone(
  sharp: SharpModule,
  typeset: Typeset,
  title: string,
  image: Buffer,
  color: number,
) {
  const photo = await fitPhoto(sharp, image, SIZE, SIZE, true);
  const [hue] = toHsl(fromHex(PLAYLIST_COVER_COLORS[color] ?? PLAYLIST_COVER_COLORS[0]));
  const tint = toHex(fromHsl(hue, 0.72, 0.34));
  const block = await typeset(title, {
    size: 164,
    maxWidth: LEFT_TITLE_WIDTH,
    maxLines: 2,
    color: "#ffffff",
  });
  const overlay = svg(
    `<defs><linearGradient id="d" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${tint}" stop-opacity="0.62"/><stop offset="0.55" stop-color="${tint}" stop-opacity="0.38"/><stop offset="1" stop-color="#000000" stop-opacity="0.88"/></linearGradient></defs><rect width="${SIZE}" height="${SIZE}" fill="url(#d)"/>${mark("#ffffff")}`,
  );
  const y = SIZE - INSET - blockHeight(block);
  return sharp(photo)
    .composite([{ input: overlay }, ...placeLeft(block, INSET, y)])
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawSleeve(
  sharp: SharpModule,
  typeset: Typeset,
  title: string,
  image: Buffer,
  color: number,
) {
  const [hue] = toHsl(fromHex(PLAYLIST_COVER_COLORS[color] ?? PLAYLIST_COVER_COLORS[0]));
  const accent = toHex(fromHsl(hue, 0.78, 0.66));
  const block = await typeset(title, {
    size: 108,
    maxWidth: LEFT_TITLE_WIDTH,
    maxLines: 2,
    color: "#ffffff",
  });
  const top = blockHeight(block) + INSET * 2;
  const artSize = Math.min(SIZE - INSET * 2, SIZE - top - INSET);
  const photo = await fitPhoto(sharp, image, artSize, artSize);
  const artX = Math.round((SIZE - artSize) / 2);
  const artY = SIZE - INSET - artSize;
  const art = svg(
    `<rect width="${SIZE}" height="${SIZE}" fill="#09090b"/><rect x="18" y="18" width="${SIZE - 36}" height="${SIZE - 36}" fill="none" stroke="${accent}" stroke-opacity="0.35" stroke-width="3"/><image href="data:image/jpeg;base64,${photo.toString("base64")}" x="${artX}" y="${artY}" width="${artSize}" height="${artSize}" preserveAspectRatio="xMidYMid slice"/>${mark("#ffffff", 68)}`,
  );
  return sharp(art)
    .composite(placeLeft(block, INSET, INSET))
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawArchive(sharp: SharpModule, typeset: Typeset, title: string, image: Buffer) {
  const block = await typeset(title, {
    size: 128,
    maxWidth: LEFT_TITLE_WIDTH,
    maxLines: 2,
    color: "#ffffff",
  });
  const top = blockHeight(block) + INSET * 2;
  const artW = SIZE - INSET * 2;
  const artH = SIZE - top - INSET;
  const photo = await fitPhoto(sharp, image, artW, artH, true);
  const art = svg(
    `<rect width="${SIZE}" height="${SIZE}" fill="#101012"/><image href="data:image/jpeg;base64,${photo.toString("base64")}" x="${INSET}" y="${top}" width="${artW}" height="${artH}" preserveAspectRatio="xMidYMid slice"/>${mark("#ffffff", 72)}`,
  );
  return sharp(art)
    .composite(placeLeft(block, INSET, INSET))
    .webp({ quality: 85 })
    .toBuffer();
}

async function drawPlain(sharp: SharpModule, typeset: Typeset, title: string, color: number) {
  const fill = fromHex(PLAYLIST_COVER_COLORS[color] ?? PLAYLIST_COVER_COLORS[0]);
  const [hue, saturation, lightness] = toHsl(fill);
  const sheet = toHex(fromHsl(hue, saturation, lightness - 0.14));
  const ink = toHex(luminance(fill) > 0.4 ? fromHsl(hue, 0.6, 0.18) : fromHsl(hue, 0.7, 0.93));
  const block = await typeset(title, { size: 168, maxWidth: 600, maxLines: 4, color: ink });
  const art = svg(
    `<rect width="${SIZE}" height="${SIZE}" fill="${toHex(fill)}"/><path d="${wavePath(150, 0, 850, SIZE, 24, 4)}" fill="${sheet}"/>${mark(ink)}`,
  );
  return sharp(art)
    .composite(placeCentred(block, (SIZE - blockHeight(block)) / 2))
    .webp({ quality: 85 })
    .toBuffer();
}

function drawArtworkLayout(
  sharp: SharpModule,
  typeset: Typeset,
  text: string,
  imageBuffer: Buffer,
  layout: PlaylistCoverLayout,
  color: number,
) {
  switch (layout) {
    case "duotone":
      return drawDuotone(sharp, typeset, text, imageBuffer, color);
    case "sleeve":
      return drawSleeve(sharp, typeset, text, imageBuffer, color);
    case "archive":
      return drawArchive(sharp, typeset, text, imageBuffer);
    case "poster":
    case "portrait":
      return drawPoster(sharp, typeset, text, imageBuffer, color, layout === "portrait");
    case "mix":
      return drawMix(sharp, typeset, text, imageBuffer);
    case "radio":
      return drawRadio(sharp, typeset, text, imageBuffer);
    case "cover":
    case "plain":
      return drawCover(sharp, typeset, text, imageBuffer);
  }
}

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
  const typeset = createTypesetter(sharp);
  const text = title.trim() || "Untitled";
  if (!imageBuffer || layout === "plain") return drawPlain(sharp, typeset, text, color);
  return drawArtworkLayout(sharp, typeset, text, imageBuffer, layout, color);
}
