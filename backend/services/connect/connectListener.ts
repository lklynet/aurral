import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
import { isRootHtmlNavigation } from "../../../lib/connectTunnel.ts";
import { getConnectConfig } from "./connectStore.ts";
import { httpCompress } from "../../middleware/compress.ts";
import { authenticateConnect } from "../../middleware/guards.ts";
import {
  accountRequestLimit,
  anonymousRequestLimit,
  rateLimit,
} from "../../middleware/rateLimit.ts";
import { createRequestFailureLogger } from "../../middleware/requestFailureLogger.ts";
import type { AppEnv } from "../../middleware/requestUser.ts";
import { appOrigin, connectSecurityHeaders, corsHeaders } from "../../middleware/security.ts";
import { logSignInLimit } from "../../middleware/signInLog.ts";
import { api, handleError } from "../../routes/api.ts";
import subsonic from "../../routes/subsonic.ts";
import { withLogContext } from "../logger.ts";
import { runInRequestContext } from "../requestContext.ts";
import { createShareApp } from "../shareLinks/shareListener.ts";
import { websocketService } from "../websocketService.ts";

export const CONNECT_CLIENT_IP_HEADER = "x-aurral-connect-client-ip";

const FIFTEEN_MINUTES = 15 * 60 * 1000;

function createConnectApp() {
  const signInLimit = rateLimit({
    windowMs: FIFTEEN_MINUTES,
    limit: 10,
    skipSuccessfulRequests: true,
    onLimit: logSignInLimit,
  });
  const shareApp = createShareApp();

  return new Hono<AppEnv>({ strict: false })
    .use((_c, next) =>
      withLogContext({ req: randomUUID().slice(0, 8) }, () => runInRequestContext(next)),
    )
    .use(httpCompress)
    .use(async (c, next) => {
      const incoming = c.env.incoming.headers;
      if (incoming["transfer-encoding"]) {
        const { url, method, headers, body, signal } = c.req.raw;
        const init = { method, headers, body, signal, duplex: "half" };
        c.req.raw = new Request(url, init);
      } else if (
        !Number(incoming["content-length"]) &&
        incoming["content-type"]?.includes("json") &&
        c.req.method !== "GET" &&
        c.req.method !== "HEAD"
      ) {
        const { url, method, headers, signal } = c.req.raw;
        c.req.raw = new Request(url, { method, headers, signal, body: "{}" });
      }
      await next();
    })
    .use(async (c, next) => {
      const forwardedIp = c.req.header(CONNECT_CLIENT_IP_HEADER)?.trim() ?? "";
      c.set("viaConnect", true);
      c.set("clientIp", forwardedIp);
      c.set("peerIp", "");
      c.set("protocol", "https");
      await next();
    })
    .use(corsHeaders)
    .use(createRequestFailureLogger())
    .use(connectSecurityHeaders)
    .use(anonymousRequestLimit)
    .use(authenticateConnect)
    .use(accountRequestLimit)
    .use("/api/auth/login", signInLimit)
    .use("/api/auth/reauth", signInLimit)
    .use("/api/auth/pair", signInLimit)
    .use("/api/auth/connect-exchange", signInLimit)
    .use("/api/users/me/password", signInLimit)
    .route("/api", api)
    .route("/", subsonic)
    .route("/", shareApp)
    .all("/", (c) => {
      if (isRootHtmlNavigation(c.req.method, c.req.path, c.req.header("accept"))) {
        const { connectUrl } = getConnectConfig();
        return c.redirect(connectUrl ? `${appOrigin}/#${connectUrl}` : appOrigin, 302);
      }
      return c.text("Not found", 404);
    })
    .notFound((c) =>
      c.req.path.startsWith("/api")
        ? c.json({ error: "Not found" }, 404)
        : c.text("Not found", 404),
    )
    .onError(handleError);
}

export interface ConnectListenerHandle {
  port: number;
  close: () => Promise<void>;
}

export async function startConnectListener(): Promise<ConnectListenerHandle> {
  const connectApp = createConnectApp();
  const server: Server = createServer(
    getRequestListener(connectApp.fetch, { overrideGlobalObjects: false }),
  );
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.requestTimeout = 0;
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws, req) => {
    websocketService.handleConnection(ws, req, { strictSessionOnly: true });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Connect listener did not bind to a TCP port");
  }
  const { port } = address;
  return {
    port,
    async close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
