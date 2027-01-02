import type { Context } from "hono";
import ipaddr from "ipaddr.js";
import { logger } from "../services/logger.ts";
import type { AppEnv } from "./requestUser.ts";

// CrowdSec and fail2ban match these messages and fields. Never add the username: people type passwords into that box.
function logSignIn<E extends AppEnv>(c: Context<E>, message: string) {
  const { clientIp } = c.var;
  const ip = ipaddr.isValid(clientIp) ? ipaddr.process(clientIp).toString() : clientIp;
  logger.warn("auth", message, { ip, endpoint: c.req.path });
}

export const logFailedSignIn = <E extends AppEnv>(c: Context<E>) => logSignIn(c, "Sign-in failed");

export const logSignInLimit = <E extends AppEnv>(c: Context<E>) =>
  logSignIn(c, "Too many sign-in attempts");
