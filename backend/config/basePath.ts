import type { IncomingMessage, RequestListener } from "node:http";

export function parseBasePath(raw = "") {
  const prefix = raw.trim().replace(/^\/*/, "/").replace(/\/+$/, "");
  if (prefix && !/^(\/[A-Za-z0-9._~-]+)+$/.test(prefix)) {
    throw new Error(`BASE_PATH must be a path like /aurral, got "${raw}"`);
  }
  return prefix;
}

export const basePath = parseBasePath(process.env.BASE_PATH);

function stripPrefix(req: IncomingMessage, prefix: string) {
  const url = req.url ?? "/";
  const query = url.indexOf("?");
  const pathname = query === -1 ? url : url.slice(0, query);
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
  req.url = (pathname.slice(prefix.length) || "/") + (query === -1 ? "" : url.slice(query));
  return true;
}

const prefixed = (prefix: string, value: unknown) =>
  typeof value === "string" && value.startsWith("/") && !value.startsWith("//")
    ? prefix + value
    : value;

export function withBasePath(listener: RequestListener, prefix: string): RequestListener {
  if (!prefix) return listener;
  return (req, res) => {
    if (!stripPrefix(req, prefix)) {
      if (req.url === "/" && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(302, { Location: `${prefix}/` }).end();
      } else {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
      }
      return;
    }
    const { writeHead, setHeader } = res;
    res.setHeader = function (name, value) {
      const isLocation = name.toLowerCase() === "location";
      return setHeader.call(this, name, isLocation ? String(prefixed(prefix, value)) : value);
    };
    Object.defineProperty(res, "writeHead", {
      value(...args: unknown[]): unknown {
        const headers = args.at(-1);
        if (headers && typeof headers === "object" && !Array.isArray(headers)) {
          for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() === "location")
              Reflect.set(headers, key, prefixed(prefix, value));
          }
        }
        return Reflect.apply(writeHead, this, args);
      },
    });
    return listener(req, res);
  };
}

export function stripPrefixOnUpgrade(req: IncomingMessage, prefix: string) {
  if (!stripPrefix(req, prefix)) req.url = "/";
}
