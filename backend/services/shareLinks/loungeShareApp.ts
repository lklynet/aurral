import { Hono, type Context } from "hono";
import { createMiddleware } from "hono/factory";
import * as v from "valibot";
import { SHARE_CORS_EXPOSE_HEADERS, shareCorsPreflightHeaders } from "../../../lib/connectCors.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { validate } from "../../middleware/validate.ts";
import { sendViaNode } from "../../routes/shared/sendViaNode.ts";
import { sendAudioFile } from "../audioFileStream.ts";
import { sendFile } from "../fileResponses.ts";
import { getLibraryArtwork } from "../libraryArtwork.ts";
import { LoungeError, loungeService } from "../loungeService.ts";
import { findTrackLyrics } from "../lyricsService.ts";
import { streamSubsonicAudio } from "../subsonicTranscodeService.ts";
import { playsInBrowsers } from "./library.ts";

const notFound = (c: Context<AppEnv>) =>
  c.json({ error: "not_found", message: "This link has expired or was stopped." }, 404);

const guestJoinSchema = v.object({
  code: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(16)),
  displayName: v.optional(v.pipe(v.string(), v.maxLength(60)), "Guest"),
});

const guestQueueSchema = v.object({
  albumId: v.pipe(v.number(), v.integer(), v.minValue(1)),
  trackId: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const guestReorderSchema = v.object({
  entryIds: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
    v.minLength(1),
    v.maxLength(100),
  ),
});

const optionalNonNegIntQuery = (fallback: number) =>
  v.optional(
    v.pipe(
      v.string(),
      v.transform((value) => {
        const parsed = Number.parseInt(value, 10);
        return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
      }),
      v.number(),
    ),
    String(fallback),
  );

const guestSearchQuerySchema = v.object({
  q: v.optional(v.pipe(v.string(), v.maxLength(200)), ""),
  limit: optionalNonNegIntQuery(12),
});

const guestPageQuerySchema = v.object({
  offset: optionalNonNegIntQuery(0),
  limit: optionalNonNegIntQuery(12),
});

const guestArtistsQuerySchema = v.object({
  offset: optionalNonNegIntQuery(0),
  limit: optionalNonNegIntQuery(24),
});

function readGuestToken(c: Context<AppEnv>) {
  const auth = c.req.header("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return c.req.query("guest")?.trim() || null;
}

function readSocketAddress(envValue: unknown) {
  if (!isRecord(envValue) || !isRecord(envValue.incoming) || !isRecord(envValue.incoming.socket)) {
    return null;
  }
  return typeof envValue.incoming.socket.remoteAddress === "string"
    ? envValue.incoming.socket.remoteAddress
    : null;
}

function shareClientIp(c: Context<AppEnv>) {
  const fromVar = c.get("clientIp");
  if (fromVar) return fromVar;
  const forwarded = c.req.header("cf-connecting-ip") || c.req.header("x-forwarded-for") || "";
  const first = forwarded.split(",")[0]?.trim();
  return first || readSocketAddress(c.env) || "unknown";
}

function handleShareLoungeError(c: Context<AppEnv>, error: unknown) {
  if (error instanceof LoungeError) {
    return c.json({ error: error.code, message: error.message }, error.status);
  }
  throw error;
}

export const shareAccessMiddleware = createMiddleware<AppEnv>(async (c, next) => {
  const isLounge = c.req.path.startsWith("/share/lounge/");
  c.header("Access-Control-Allow-Origin", "*");
  c.header("Access-Control-Expose-Headers", SHARE_CORS_EXPOSE_HEADERS);
  c.header("Cache-Control", "no-store");
  c.header("Cross-Origin-Resource-Policy", "cross-origin");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  const loungeWriteMethods = ["POST", "PUT", "DELETE"];
  if (c.req.method === "OPTIONS") {
    for (const [name, value] of Object.entries(shareCorsPreflightHeaders(c.req.path))) {
      c.header(name, value);
    }
    return c.body(null, 204);
  }
  if (
    c.req.method !== "GET" &&
    c.req.method !== "HEAD" &&
    !(isLounge && loungeWriteMethods.includes(c.req.method))
  ) {
    c.header("Allow", isLounge ? "GET, HEAD, POST, PUT, DELETE" : "GET, HEAD");
    return c.json({ error: "method_not_allowed" }, 405);
  }
  await next();
});

export function registerLoungeRoutes(app: Hono<AppEnv>) {
  return app
    .get("/share/lounge/:token", (c) => {
      const info = loungeService.getPublicInfoByToken(c.req.param("token"));
      if (!info) return notFound(c);
      return c.json(info);
    })
    .post("/share/lounge/:token/join", validate("json", guestJoinSchema), (c) => {
      const body = c.req.valid("json");
      try {
        const result = loungeService.joinAsGuest(c.req.param("token"), {
          code: body.code,
          displayName: body.displayName,
          clientIp: shareClientIp(c),
        });
        return c.json(result);
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .post("/share/lounge/:token/leave", (c) => {
      const guestToken = readGuestToken(c);
      if (guestToken) loungeService.leaveAsGuest(c.req.param("token"), guestToken);
      return c.json({ ok: true });
    })
    .get("/share/lounge/:token/time", (c) => {
      try {
        return c.json(loungeService.resolveGuestTime(c.req.param("token"), readGuestToken(c)));
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/events", (c) => {
      const shareToken = c.req.param("token");
      const guestToken = readGuestToken(c);
      if (!guestToken) return c.json({ error: "unauthorized" }, 401);
      const encoder = new TextEncoder();
      let detach: (() => void) | null = null;
      let streamClosed = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const closeStream = () => {
            if (streamClosed) return;
            streamClosed = true;
            try {
              controller.close();
            } catch {}
          };
          const write = (chunk: string) => {
            if (streamClosed) return;
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              closeStream();
              detach?.();
            }
          };
          try {
            detach = loungeService.attachGuestStream(shareToken, guestToken, {
              send: (event, data) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              comment: (text) => write(`: ${text}\n\n`),
              close: closeStream,
            });
          } catch (error) {
            const payload =
              error instanceof LoungeError
                ? { error: error.code, message: error.message }
                : { error: "unauthorized", message: "Your Lounge session is no longer active." };
            write(`event: ended\ndata: ${JSON.stringify(payload)}\n\n`);
            closeStream();
          }
          c.req.raw.signal.addEventListener("abort", () => {
            closeStream();
            detach?.();
          });
        },
        cancel() {
          streamClosed = true;
          detach?.();
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    })
    .get("/share/lounge/:token/search", validate("query", guestSearchQuerySchema), (c) => {
      const { q, limit } = c.req.valid("query");
      try {
        return c.json(
          loungeService.searchLibraryAsGuest(c.req.param("token"), readGuestToken(c), q, limit),
        );
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/albums", validate("query", guestPageQuerySchema), (c) => {
      const { offset, limit } = c.req.valid("query");
      try {
        return c.json(
          loungeService.getGuestRecentAlbums(
            c.req.param("token"),
            readGuestToken(c),
            offset,
            limit,
          ),
        );
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/artists", validate("query", guestArtistsQuerySchema), (c) => {
      const { offset, limit } = c.req.valid("query");
      try {
        return c.json(
          loungeService.getGuestArtists(c.req.param("token"), readGuestToken(c), offset, limit),
        );
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/artists/:artistId/albums", (c) => {
      const artistId = Number.parseInt(c.req.param("artistId"), 10);
      if (!Number.isSafeInteger(artistId) || artistId < 1) return notFound(c);
      try {
        return c.json(
          loungeService.getGuestArtistAlbums(c.req.param("token"), readGuestToken(c), artistId),
        );
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/albums/:albumId", (c) => {
      const albumId = Number.parseInt(c.req.param("albumId"), 10);
      if (!Number.isSafeInteger(albumId) || albumId < 1) return notFound(c);
      try {
        return c.json(
          loungeService.getGuestAlbumDetail(c.req.param("token"), readGuestToken(c), albumId),
        );
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .post("/share/lounge/:token/queue", validate("json", guestQueueSchema), (c) => {
      const body = c.req.valid("json");
      try {
        const result = loungeService.enqueueAsGuest(c.req.param("token"), readGuestToken(c), body);
        return c.json(result, 201);
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .put("/share/lounge/:token/queue/reorder", validate("json", guestReorderSchema), (c) => {
      const body = c.req.valid("json");
      try {
        const result = loungeService.reorderQueueAsGuest(
          c.req.param("token"),
          readGuestToken(c),
          body.entryIds,
        );
        return c.json(result);
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .delete("/share/lounge/:token/queue/:entryId", (c) => {
      try {
        const result = loungeService.removeQueuedTrackAsGuest(
          c.req.param("token"),
          readGuestToken(c),
          c.req.param("entryId"),
        );
        return c.json(result);
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/stream/:entryId", async (c) => {
      try {
        const resolved = loungeService.resolveGuestStreamEntry(
          c.req.param("token"),
          readGuestToken(c),
          c.req.param("entryId"),
        );
        if (!resolved) return notFound(c);
        // Android Chrome estimates FLAC seek offsets without a seektable and
        // lands seconds off, so serve those guests the cached MP4 copy
        // (stream copy, accurate sample-table seeks) instead of raw FLAC.
        const userAgent = c.req.header("user-agent") || "";
        const isAndroidChrome = /Android/i.test(userAgent) && /Chrome\//i.test(userAgent);
        const isFlac = String(resolved.file.format || "").toLowerCase() === "flac";
        let served: Awaited<ReturnType<typeof sendViaNode>>;
        if (isAndroidChrome && isFlac) {
          served = await sendViaNode(c, streamSubsonicAudio, resolved.file.path, {
            format: "mp4",
            maxBitRate: 0,
          });
        } else if (playsInBrowsers(resolved.file)) {
          served = await sendViaNode(c, sendAudioFile, resolved.file.path);
        } else {
          served = await sendViaNode(c, streamSubsonicAudio, resolved.file.path, {
            format: "flac",
            maxBitRate: 0,
          });
        }
        return served || notFound(c);
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/artwork/:albumId", async (c) => {
      try {
        const albumId = Number(c.req.param("albumId"));
        const allowed = loungeService.resolveGuestArtworkAlbum(
          c.req.param("token"),
          readGuestToken(c),
          albumId,
        );
        if (!allowed) return notFound(c);
        const width = Number(c.req.query("w") ?? "") || 0;
        const art = await getLibraryArtwork("album", String(albumId), width, { localOnly: true });
        if (!art) return notFound(c);
        const sent = await sendViaNode(c, sendFile, art.filePath, {
          contentType: art.contentType,
          dotfiles: "deny",
        });
        return sent || notFound(c);
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    })
    .get("/share/lounge/:token/lyrics/:entryId", async (c) => {
      try {
        const resolved = loungeService.resolveGuestStreamEntry(
          c.req.param("token"),
          readGuestToken(c),
          c.req.param("entryId"),
        );
        if (!resolved) return notFound(c);
        const lyrics = await findTrackLyrics({
          artist: resolved.entry.artist,
          title: resolved.entry.title,
          album: resolved.entry.album || null,
          filePath: resolved.file.path,
          durationSec: resolved.entry.durationMs ? resolved.entry.durationMs / 1000 : null,
        });
        return c.json({ lyrics });
      } catch (error) {
        return handleShareLoungeError(c, error);
      }
    });
}

export function createLoungeShareApp() {
  const app = new Hono<AppEnv>({ strict: false }).use(shareAccessMiddleware);
  return registerLoungeRoutes(app)
    .notFound(notFound)
    .onError((error, c) => {
      if (error instanceof LoungeError) {
        return c.json({ error: error.code, message: error.message }, error.status);
      }
      throw error;
    });
}
