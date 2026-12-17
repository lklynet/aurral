import { Hono } from "hono";
import * as v from "valibot";
import { LISTENBRAINZ_API } from "../config/constants.ts";
import {
  listenbrainzValidateToken,
  normalizeListenbrainzBaseUrl,
} from "../services/apiClients/index.ts";
import { requireAuth, requireUserAccount } from "../middleware/guards.ts";
import { validate } from "../middleware/validate.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validateExternalUrl } from "../services/urlValidator.ts";
import { getKoitoListenBrainzBaseUrl, normalizeKoitoBaseUrl } from "../services/koitoClient.ts";
import { scrobbleConnectionStore } from "../services/scrobbleConnectionStore.ts";
import { syncLovedRecordingsFromListenBrainz } from "../services/listenbrainzFeedbackSync.ts";
import { logger } from "../services/logger.ts";
import { requestUserDiscoveryRefresh } from "../services/discovery/index.ts";
import {
  getListenHistory,
  updateListenHistory,
  type ListenHistoryProvider,
} from "../services/listeningHistory.ts";
import { asAppError } from "../../lib/errors.ts";

const providerErrorStatus = (error: unknown) => {
  const status = Number(asAppError(error)?.response?.status);
  return status >= 400 && status < 500 ? 400 : 502;
};
const useForHistory = (userId: number, provider: ListenHistoryProvider, account: string | null) => {
  if (!account || getListenHistory(userId)[provider]) return;
  updateListenHistory(userId, { [provider]: account });
  requestUserDiscoveryRefresh(userId, { reason: "listening_history" });
};
const listenbrainzBody = v.object({ url: v.optional(v.string()), token: v.optional(v.string()) });
const koitoBody = v.object({ url: v.optional(v.string()), token: v.optional(v.string()) });

function resolveListenbrainzBaseUrl(
  rawUrl: string,
): { error: string } | { baseUrl: string | null } {
  if (!rawUrl) return { baseUrl: null };
  const urlValidation = validateExternalUrl(rawUrl);
  if (!urlValidation.valid) return { error: urlValidation.error || "Invalid URL" };
  const normalizedUrl = normalizeListenbrainzBaseUrl(urlValidation.url);
  const baseUrl =
    normalizedUrl !== normalizeListenbrainzBaseUrl(LISTENBRAINZ_API) ? normalizedUrl : null;
  return { baseUrl };
}

async function verifyScrobbleToken(
  provider: "ListenBrainz" | "Koito",
  invalidMessage: string,
  token: string,
  baseUrl: string | null,
): Promise<
  { ok: true; userName: string | null } | { ok: false; error: string; status: 400 | 502 | 503 }
> {
  try {
    const validation = await listenbrainzValidateToken(token, baseUrl);
    if (!validation.valid) return { ok: false, error: invalidMessage, status: 400 };
    return { ok: true, userName: validation.user_name ?? null };
  } catch (error) {
    const failure = asAppError(error);
    logger.warn("scrobbling", `${provider} token validation failed`, {
      message: failure?.message || String(error),
      status: failure?.response?.status || null,
    });
    const status = providerErrorStatus(error);
    return {
      ok: false,
      error: status === 400 ? invalidMessage : `${provider} is unavailable`,
      status,
    };
  }
}

function parseKoitoLinkInput(
  userId: number,
  body: v.InferOutput<typeof koitoBody>,
): { error: string } | { baseUrl: string; token: string } {
  const rawUrl = (body.url || getListenHistory(userId).koito || "").trim();
  const validation = validateExternalUrl(rawUrl);
  const token = (body.token || "").trim();
  if (!validation.valid || !token) {
    return { error: validation.error || "Token is required" };
  }
  return { baseUrl: normalizeKoitoBaseUrl(validation.url), token };
}

