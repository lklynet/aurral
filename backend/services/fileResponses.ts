import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import send from "send";
import { asAppError } from "../../lib/errors.ts";

const MISSING_FILE_CODES = new Set<string | number | undefined>([
  "ENOENT",
  "ENOTDIR",
  "EISDIR",
  "ENAMETOOLONG",
]);

export function respondToUnavailableFile(res: ServerResponse, error: unknown) {
  const code = asAppError(error)?.code;
  if (code !== "ENOTCONN" && code !== "ESTALE") return false;
  if (res.destroyed) return true;
  res.writeHead(503, {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
  });
  res.end("File storage unavailable");
  return true;
}

export function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  { contentType, dotfiles = "allow" }: { contentType?: string; dotfiles?: "allow" | "deny" } = {},
) {
  const absolutePath = path.resolve(filePath);
  return sendFrom(req, res, path.dirname(absolutePath), encodeURI(path.basename(absolutePath)), {
    contentType,
    dotfiles,
  });
}

const IGNORED_FILE_STATUSES = new Set<number | undefined>([400, 403, 404]);

function handleSendError(
  res: ServerResponse,
  error: unknown,
  resolve: (sent: boolean) => void,
  reject: (error: unknown) => void,
) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const failure = asAppError(error);
  if (failure?.status === 412 || failure?.status === 416) {
    res.statusCode = failure.status;
    res.end();
    return;
  }
  if (respondToUnavailableFile(res, error)) {
    resolve(true);
    return;
  }
  if (IGNORED_FILE_STATUSES.has(failure?.status) || MISSING_FILE_CODES.has(failure?.code)) {
    resolve(false);
    return;
  }
  reject(error);
}

export function sendFrom(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  pathname: string,
  { contentType, ...options }: send.SendOptions & { contentType?: string } = {},
) {
  if (res.destroyed) return Promise.resolve(true);
  return new Promise<boolean>((resolve, reject) => {
    res.once("close", () => resolve(true));
    send(req, pathname, { ...options, root })
      .on("headers", () => {
        if (contentType) res.setHeader("Content-Type", contentType);
      })
      .on("directory", () => resolve(false))
      .on("error", (error: unknown) => handleSendError(res, error, resolve, reject))
      .pipe(res);
  });
}
