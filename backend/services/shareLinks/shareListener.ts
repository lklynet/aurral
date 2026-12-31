import { hasPermission } from "../../../lib/permissions.ts";
import { getRequestListener } from "@hono/node-server";
import { create as contentDisposition } from "content-disposition";
import { Hono, type Context } from "hono";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { asAppError } from "../../../lib/errors.ts";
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
import { isLocalLoungeHosting } from "../loungeHosting.ts";
import { loungeService } from "../loungeService.ts";
import { bindLoungeTransport } from "../loungeTransport.ts";
import { flowPlaylistConfig } from "../playlists/flowPlaylistConfig.ts";
import { streamQuery, streamSubsonicAudio } from "../subsonicTranscodeService.ts";
import { playsInBrowsers, resolveShareTarget } from "./library.ts";
import { registerLoungeRoutes, shareAccessMiddleware } from "./loungeShareApp.ts";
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

export function createShareApp() {
  const app = new Hono<AppEnv>({ strict: false })
    .use(shareAccessMiddleware)
    .get("/share/.well-known/aurral", (c) => c.json({ instanceId: getShareInstance().id }));
  registerLoungeRoutes(app);
  return app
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

function hasActiveLoungesForShareListener() {
  return !isLocalLoungeHosting() && loungeService.hasLiveLounges();
}

async function applySchedule() {
  const { count, nextExpiresAt } = getShareLinkSchedule();
  const activePeerShares = activeAcceptedGrantCount();
  const activeLounges = hasActiveLoungesForShareListener();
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
