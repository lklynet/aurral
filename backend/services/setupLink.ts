import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveAurralDataDir } from "../config/data-dir.ts";
import { dbOps } from "../db/helpers/index.ts";

// Until setup is done, the API is open so the first visitor can create the admin account. When
// packaging/server/aurral leaves this file for a new server, only the visitor with its link gets in.
const FILE = path.join(resolveAurralDataDir(), "setup-token");
const COOKIE = "aurral_setup";

let token = (fs.existsSync(FILE) && fs.readFileSync(FILE, "utf8").trim()) || null;

const digest = (value: string) => createHash("sha256").update(value).digest();
const matches = (candidate: string) =>
  token !== null && timingSafeEqual(digest(candidate), digest(token));

export function isSetupLocked(cookies: string | undefined) {
  if (token === null) return false;
  if (dbOps.getSettings().onboardingComplete) {
    token = null;
    fs.rmSync(FILE, { force: true });
    return false;
  }
  const cookie = cookies?.split(/;\s*/).find((entry) => entry.startsWith(`${COOKIE}=`));
  return !cookie || !matches(cookie.slice(COOKIE.length + 1));
}

export const setupCookie = (candidate: string) =>
  matches(candidate) ? `${COOKIE}=${candidate}; Path=/; HttpOnly; SameSite=Lax` : null;
