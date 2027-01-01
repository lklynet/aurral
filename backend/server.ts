import "./config/restoreOnBoot.ts";
import dns from "node:dns";
import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";
import { getRequestListener } from "@hono/node-server";

dns.setDefaultResultOrder("ipv4first");

import { app } from "./app.ts";
import { getEnvApiKey, isProxyAuthEnabled } from "./services/auth.ts";
import { isOidcEnabled } from "./services/oidcAuth.ts";
import { logger, logUnhandledRejection } from "./services/logger.ts";
import { websocketService } from "./services/websocketService.ts";
import { startPlaylistStatusBroadcasts } from "./services/playlists/playlistStatusBroadcaster.ts";

import { syncSchedules } from "./services/jobs/schedules.ts";
import { initializeAppRuntime } from "./services/appRuntime.ts";
import { registerShutdownHandler, shutdownJobWorkers } from "./services/jobs/worker.ts";
import { stopConnect, syncConnect } from "./services/connect/connectClient.ts";
import { stopManagedSlskd, syncManagedSlskd } from "./services/managedSlskd.ts";
import { stopShareListener, syncShareListener } from "./services/shareLinks/shareListener.ts";
import { loungeService } from "./services/loungeService.ts";
import { moveIntegrationsToPlugins } from "./services/plugins/integrationMoves.ts";
import { stopAllPlugins } from "./services/plugins/pluginHost.ts";
import { refreshInstalledPlugins } from "./services/plugins/pluginService.ts";
import { asAppError } from "../lib/errors.ts";
import { SERVER_EXIT_CODE_DATA_DIR_OWNED } from "../lib/desktop.ts";
import { ensureDataDir } from "./config/data-dir.ts";
import {
  acquireServerOwnership,
  ServerAlreadyRunningError,
  type ServerOwnershipHandle,
} from "./config/serverOwnership.ts";
import { startFreezeMonitor } from "./services/freezeMonitor.ts";
import { startMainLogging } from "./services/logs.ts";

const INTEGRATION_MOVE_WAIT_MS = 30_000;
const OPEN_CONNECTIONS_WAIT_MS = 1000;

startMainLogging();

process.on("uncaughtException", (error) => {
  logger.error("system", "Uncaught Exception:", error);
  process.exit(1);
});

process.on("unhandledRejection", logUnhandledRejection);

const PORT = process.env.PORT || 3001;

try {
  getEnvApiKey();
} catch (error) {
  logger.error("system", asAppError(error)?.message || "AURRAL_API_KEY is invalid");
  process.exit(1);
}

let serverOwnership: ServerOwnershipHandle;
try {
  serverOwnership = acquireServerOwnership(ensureDataDir(), { port: Number(PORT) });
} catch (error) {
  if (error instanceof ServerAlreadyRunningError) {
    logger.error("system", error.message);
    process.exit(SERVER_EXIT_CODE_DATA_DIR_OWNED);
  }
  throw error;
}

if (isProxyAuthEnabled() && !process.env.AUTH_PROXY_TRUSTED_IPS) {
  logger.warn(
    "system",
    "AUTH_PROXY_ENABLED is on but AUTH_PROXY_TRUSTED_IPS is not set - any client that can reach " +
      "this server directly can impersonate any user via the proxy identity header. Set " +
      "AUTH_PROXY_TRUSTED_IPS to your reverse proxy's address to restrict this.",
  );
}

if (process.env.OIDC_ENABLED === "true" && !isOidcEnabled()) {
  logger.warn(
    "system",
    "OIDC_ENABLED is on but OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, or OIDC_REDIRECT_URI is missing.",
  );
}

if (process.env.OIDC_ONLY === "true" && !isOidcEnabled()) {
  logger.warn(
    "system",
    "OIDC_ONLY is on but OIDC is not fully configured, so password sign-in stays on.",
  );
}

const httpServer = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
websocketService.initialize(httpServer);

const stopPlaylistStatusBroadcasts = startPlaylistStatusBroadcasts();

let shuttingDown = false;

const gracefulShutdown = async (signal: NodeJS.Signals | "disconnect") => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("system", `Received ${signal}, shutting down...`);
  stopPlaylistStatusBroadcasts();
  stopAllPlugins();
  loungeService.clear();
  await Promise.all([shutdownJobWorkers({ timeoutMs: 5000 }), stopManagedSlskd()]);
  await stopConnect();
  await stopShareListener();
  // Waiting for every connection would never end while someone has a song open.
  await Promise.race([
    new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    }),
    setTimeout(OPEN_CONNECTIONS_WAIT_MS),
  ]);
  serverOwnership.release();
  process.exit(0);
};

registerShutdownHandler(async () => {
  websocketService.close();
});

process.once("SIGTERM", () => {
  void gracefulShutdown("SIGTERM");
});
process.once("SIGINT", () => {
  void gracefulShutdown("SIGINT");
});
process.once("disconnect", () => {
  void gracefulShutdown("disconnect");
});

httpServer.listen({ port: Number(PORT), host: process.env.AURRAL_HOST || undefined }, async () => {
  process.send?.({ type: "aurral:ready" });
  logger.info("system", `Server running on port ${PORT}`);
  startFreezeMonitor(httpServer);
  syncSchedules();
  // Downloads start after this, so tracks don't fail or go to another source while a plugin
  // takes over for a client that was built in.
  await Promise.race([
    moveIntegrationsToPlugins(),
    setTimeout(INTEGRATION_MOVE_WAIT_MS, undefined, { ref: false }),
  ]);
  if (shuttingDown) return;
  initializeAppRuntime();
  void syncConnect();
  void syncShareListener();
  void syncManagedSlskd();
  refreshInstalledPlugins().catch((error) =>
    logger.warn("system", "Couldn't read the plugins folder", {
      message: asAppError(error)?.message,
    }),
  );
});

httpServer.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    logger.error(
      "system",
      `Port ${PORT} is already in use. Please stop the other process or use a different port.`,
    );
    process.exit(1);
  } else {
    logger.error("system", "Server error:", error);
  }
});
