import { Hono } from "hono";
import * as v from "valibot";
import { requireAdmin, requireAuth, requireUserAccount } from "../middleware/guards.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validate } from "../middleware/validate.ts";
import { asAppError } from "../../lib/errors.ts";
import { listSonosLinks, revokeSonosLink } from "../services/sonos/links.ts";
import { registerWithSpeaker, SERVICE_ID, SERVICE_NAME } from "../services/sonos/register.ts";

const HOST = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*)$/i;
const registerBody = v.object({ host: v.pipe(v.string(), v.trim(), v.regex(HOST)) });
const linkParam = v.object({ id: v.pipe(v.string(), v.regex(/^[1-9]\d*$/)) });

const baseUrl = (protocol: string, host: string | undefined) => `${protocol}://${host}`;

export default new Hono<AppEnv>()
  .basePath("/sonos")
  .use(requireAuth, requireUserAccount)
  .get("/", (c) => {
    const base = baseUrl(c.var.protocol, c.req.header("host"));
    return c.json({
      service: {
        name: SERVICE_NAME,
        id: SERVICE_ID,
        endpoints: {
          smapi: `${base}/sonos/ws`,
          reporting: `${base}/sonos/report`,
          login: `${base}/sonos/login`,
        },
      },
      links: listSonosLinks(c.var.user.id),
    });
  })
  .delete("/links/:id", validate("param", linkParam), (c) =>
    revokeSonosLink(c.var.user.id, Number(c.req.valid("param").id))
      ? c.json({ success: true }, 200)
      : c.json({ error: "Link not found" }, 404),
  )
  .post("/register", requireAdmin, validate("json", registerBody), async (c) => {
    try {
      await registerWithSpeaker(
        c.req.valid("json").host,
        baseUrl(c.var.protocol, c.req.header("host")),
      );
      return c.json({ success: true }, 200);
    } catch (error) {
      return c.json(
        { error: "Registration failed", message: asAppError(error)?.message ?? "Unknown error" },
        502,
      );
    }
  });