export default new Hono<AppEnv>()
  .basePath("/scrobbling")
  .get("/status", requireAuth, (c) =>
    c.json(scrobbleConnectionStore.getPublicStatus(c.var.user.id), 200),
  )
  .get("/listenbrainz/link", requireAuth, (c) => {
    const connection = scrobbleConnectionStore.getConnection(c.var.user.id, "listenbrainz");
    return c.json(
      {
        connected: Boolean(connection),
        displayName: connection?.displayName || null,
        baseUrl: connection?.baseUrl || null,
      },
      200,
    );
  })
  .put(
    "/listenbrainz/link",
    requireAuth,
    requireUserAccount,
    validate("json", listenbrainzBody),
    async (c) => {
      const body = c.req.valid("json");
      const token = (body.token || "").trim();
      if (!token) return c.json({ error: "Token is required" }, 400);
      const resolvedUrl = resolveListenbrainzBaseUrl((body.url || "").trim());
      if ("error" in resolvedUrl) return c.json({ error: resolvedUrl.error }, 400);
      const checked = await verifyScrobbleToken(
        "ListenBrainz",
        "Invalid token",
        token,
        resolvedUrl.baseUrl,
      );
      if (!checked.ok) return c.json({ error: checked.error }, checked.status);
      try {
        const connection = scrobbleConnectionStore.saveConnection(c.var.user.id, "listenbrainz", {
          token,
          displayName: checked.userName,
          baseUrl: resolvedUrl.baseUrl,
        });
        const displayName = connection?.displayName ?? checked.userName;
        if (!resolvedUrl.baseUrl) useForHistory(c.var.user.id, "listenbrainz", displayName);
        return c.json({ connected: true as const, displayName }, 200);
      } catch (error) {
        const failure = asAppError(error);
        logger.error("scrobbling", "ListenBrainz connection could not be saved", {
          message: failure?.message || String(error),
        });
        return c.json({ error: "ListenBrainz connection could not be saved" }, 500);
      }
    },
  )
  .delete("/listenbrainz/link", requireAuth, (c) => {
    scrobbleConnectionStore.deleteConnection(c.var.user.id, "listenbrainz");
    return c.body(null, 204);
  })
  .post("/listenbrainz/sync-feedback", requireAuth, requireUserAccount, async (c) => {
    try {
      const result = await syncLovedRecordingsFromListenBrainz(c.var.user.id);
      if (!result) return c.json({ error: "ListenBrainz account is not connected" }, 400);
      return c.json({ synced: true as const, ...result }, 200);
    } catch (error) {
      const status = providerErrorStatus(error);
      return c.json({ error: "Could not sync loved recordings from ListenBrainz" }, status);
    }
  })
  .put("/koito/link", requireAuth, requireUserAccount, validate("json", koitoBody), async (c) => {
    const parsed = parseKoitoLinkInput(c.var.user.id, c.req.valid("json"));
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);
    const checked = await verifyScrobbleToken(
      "Koito",
      "Invalid Koito API key",
      parsed.token,
      getKoitoListenBrainzBaseUrl(parsed.baseUrl),
    );
    if (!checked.ok) return c.json({ error: checked.error }, checked.status);
    try {
      const host = new URL(parsed.baseUrl).host;
      const connection = scrobbleConnectionStore.saveConnection(c.var.user.id, "koito", {
        token: parsed.token,
        baseUrl: parsed.baseUrl,
        displayName: host,
      });
      useForHistory(c.var.user.id, "koito", parsed.baseUrl);
      return c.json(
        { connected: true as const, displayName: connection?.displayName ?? host },
        200,
      );
    } catch (error) {
      const failure = asAppError(error);
      logger.error("scrobbling", "Koito connection could not be saved", {
        message: failure?.message || String(error),
      });
      return c.json({ error: "Koito connection could not be saved" }, 500);
    }
  })
  .delete("/koito/link", requireAuth, (c) => {
    scrobbleConnectionStore.deleteConnection(c.var.user.id, "koito");
    return c.body(null, 204);
  });
