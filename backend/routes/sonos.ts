import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { asAppError } from "../../lib/errors.ts";
import { APP_NAME } from "../config/constants.ts";
import { rateLimit } from "../middleware/rateLimit.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { resolveUser } from "../services/auth.ts";
import { logger } from "../services/logger.ts";
import {
  activeUser,
  completeLinkCode,
  isOpenLinkCode,
  resolveSonosToken,
} from "../services/sonos/links.ts";
import { handleSmapi, hasArtSignature, reportPlay } from "../services/sonos/smapi.ts";
import { parseSoapRequest, soapFault } from "../services/sonos/xml.ts";
import { resolveStreamPath } from "../services/subsonicLibraryService.ts";
import { streamSubsonicAudio } from "../services/subsonicTranscodeService.ts";
import { sendCoverArt } from "./shared/sendCoverArt.ts";
import { sendViaNode } from "./shared/sendViaNode.ts";

const FIFTEEN_MINUTES = 15 * 60 * 1000;
const LINK_CODE = /^[a-f0-9]{32}$/;
const ART_SIZE = 600;

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const page = (body: string, status: 200 | 400 | 401 | 404 = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${APP_NAME} for Sonos</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121212;color:#fff;font:16px system-ui,sans-serif}main{width:min(360px,100% - 32px)}h1{font-size:22px}label{display:block;margin:16px 0 6px;font-size:14px;opacity:.8}input{box-sizing:border-box;width:100%;padding:12px;border-radius:8px;border:1px solid #444;background:#1e1e1e;color:inherit;font:inherit}button{margin-top:20px;width:100%;padding:12px;border:0;border-radius:999px;background:#1ed760;color:#000;font:inherit;font-weight:700}.error{color:#ff6b6b}</style></head><body><main>${body}</main></body></html>`,
    {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    },
  );

const loginForm = (linkCode: string, error = "") =>
  `<h1>Link ${APP_NAME} to Sonos</h1>${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}<form method="post" action="/sonos/login"><input type="hidden" name="linkCode" value="${escapeHtml(linkCode)}"><label for="u">Username</label><input id="u" name="username" autocomplete="username" autocapitalize="none" required><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required><button type="submit">Link Sonos</button></form>`;

const baseUrl = (c: Context<AppEnv>) => `${c.var.protocol}://${c.req.header("host")}`;
const xml = (c: Context<AppEnv>, body: string, status: 200 | 400 | 500 = 200) =>
  c.body(body, status, { "Content-Type": "text/xml; charset=utf-8" });

const bearerToken = (c: Context<AppEnv>) => {
  const header = (c.req.header("authorization") ?? "").trim();
  return header.startsWith("Bearer ") ? header.slice(7).trim() : header;
};

const STRINGS = `<?xml version="1.0" encoding="utf-8"?><stringtables xmlns="http://sonos.com/sonosapi"><stringtable rev="1" xml:lang="en-US"><string stringId="AppLinkMessage">Link your ${APP_NAME} account</string></stringtable></stringtables>`;

const PRESENTATION = `<?xml version="1.0" encoding="utf-8"?><Presentation><BrowseOptions PageSize="50"/><PresentationMap type="Search"><Match><SearchCategories><Category id="artists"/><Category id="albums"/><Category id="tracks"/></SearchCategories></Match></PresentationMap></Presentation>`;

export default new Hono<AppEnv>()
  .basePath("/sonos")
  .post("/ws", bodyLimit({ maxSize: 100 * 1024 }), async (c) => {
    const request = parseSoapRequest(await c.req.text());
    if (!request) return xml(c, soapFault("Client", "Malformed SOAP request"), 400);
    try {
      const { status, body } = await handleSmapi(request, baseUrl(c));
      return xml(c, body, status === 200 ? 200 : 500);
    } catch (error) {
      logger.error("sonos", `SMAPI ${request.method} failed:`, {
        message: asAppError(error)?.message,
      });
      return xml(c, soapFault("Server.ServiceUnknownError", "An unknown error occurred."), 500);
    }
  })
  // Sonos players report plays here (the Reporting Endpoint in the developer portal). The
  // version may sit in the URL, so accept it with or without one.
  .on(
    "POST",
    ["/report/timePlayed", "/report/:version/timePlayed"],
    bodyLimit({ maxSize: 100 * 1024 }),
    async (c) => {
      const user = resolveSonosToken(bearerToken(c));
      if (!user) return c.body(null, 401);
      const body: unknown = await c.req.json().catch(() => null);
      const items: unknown = body && typeof body === "object" ? Reflect.get(body, "items") : null;
      for (const item of Array.isArray(items) ? (items as unknown[]) : []) {
        if (!item || typeof item !== "object") continue;
        const type: unknown = Reflect.get(item, "type");
        const objectId: unknown = Reflect.get(item, "objectId") ?? Reflect.get(item, "id");
        const played: unknown = Reflect.get(item, "durationPlayedMillis");
        if (type === "final" && typeof objectId === "string" && typeof played === "number") {
          reportPlay(user, objectId, played / 1000);
        }
      }
      return c.json({}, 200);
    },
  )
  .get("/strings.xml", (c) => xml(c, STRINGS))
  .get("/presentationMap.xml", (c) => xml(c, PRESENTATION))
  .get("/login", (c) => {
    const linkCode = c.req.query("linkCode") ?? "";
    return LINK_CODE.test(linkCode) && isOpenLinkCode(linkCode)
      ? page(loginForm(linkCode))
      : page(
          `<h1>This link has expired</h1><p>Start linking ${APP_NAME} again from the Sonos app.</p>`,
          400,
        );
  })
  .post(
    "/login",
    rateLimit({ windowMs: FIFTEEN_MINUTES, limit: 10, skipSuccessfulRequests: true }),
    bodyLimit({ maxSize: 8 * 1024 }),
    async (c) => {
      const form = await c.req.parseBody();
      const field = (name: string) => (typeof form[name] === "string" ? form[name] : "");
      const linkCode = field("linkCode");
      if (!LINK_CODE.test(linkCode) || !isOpenLinkCode(linkCode)) {
        return page(
          `<h1>This link has expired</h1><p>Start linking ${APP_NAME} again from the Sonos app.</p>`,
          400,
        );
      }
      const user = resolveUser(field("username"), field("password"));
      if (!user || !completeLinkCode(linkCode, user.id, `${APP_NAME} (${user.username})`)) {
        return page(loginForm(linkCode, "Incorrect username or password."), 401);
      }
      return page(
        `<h1>Linked</h1><p>Signed in as ${escapeHtml(user.username)}. Return to the Sonos app to finish.</p>`,
      );
    },
  )
  .get("/art/:userId/:id", async (c) => {
    const userId = Number(c.req.param("userId"));
    const id = c.req.param("id");
    if (!Number.isSafeInteger(userId) || !hasArtSignature(userId, id, c.req.query("sig") ?? "")) {
      return c.body("Not found", 404);
    }
    const user = activeUser(userId);
    return user ? sendCoverArt(c, id, ART_SIZE, user) : c.body("Not found", 404);
  })
  .on(["GET", "HEAD"], "/stream/:id", async (c) => {
    const user = resolveSonosToken(bearerToken(c));
    if (!user) return c.body("Unauthorized", 401);
    const filePath = resolveStreamPath(c.req.param("id"), user);
    if (!filePath) return c.body("Track file missing", 404);
    const format = c.req.query("format") === "mp3" ? "mp3" : "raw";
    const sent = await sendViaNode(c, streamSubsonicAudio, filePath, { format, maxBitRate: 0 });
    return sent || c.body("Track file missing", 404);
  });
