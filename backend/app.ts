import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { clientAddress } from "./middleware/clientAddress.ts";
import { httpCompress } from "./middleware/compress.ts";
import { authenticate, requireSetupLink } from "./middleware/guards.ts";
import { accountRequestLimit, anonymousRequestLimit, rateLimit } from "./middleware/rateLimit.ts";
import { createRequestFailureLogger } from "./middleware/requestFailureLogger.ts";
import type { AppEnv } from "./middleware/requestUser.ts";
import { corsHeaders, securityHeaders } from "./middleware/security.ts";
import { api, handleError } from "./routes/api.ts";
import frontend from "./routes/frontend.ts";
import { createLoungeGuestPageApp } from "./routes/loungeGuestPage.ts";
import sso from "./routes/sso.ts";
import subsonic from "./routes/subsonic.ts";
import {
  registerLoungeRoutes,
  shareAccessMiddleware,
} from "./services/shareLinks/loungeShareApp.ts";
import { runInRequestContext } from "./services/requestContext.ts";
import { withLogContext } from "./services/logger.ts";

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const signInLimit = rateLimit({
  windowMs: FIFTEEN_MINUTES,
  limit: 10,
  skipSuccessfulRequests: true,
});
const hubSignInStartLimit = rateLimit({
  windowMs: FIFTEEN_MINUTES,
  limit: 20,
});

export const app = new Hono<AppEnv>({ strict: false })
  .use((_c, next) =>
    withLogContext({ req: randomUUID().slice(0, 8) }, () => runInRequestContext(next)),
  )
  .use(httpCompress)
  .use(async (c, next) => {
    const incoming = c.env.incoming.headers;
    if (incoming["transfer-encoding"]) {
      // bodyLimit rebuilds chunked requests with new Request(), which rejects node-server's lightweight request.
      const { url, method, headers, body, signal } = c.req.raw;
      const init = { method, headers, body, signal, duplex: "half" };
      c.req.raw = new Request(url, init);
    } else if (
      !Number(incoming["content-length"]) &&
      incoming["content-type"]?.includes("json") &&
      c.req.method !== "GET" &&
      c.req.method !== "HEAD"
    ) {
      // Clients send JSON content types with no body, and the API has always read that as {}.
      const { url, method, headers, signal } = c.req.raw;
      c.req.raw = new Request(url, { method, headers, signal, body: "{}" });
    }
    await next();
  })
  .use(clientAddress)
  .use(corsHeaders)
  .use(createRequestFailureLogger())
  .use(securityHeaders)
  .use(anonymousRequestLimit)
  .use(requireSetupLink)
  .use(authenticate)
  .use(accountRequestLimit)
  .use("/api/auth/login", signInLimit)
  .use("/api/auth/reauth", signInLimit)
  .use("/api/auth/pair", signInLimit)
  .use("/api/auth/connect-exchange", signInLimit)
  .use("/api/auth/oidc/login", signInLimit)
  .use("/api/auth/oidc/exchange", signInLimit)
  .use("/api/auth/hub/login", hubSignInStartLimit)
  .use("/api/auth/hub/exchange", signInLimit)
  .use("/api/auth/hub/desktop/start", hubSignInStartLimit)
  .use("/api/auth/hub/desktop/complete", signInLimit)
  .use("/api/auth/hub/direct/start", hubSignInStartLimit)
  .use("/api/auth/hub/direct/complete", signInLimit)
  .use("/api/users/me/password", signInLimit)
  .route("/api", api)
  .route("/", subsonic)
  .route("/", sso)
  .use("/share/lounge/*", shareAccessMiddleware)
  .route("/", createLoungeGuestPageApp())
  .notFound((c) =>
    c.req.path.startsWith("/api") ? c.json({ error: "Not found" }, 404) : c.text("Not found", 404),
  )
  .onError(handleError);

registerLoungeRoutes(app);
app.route("/", frontend);
