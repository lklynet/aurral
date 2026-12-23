await import(new URL("./colors.js", import.meta.url).href);
const { default: icons } = await import(new URL("./icons.js", import.meta.url).href);
const { decodeHalf, linToSrgbByte } = await import(new URL("./render.js", import.meta.url).href);
const { document, Image, createImageBitmap } = globalThis;
const canvas = document.querySelector("#media");
const base = canvas.getContext("2d");
const overlay = document.querySelector("#media-overlay").getContext("2d");
const cache = new Map(),
  symbols = new Map(),
  decoder = new TextDecoder();
function artwork(id, headers, draw) {
  if (!id || cache.has(id)) return cache.get(id);
  cache.set(id, null);
  const path = globalThis.AurralPages.art(id);
  void fetch("/api" + path, { headers })
    .then(async (r) => {
      if (!r.ok) return;
      const image = await createImageBitmap(await r.blob());
      if (cache.size > 200) {
        const oldest = cache.keys().next().value;
        cache.get(oldest)?.close();
        cache.delete(oldest);
      }
      cache.set(id, image);
      draw();
    })
    .catch(() => cache.delete(id));
}
export function wash(id) {
  const image = cache.get(id);
  if (!image) return 0;
  const sample = document.createElement("canvas");
  sample.width = sample.height = 64;
  const context = sample.getContext("2d");
  context.drawImage(image, 0, 0, 64, 64);
  const pixels = context.getImageData(0, 0, 64, 64).data;
  return [
    globalThis.artworkWash(pixels),
    globalThis.artworkGlow(pixels),
    globalThis.artworkAccent(pixels),
  ].join("\t");
}
function symbol(name, color, draw) {
  const key = name + color;
  if (!icons[name] || symbols.has(key)) return symbols.get(key);
  const image = new Image();
  image.onload = draw;
  image.src =
    "data:image/svg+xml," +
    encodeURIComponent(
      icons[name]
        .replaceAll("currentColor", color)
        .replace(
          'fill="none"',
          name === "heart.fill" || name === "play.fill" ? 'fill="' + color + '"' : 'fill="none"',
        ),
    );
  symbols.set(key, image);
  return image;
}
function clip(frame, data, p, stride) {
  const flags = stride === 64 ? data.getUint32(p + 60, true) : 0;
  let slot = -1;
  if (flags & 32) slot = flags >>> 16;
  if (stride === 48 && data.getUint8(p + 42) & 64) slot = data.getUint32(p + 16, true);
  if (slot < 0) return new Float32Array(data.buffer, data.byteOffset + p + 16, 4);
  if (slot >= frame.clipCount) return [0, 0, -1, -1];
  return new Float32Array(frame.clips.buffer, frame.clips.byteOffset + slot * 32, 8);
}
function imageRadius(data, p, width) {
  const id = data.getUint32(p + 56, true);
  if (width > 70 && width !== 328 && id >= 1e9 && (id < 1.5e9 || (id >= 1.6e9 && id < 1.7e9)))
    return width / 2;
  return width > 70 ? 8 : 4;
}
function layer(data, p, stride) {
  return stride === 48 && data.getUint8(p + 42) & 128 ? overlay : base;
}
function plane(frame, bytes, stride, resolve) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let p = 0; p < bytes.length; p += stride) {
    const [x, y, w, h] = new Float32Array(bytes.buffer, bytes.byteOffset + p, 4);
    const [l, t, c, d, ...radii] = clip(frame, data, p, stride);
    if (c < 0) continue;
    if (y + h < 0 || y > canvas.clientHeight) continue;
    const [image, size] = resolve(data, p);
    if (!image || image.complete === false) continue;
    // Blood paints its modal backdrop between the base and overlay canvases.
    const ctx = layer(data, p, stride);
    ctx.save();
    if (c > 0 && d > 0) {
      ctx.beginPath();
      ctx.roundRect(l, t, c, d, radii.length ? radii : 0);
      ctx.clip();
    }
    if (size) {
      const height = (size * image.height) / image.width;
      ctx.drawImage(image, x + (w - size) / 2, y + (h - height) / 2, size, height);
    } else {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, imageRadius(data, p, w));
      ctx.clip();
      const scale = Math.max(w / image.width, h / image.height);
      const width = image.width * scale,
        height = image.height * scale;
      ctx.drawImage(image, x + (w - width) / 2, y + (h - height) / 2, width, height);
    }
    ctx.restore();
  }
}
// The SDK streams StrokeInst records to the browser but omits their paint pass.
function paintStrokes(frame) {
  if (!frame.strokeCount) return;
  const bytes = frame.strokes;
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const half = (offset) => decodeHalf(data.getUint16(offset, true));
  for (let p = 0; p < bytes.length; p += 64) {
    const [x, y, cx, cy, u, v, r] = new Float32Array(bytes.buffer, bytes.byteOffset + p, 7);
    const flags = data.getUint32(p + 56, true),
      kind = data.getUint32(p + 60, true);
    const a = half(p + 46);
    if (!(a > 0 && r > 0)) continue;
    const ctx = flags & 4 ? overlay : base;
    ctx.save();
    const slot = data.getUint32(p + 48, true);
    if (slot < frame.clipCount) {
      const [l, t, w, h, ...radii] = new Float32Array(
        frame.clips.buffer,
        frame.clips.byteOffset + slot * 32,
        8,
      );
      ctx.beginPath();
      ctx.roundRect(l, t, w, h, radii);
      ctx.clip();
    }
    const color = (offset) => linToSrgbByte(half(p + offset) / a);
    ctx.strokeStyle = "rgba(" + [color(40), color(42), color(44), a].join(",") + ")";
    ctx.lineWidth = 2 * r;
    ctx.lineCap = flags & 1 ? "round" : "butt";
    ctx.beginPath();
    if (kind === 2) ctx.arc(x, y, u, cx, cy, cy < cx);
    else {
      ctx.moveTo(x, y);
      if (kind === 1) ctx.quadraticCurveTo(cx, cy, u, v);
      else ctx.lineTo(u, v);
    }
    ctx.stroke();
    ctx.restore();
  }
}
export function paint(frame, headers, draw) {
  const scale = canvas.width / canvas.clientWidth;
  for (const ctx of [base, overlay]) {
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  paintStrokes(frame);
  plane(frame, frame.images, 64, (data, p) => [
    artwork(data.getUint32(p + 56, true), headers, draw),
  ]);
  plane(frame, frame.icons, 48, (data, p) => {
    const offset = data.getUint32(p + 32, true);
    const name = decoder.decode(frame.text.subarray(offset, offset + data.getUint32(p + 36, true)));
    const color =
      "#" +
      data
        .getUint32(p + 44, false)
        .toString(16)
        .padStart(8, "0");
    return [symbol(name, color, draw), data.getUint16(p + 40, true) / 16];
  });
}
