import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import getSharp from "./sharpConfig.ts";
import { requestMediaWorker, shouldOffloadMedia } from "./mediaWorkerClient.ts";

const PLAYLIST_ARTWORK_WEBP_QUALITY = 85;

export async function writePlaylistArtworkWebpFromBuffer(buffer: Buffer, outputPath: string) {
  let image: Buffer;
  if (shouldOffloadMedia()) {
    const encoded = await requestMediaWorker("encodePlaylistArtwork", [
      buffer.toString("base64"),
      PLAYLIST_ARTWORK_WEBP_QUALITY,
    ]);
    image = Buffer.from(encoded, "base64");
  } else {
    const sharp = await getSharp();
    image = await sharp(buffer, { animated: false })
      .rotate()
      .resize(1000, 1000, { fit: "cover" })
      .webp({ quality: PLAYLIST_ARTWORK_WEBP_QUALITY })
      .toBuffer();
  }
  await writePlaylistArtworkBuffer(image, outputPath);
}

export async function writePlaylistArtworkBuffer(buffer: Buffer, outputPath: string) {
  const temporary = `${outputPath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, buffer);
    await fs.rename(temporary, outputPath);
  } finally {
    await fs.unlink(temporary).catch(() => {});
  }
}
