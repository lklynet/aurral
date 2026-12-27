import fs from "node:fs/promises";
import type { Context } from "hono";
import { resizedImageWidth } from "../../../lib/imageSizes.ts";
import { asBodyView } from "../../middleware/bodyView.ts";
import BoundedMap from "../../services/boundedMap.ts";
import { sendFile } from "../../services/fileResponses.ts";
import { resizeImageFile } from "../../services/imageProxyService.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { sendViaNode } from "./sendViaNode.ts";

const resizedCache = new BoundedMap<string, Buffer | null>(256);
const inflightResizes = new Map<string, Promise<Buffer | null>>();

function getCachedResize(key: string, filePath: string, width: number) {
  if (resizedCache.has(key)) {
    const cached = resizedCache.get(key) ?? null;
    resizedCache.set(key, cached);
    return cached;
  }
  const existing = inflightResizes.get(key);
  if (existing) return existing;
  const pending = resizeImageFile(filePath, width)
    .then((resized) => {
      resizedCache.set(key, resized);
      return resized;
    })
    .catch(() => null)
    .finally(() => inflightResizes.delete(key));
  inflightResizes.set(key, pending);
  return pending;
}

export async function sendImageFile<E extends AppEnv>(
  c: Context<E>,
  filePath: string,
  requestedWidth: number,
  options?: Parameters<typeof sendFile>[3],
) {
  const width = resizedImageWidth(requestedWidth);
  const stat = width ? await fs.stat(filePath).catch(() => null) : null;
  if (width && stat?.isFile()) {
    const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}-${width}"`;
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, { ETag: etag });
    const cacheKey = `${filePath}:${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}:${width}`;
    const pending = getCachedResize(cacheKey, filePath, width);
    const resized = pending instanceof Promise ? await pending : pending;
    if (resized) {
      return c.body(asBodyView(resized), 200, { "Content-Type": "image/webp", ETag: etag });
    }
  }
  return sendViaNode(c, sendFile, filePath, options);
}
