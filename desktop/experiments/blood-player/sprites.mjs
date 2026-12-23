// Render the same SVGs as the browser once at build time for Metal's RGBA image API.
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { chromium } = createRequire(new URL("../../../package.json", import.meta.url))("playwright");
const { default: icons } = await import(pathToFileURL(resolve(process.argv[2])).href);
const output = resolve(process.argv[3]);
mkdirSync(output, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const [name, svg] of Object.entries(icons)) {
    const bytes = await page.evaluate(async (source) => {
      const image = new globalThis.Image();
      image.src =
        "data:image/svg+xml," + encodeURIComponent(source.replaceAll("currentColor", "#fff"));
      await image.decode();
      const canvas = globalThis.document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      const h = (64 * image.height) / image.width;
      ctx.drawImage(image, 0, (64 - h) / 2, 64, h);
      return Array.from(ctx.getImageData(0, 0, 64, 64).data);
    }, svg);
    writeFileSync(resolve(output, name + ".rgba"), Buffer.from(bytes));
  }
} finally {
  await browser.close();
}
