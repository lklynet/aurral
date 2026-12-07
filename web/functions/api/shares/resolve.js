import { decodeSharePayload } from "../../s/[[path]].js";
import { INSTANCE_ID_PATTERN, SHARE_TOKEN_PATTERN } from "../../_shareInstances.js";
import { getHostedShare, loadSharedFiles } from "../../_shareManifests.js";
import { parseShareManifest } from "../../../../lib/shareManifest.ts";

function buildManifestFromShare(hosted, decoded) {
  if (!decoded) return null;
  const tracks =
    !hosted && decoded.kind === "track"
      ? [{ ...decoded, albumTitle: decoded.albumTitle }]
      : decoded.tracks;
  return parseShareManifest({ ...decoded, tracks });
}

async function resolveSharedFiles(db, hosted, identified, listen, id, token) {
  if (hosted?.shareFiles) return await loadSharedFiles(db, hosted.instanceId, hosted.token);
  if (identified && listen) return await loadSharedFiles(db, id, token);
  return null;
}

function parseShareQuery(request) {
  const segment = new URL(request.url).searchParams.get("share") || "";
  const [payload, listen] = segment.split("~");
  const [id, token, extra] = (listen || payload).split(".");
  const identified = !extra && INSTANCE_ID_PATTERN.test(id) && SHARE_TOKEN_PATTERN.test(token);
  return { payload, listen, id, token, identified };
}

export async function onRequest({ request, env }) {
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  const { payload, listen, id, token, identified } = parseShareQuery(request);
  const hosted = !listen ? await getHostedShare(env?.SHARE_DB, payload) : null;
  const decoded = hosted ? hosted.manifest : decodeSharePayload(payload);
  const manifest = buildManifestFromShare(hosted, decoded);
  if (!manifest || (identified && !listen && !hosted)) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  const files = await resolveSharedFiles(env?.SHARE_DB, hosted, identified, listen, id, token);
  return Response.json({ manifest, files }, { headers: { "Cache-Control": "no-store" } });
}
