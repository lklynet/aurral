// Run in a disposable directory containing only the built frontend in dist/.
import { createServer, request } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { join, extname } from "node:path";
import { connect } from "node:net";
const upstream = { host: "127.0.0.1", port: Number(process.env.EDEN_API) };
if (!upstream.port) throw Error("Set EDEN_API to the Eden API port on loopback");
const types = {
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".css": "text/css",
  ".html": "text/html",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
};
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://127.0.0.1");
  if (pathname.startsWith("/api/") || pathname === "/sso/callback") {
    const proxy = request(
      { ...upstream, path: req.url, method: req.method, headers: req.headers },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    proxy.on("error", () => res.destroy());
    res.on("close", () => proxy.destroy());
    req.pipe(proxy);
    return;
  }
  let file = join("dist", pathname);
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) file = "dist/index.html";
  res.setHeader("Content-Type", types[extname(file)] || "application/octet-stream");
  createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
});
server.on("upgrade", (req, socket, head) => {
  if (!req.url.startsWith("/ws?")) return socket.destroy();
  const api = connect(upstream, () => {
    api.write("GET " + req.url + " HTTP/1.1\r\n");
    for (let i = 0; i < req.rawHeaders.length; i += 2)
      api.write(req.rawHeaders[i] + ": " + req.rawHeaders[i + 1] + "\r\n");
    api.write("\r\n");
    api.write(head);
    api.pipe(socket).pipe(api);
  });
  api.on("error", () => socket.destroy());
  socket.on("error", () => api.destroy());
});
server.listen(Number(process.env.EDEN_PORT), "127.0.0.1", () =>
  console.log("Eden proxy ready", server.address().port),
);
