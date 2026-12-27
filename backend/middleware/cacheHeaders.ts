import { createMiddleware } from "hono/factory";

export const noCache = createMiddleware((c, next) => {
  c.header("Cache-Control", "no-cache, no-store, must-revalidate");
  c.header("Pragma", "no-cache");
  c.header("Expires", "0");
  return next();
});

export const cacheFor = (maxAgeSeconds: number) => {
  const cacheControl = `public, max-age=${maxAgeSeconds}`;
  let cachedSecond = -1;
  let cachedExpires = "";
  return createMiddleware((c, next) => {
    if (c.req.method === "GET") {
      c.header("Cache-Control", cacheControl);
      c.header("Vary", "Accept", { append: true });
      if (maxAgeSeconds > 0) {
        const second = Math.floor(Date.now() / 1000);
        if (second !== cachedSecond) {
          cachedSecond = second;
          cachedExpires = new Date((second + maxAgeSeconds) * 1000).toUTCString();
        }
        c.header("Expires", cachedExpires);
      }
    }
    return next();
  });
};
