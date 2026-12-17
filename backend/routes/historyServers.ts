import { Hono } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { validateExternalUrl } from "../services/urlValidator.ts";
import { enqueueSystemTask } from "../services/jobs/systemTasks.ts";
import {
  connectHistoryServer,
  disconnectHistoryServer,
  FAVORITE_HISTORY_SERVERS,
  getHistoryServerLabel,
  getHistoryServerUrl,
  HISTORY_SERVER_PROVIDERS,
  HistoryServerError,
  importHistoryServerFavorites,
  listConfiguredHistoryServers,
  listHistoryServers,
  LOGIN_HISTORY_SERVERS,
  removeHistoryServerUrl,
  saveHistoryServerUrl,
  type LoginHistoryServer,
} from "../services/historyServers.ts";
import { logger } from "../services/logger.ts";
import { asAppError } from "../../lib/errors.ts";

const providerParam = v.object({ provider: v.picklist(HISTORY_SERVER_PROVIDERS) });
const loginProviderParam = v.object({ provider: v.picklist(LOGIN_HISTORY_SERVERS) });
const favoriteProviderParam = v.object({ provider: v.picklist(FAVORITE_HISTORY_SERVERS) });
const serverUrlBody = v.object({ url: v.string() });
const connectBody = v.object({
  url: v.optional(v.string()),
  username: v.string(),
  secret: v.optional(v.string()),
});
const disconnectQuery = v.object({
  deletePlays: v.optional(v.string()),
});

const queueSync = (userId: number, provider: string) =>
  enqueueSystemTask({ kind: "history-server-sync", userId, provider });

const serverFailure = (provider: string, action: string, error: unknown) => {
  const failure = asAppError(error);
  logger.warn("listening", `Could not ${action}`, {
    provider,
    message: failure?.message,
    status: failure?.response?.status ?? null,
  });
  const status = Number(failure?.response?.status);
  return status === 401 || status === 403
    ? "The server rejected that login"
    : "Couldn't reach the server";
};

function resolveConnectTargetUrl(
  provider: LoginHistoryServer,
  requestedUrl: string | undefined,
  isAdmin: boolean,
):
  | { ok: true; url: string; saveSharedUrl: boolean }
  | { ok: false; status: 400 | 403; error: string } {
  if (requestedUrl !== undefined) {
    if (!isAdmin) {
      return { ok: false, status: 403, error: "Only admins can configure the server URL" };
    }
    const parsed = validateExternalUrl(requestedUrl);
    if (!parsed.valid) return { ok: false, status: 400, error: parsed.error };
    return { ok: true, url: parsed.url, saveSharedUrl: true };
  }
  const configured = getHistoryServerUrl(provider);
  if (!configured) {
    return {
      ok: false,
      status: 400,
      error: `An admin has to configure the ${getHistoryServerLabel(provider)} server first`,
    };
  }
  return { ok: true, url: configured, saveSharedUrl: false };
}

export default new Hono<AppEnv>()
  .basePath("/history-servers")
  .get("/", requireAuth, requireUserAccount, (c) => {
    const isAdmin = c.var.user.role === "admin";
    return c.json(
      {
        servers: listHistoryServers(c.var.user.id, { includeUrl: isAdmin }),
        configured: listConfiguredHistoryServers(isAdmin),
      },
      200,
    );
  })
  .put(
    "/:provider/server",
    requireAuth,
    requireAdmin,
    validate("param", loginProviderParam),
    validate("json", serverUrlBody),
    (c) => {
      const { provider } = c.req.valid("param");
      const url = validateExternalUrl(c.req.valid("json").url);
      if (!url.valid) return c.json({ error: url.error }, 400);
      saveHistoryServerUrl(provider, url.url);
      return c.json({ provider, url: url.url }, 200);
    },
  )
  .delete(
    "/:provider/server",
    requireAuth,
    requireAdmin,
    validate("param", loginProviderParam),
    (c) => {
      removeHistoryServerUrl(c.req.valid("param").provider);
      return c.body(null, 204);
    },
  )
  .put(
    "/:provider",
    requireAuth,
    requireUserAccount,
    validate("param", loginProviderParam),
    validate("json", connectBody),
    async (c) => {
      const { provider } = c.req.valid("param");
      const body = c.req.valid("json");
      const isAdmin = c.var.user.role === "admin";
      const target = resolveConnectTargetUrl(provider, body.url, isAdmin);
      if (!target.ok) return c.json({ error: target.error }, target.status);
      const username = body.username.trim();
      if (!username) return c.json({ error: "Enter a username" }, 400);
      try {
        const server = await connectHistoryServer(
          c.var.user.id,
          provider,
          {
            url: target.url,
            username,
            secret: body.secret?.trim() || null,
          },
          { saveSharedUrl: target.saveSharedUrl, includeUrl: isAdmin },
        );
        queueSync(c.var.user.id, provider);
        return c.json({ server }, 200);
      } catch (error) {
        if (error instanceof HistoryServerError) return c.json({ error: error.message }, 400);
        return c.json(
          { error: serverFailure(provider, "connect a listening history server", error) },
          400,
        );
      }
    },
  )
  .post(
    "/:provider/sync",
    requireAuth,
    requireUserAccount,
    validate("param", providerParam),
    (c) => {
      queueSync(c.var.user.id, c.req.valid("param").provider);
      return c.body(null, 202);
    },
  )
  .post(
    "/:provider/favorites",
    requireAuth,
    requireUserAccount,
    validate("param", favoriteProviderParam),
    async (c) => {
      const { provider } = c.req.valid("param");
      try {
        return c.json(await importHistoryServerFavorites(c.var.user.id, provider), 200);
      } catch (error) {
        if (error instanceof HistoryServerError) return c.json({ error: error.message }, 400);
        return c.json({ error: serverFailure(provider, "import favorites", error) }, 400);
      }
    },
  )
  .delete(
    "/:provider",
    requireAuth,
    requireUserAccount,
    validate("param", providerParam),
    validate("query", disconnectQuery),
    async (c) => {
      await disconnectHistoryServer(c.var.user.id, c.req.valid("param").provider, {
        deletePlays: c.req.valid("query").deletePlays === "true",
      });
      return c.body(null, 204);
    },
  );
