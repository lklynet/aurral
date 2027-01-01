import { hasPermission } from "../../../lib/permissions.ts";
import { getRequestListener } from "@hono/node-server";
import { create as contentDisposition } from "content-disposition";
import { Hono, type Context } from "hono";
import * as v from "valibot";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { SHARE_CORS_EXPOSE_HEADERS, shareCorsPreflightHeaders } from "../../../lib/connectCors.ts";
import { asAppError } from "../../../lib/errors.ts";
import { isRecord } from "../../../lib/isRecord.ts";
import { userOps } from "../../db/helpers/index.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { sendViaNode } from "../../routes/shared/sendViaNode.ts";
import { validate } from "../../middleware/validate.ts";
import { sendAudioFile } from "../audioFileStream.ts";
import { sendFile } from "../fileResponses.ts";
import { activeAcceptedGrantCount } from "../friendLibraries/friendLibraryStore.ts";
import { verifyPeerLibraryRequest } from "../friendLibraries/peerAuth.ts";
import {
  buildPeerLibraryManifest,
  hasPeerLocalAlbum,
  resolvePeerStreamFile,
} from "../friendLibraries/peerExport.ts";
import { getLibraryArtwork } from "../libraryArtwork.ts";
import { logger } from "../logger.ts";
import { LoungeError, loungeService } from "../loungeService.ts";
import { bindLoungeTransport } from "../loungeTransport.ts";
import { findTrackLyrics } from "../lyricsService.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { streamQuery, streamSubsonicAudio } from "../subsonicTranscodeService.ts";
import { playsInBrowsers, resolveShareTarget } from "./library.ts";
import { getLiveShareLink, getShareInstance, getShareLinkSchedule } from "./store.ts";
import { startShareTunnel, stopShareTunnel } from "./tunnel.ts";
import { planZip, zipStream } from "../zip.ts";

declare function clearTimeout(timeout: NodeJS.Timeout | string | number | null | undefined): void;

const MAX_TIMER_MS = 6 * 60 * 60 * 1000;
// A new tunnel gets a new address that can take minutes to work, so keep the last one for a while.
const IDLE_LINGER_MS = 30 * 60 * 1000;

type LiveShareLink = NonNullable<ReturnType<typeof getLiveShareLink>>;
type ResolvedShareTarget = NonNullable<ReturnType<typeof resolveShareTarget>>;
type ResolvedShareTrack = ResolvedShareTarget["tracks"][number];
type ZipPlan = Awaited<ReturnType<typeof planZip>>;

const notFound = (c: Context<AppEnv>) =>
  c.json({ error: "not_found", message: "This link has expired or was stopped." }, 404);

function isShareOwnerAllowed(link: LiveShareLink) {
  const owner = userOps.getUserById(link.userId);
  if (owner?.status !== "active" || !hasPermission(owner, "shareFiles")) return false;
  if (link.kind !== "playlist") return true;
  return Boolean(flowPlaylistConfig.getStaticPlaylistForUser(owner, link.targetRef));
}

function loadShare(token: string) {
  const link = getLiveShareLink(token);
  if (!link || !isShareOwnerAllowed(link)) return null;
  const target = resolveShareTarget(link);
  if (!target) return null;
  if (link.manifest) {
    const paths = new Set(link.manifest.tracks.map((track) => track.path));
    target.tracks = target.tracks.filter((track) =>
      paths.has(`tracks/${track.albumId}/${track.trackId}`),
    );
  }
  return target.tracks.length ? { link, target } : null;
}

const findTrack = (target: ResolvedShareTarget, albumId: string, trackId: string) =>
  target.tracks.find(
    (track) => track.albumId === Number(albumId) && track.trackId === Number(trackId),
  ) || null;

const safeSegment = (value: string | null | undefined) =>
  String(value || "")
    .replace(/[\\/:*?"<>|\p{Cc}]/gu, "_")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 120) || "Untitled";

function zipEntries(link: LiveShareLink, target: ResolvedShareTarget) {
  const used = new Set();
  return target.tracks.map((track) => {
    const folder =
      link.kind === "artist"
        ? `${safeSegment(target.title)}/${safeSegment(track.albumTitle)}`
        : safeSegment(`${target.artistName} - ${target.title}`);
    const parsed = path.parse(track.file.path);
    let name = `${folder}/${safeSegment(parsed.name)}${parsed.ext}`;
    for (let copy = 2; used.has(name.toLowerCase()); copy += 1) {
      name = `${folder}/${safeSegment(parsed.name)} (${copy})${parsed.ext}`;
    }
    used.add(name.toLowerCase());
    return { name, path: track.file.path };
  });
}

async function sendZip(req: IncomingMessage, res: ServerResponse, plan: ZipPlan) {
  res.setHeader("Content-Length", String(plan.totalSize));
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  const body = zipStream(plan);
  body.on("error", (error) => {
    logger.warn("share", "Share download stopped:", { message: error.message });
    res.destroy(error);
  });
  res.on("close", () => body.destroy());
  body.pipe(res);
  return true;
}

async function sendDownload(c: Context<AppEnv>, track: ResolvedShareTrack) {
  c.header("Content-Disposition", contentDisposition(path.basename(track.file.path)));
  return (await sendViaNode(c, sendAudioFile, track.file.path)) || notFound(c);
}

const guestJoinSchema = v.object({
  code: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(16)),
  displayName: v.optional(v.pipe(v.string(), v.maxLength(60)), "Guest"),
});

const guestQueueSchema = v.object({
  albumId: v.pipe(v.number(), v.integer(), v.minValue(1)),
  trackId: v.pipe(v.number(), v.integer(), v.minValue(1)),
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

// The main server passes the client IP it worked out, since forwarded headers there can be forged.
const passedClientIp = (envValue: unknown) =>
  isRecord(envValue) && typeof envValue.clientIp === "string" ? envValue.clientIp : null;

function readSocketAddress(envValue: unknown) {
  if (!isRecord(envValue) || !isRecord(envValue.incoming) || !isRecord(envValue.incoming.socket)) {
    return null;
  }
  return typeof envValue.incoming.socket.remoteAddress === "string"
    ? envValue.incoming.socket.remoteAddress
    : null;
}

function shareClientIp(c: Context<AppEnv>) {
  const fromVar = c.get("clientIp") || passedClientIp(c.env);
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

export function createShareApp() {
  return new Hono<AppEnv>({ strict: false })
    .use(async (c, next) => {
      const isLounge = c.req.path.startsWith("/share/lounge/");
      c.header("Access-Control-Allow-Origin", "*");
      c.header("Access-Control-Expose-Headers", SHARE_CORS_EXPOSE_HEADERS);
      c.header("Cache-Control", "no-store");
      c.header("Cross-Origin-Resource-Policy", "cross-origin");
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Content-Type-Options", "nosniff");
      if (c.req.method === "OPTIONS") {
        for (const [name, value] of Object.entries(shareCorsPreflightHeaders(c.req.path))) {
          c.header(name, value);
        }
        return c.body(null, 204);
      }
      if (
        c.req.method !== "GET" &&
        c.req.method !== "HEAD" &&
        !(isLounge && c.req.method === "POST")
      ) {
        c.header("Allow", isLounge ? "GET, HEAD, POST" : "GET, HEAD");
        return c.json({ error: "method_not_allowed" }, 405);
      }
      await next();
    })
    .get("/share/.well-known/aurral", (c) => c.json({ instanceId: getShareInstance().id }))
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
    .get("/share/lounge/:token/stream/:entryId", async (c) => {
      try {
        const resolved = loungeService.resolveGuestStreamEntry(
          c.req.param("token"),
          readGuestToken(c),
          c.req.param("entryId"),
        );
        if (!resolved) return notFound(c);
        const served = playsInBrowsers(resolved.file)
          ? await sendViaNode(c, sendAudioFile, resolved.file.path)
          : await sendViaNode(c, streamSubsonicAudio, resolved.file.path, {
              format: "flac",
              maxBitRate: 0,
            });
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
    })
    .get("/share/library/manifest", async (c) => {
      const peer = await verifyPeerLibraryRequest(c.req.header("authorization"));
      if (!peer) return c.json({ error: "unauthorized" }, 401);
      const since = Number(c.req.query("since") ?? "");
      const manifest = buildPeerLibraryManifest();
      if (Number.isSafeInteger(since) && since > 0 && manifest.revision === since) {
        return c.body(null, 304);
      }
      return c.json(manifest);
    })
    .get("/share/library/stream/:albumId/:trackId", validate("query", streamQuery), async (c) => {
      const peer = await verifyPeerLibraryRequest(c.req.header("authorization"));
      if (!peer) return c.json({ error: "unauthorized" }, 401);
      const file = resolvePeerStreamFile(
        Number(c.req.param("albumId")),
        Number(c.req.param("trackId")),
      );
      if (!file) return notFound(c);
      const sent = await sendViaNode(c, streamSubsonicAudio, file.path, c.req.valid("query"));
      return sent || notFound(c);
    })
    .get("/share/library/artwork/:albumId", async (c) => {
      const peer = await verifyPeerLibraryRequest(c.req.header("authorization"));
      if (!peer) return c.json({ error: "unauthorized" }, 401);
      const albumId = Number(c.req.param("albumId"));
      if (!hasPeerLocalAlbum(albumId)) return notFound(c);
      const width = Number(c.req.query("w") ?? "") || 0;
      const art = await getLibraryArtwork("album", String(albumId), width);
      if (!art) return notFound(c);
      const sent = await sendViaNode(c, sendFile, art.filePath, {
        contentType: art.contentType,
        dotfiles: "deny",
      });
      return sent || notFound(c);
    })
    .get("/share/:token", (c) => {
      const share = loadShare(c.req.param("token"));
      if (!share) return notFound(c);
      const { link, target } = share;
      return c.json({
        kind: link.kind,
        title: target.title,
        artistName: target.artistName,
        albumTitle: target.albumTitle,
        allowDownload: link.allowDownload,
        expiresAt: link.expiresAt,
        tracks: target.tracks.map((track) => ({
          path: `tracks/${track.albumId}/${track.trackId}`,
          title: track.title,
          artistName: track.artistName,
          albumTitle: track.albumTitle,
          artistMbid: track.artistMbid,
          albumMbid: track.albumMbid,
          releaseMbid: track.releaseMbid,
          trackMbid: track.trackMbid,
          discNumber: track.discNumber,
          trackNumber: track.trackNumber,
          durationMs: track.durationMs,
          format: track.file.format,
          size: track.file.size,
        })),
      });
    })
    .get("/share/:token/tracks/:albumId/:trackId/stream", async (c) => {
      const share = loadShare(c.req.param("token"));
      const track =
        share && findTrack(share.target, c.req.param("albumId"), c.req.param("trackId"));
      if (!track) return notFound(c);
      const served = playsInBrowsers(track.file)
        ? await sendViaNode(c, sendAudioFile, track.file.path)
        : await sendViaNode(c, streamSubsonicAudio, track.file.path, {
            format: "flac",
            maxBitRate: 0,
          });
      return served || notFound(c);
    })
    .get("/share/:token/tracks/:albumId/:trackId/download", async (c) => {
      const share = loadShare(c.req.param("token"));
      if (!share?.link.allowDownload) return notFound(c);
      const track = findTrack(share.target, c.req.param("albumId"), c.req.param("trackId"));
      return track ? sendDownload(c, track) : notFound(c);
    })
    .get("/share/:token/download", async (c) => {
      const share = loadShare(c.req.param("token"));
      if (!share?.link.allowDownload) return notFound(c);
      const { link, target } = share;
      if (link.kind === "track") {
        const [track] = target.tracks;
        return track ? sendDownload(c, track) : notFound(c);
      }
      const plan = await planZip(zipEntries(link, target));
      const zipName =
        link.kind === "artist" ? target.title : `${target.artistName} - ${target.title}`;
      c.header("Content-Type", "application/zip");
      c.header("Content-Disposition", contentDisposition(`${safeSegment(zipName)}.zip`));
      return (await sendViaNode(c, sendZip, plan)) || notFound(c);
    })
    .notFound(notFound)
    .onError((error, c) => {
      logger.error("share", "Share request failed:", { message: asAppError(error)?.message });
      return c.json({ error: "internal_error" }, 500);
    });
}

let server: Server | null = null;
let expiryTimer: NodeJS.Timeout | null = null;
let idleSince: number | null = null;
let syncing = Promise.resolve();

function listen() {
  return new Promise<Server>((resolve, reject) => {
    const next = createServer(
      getRequestListener(createShareApp().fetch, { overrideGlobalObjects: false }),
    );
    next.once("error", reject);
    next.listen(0, "127.0.0.1", () => {
      next.off("error", reject);
      resolve(next);
    });
  });
}

function close(current: Server) {
  return new Promise<void>((resolve) => {
    current.close(() => resolve());
    current.closeAllConnections();
  });
}

function scheduleExpiry(nextExpiresAt: number | null) {
  clearTimeout(expiryTimer);
  expiryTimer = null;
  if (nextExpiresAt == null) return;
  const delay = Math.min(Math.max(nextExpiresAt - Date.now(), 0) + 1000, MAX_TIMER_MS);
  expiryTimer = setTimeout(() => void syncShareListener(), delay);
  expiryTimer.unref();
}

async function applySchedule() {
  const { count, nextExpiresAt } = getShareLinkSchedule();
  const activePeerShares = activeAcceptedGrantCount();
  const activeLounges = loungeService.hasLiveLounges();
  if (count > 0 || activePeerShares > 0 || activeLounges) {
    idleSince = null;
    if (!server) {
      server = await listen();
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Share listener did not bind to a TCP port");
      }
      logger.info("share", `Share listener running on 127.0.0.1:${address.port}`);
    }
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Share listener does not have a bound TCP port");
    }
    startShareTunnel(address.port);
  } else if (server) {
    idleSince ??= Date.now();
    const closeAt = idleSince + IDLE_LINGER_MS;
    if (closeAt > Date.now()) {
      scheduleExpiry(closeAt);
      return;
    }
    idleSince = null;
    const current = server;
    server = null;
    await stopShareTunnel();
    await close(current);
    logger.info("share", "Share listener stopped because no links or friend shares are live");
  }
  scheduleExpiry(nextExpiresAt);
}

export function syncShareListener() {
  if (process.env.AURRAL_BACKGROUND_WORKER_GROUP) {
    if (process.connected && process.send) {
      process.send({ type: "sync-share-listener" });
    }
    return Promise.resolve();
  }
  syncing = syncing.then(applySchedule).catch((error) => {
    logger.error("share", "Could not update the share listener:", {
      message: asAppError(error)?.message,
    });
  });
  return syncing;
}

export async function stopShareListener() {
  clearTimeout(expiryTimer);
  expiryTimer = null;
  await syncing;
  clearTimeout(expiryTimer);
  expiryTimer = null;
  idleSince = null;
  await stopShareTunnel();
  if (!server) return;
  const current = server;
  server = null;
  await close(current);
}

bindLoungeTransport({
  onShareListenerChanged: () => {
    void syncShareListener();
  },
});
