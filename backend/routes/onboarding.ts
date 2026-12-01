import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { hashPassword } from "../services/passwordHash.ts";
import { defaultData } from "../config/constants.ts";
import { createSession } from "../config/session-helpers.ts";
import { requirePasswordStrength, reconcileLocalNetworkBypassSetting } from "../services/auth.ts";
import { validate } from "../middleware/validate.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { validateDownloadFolderPath } from "../services/downloadFolderConfig.ts";
import { IngestSourceError } from "../services/libraryFiles/ingest.ts";
import { startIngest } from "../services/libraryFiles/operations.ts";
import {
  addReadOnlyFolder,
  ReadOnlyFolderError,
} from "../services/libraryFiles/readOnlyFolders.ts";
import { logger } from "../services/logger.ts";
import { asAppError } from "../../lib/errors.ts";
import { enqueueDiscoveryRefresh } from "../services/discovery/refreshScheduler.ts";
import { refreshLibraryFileWatcher } from "../services/libraryFileWatcher.ts";
import {
  hubRequest,
  queueHubTokenRevoke,
  saveApprovedOnboardingHubLink,
} from "../services/hubLink.ts";
import { getShareInstance, SHARE_ORIGIN } from "../services/shareLinks/store.ts";

const startedSchema = v.object({ userCode: v.string(), expiresAt: v.number() });
const statusSchema = v.variant("status", [
  v.object({ status: v.literal("pending"), expiresAt: v.number() }),
  v.object({
    status: v.literal("linked"),
    handle: v.string(),
    accountId: v.optional(v.string()),
  }),
]);
const revokedSchema = v.object({ error: v.literal("link_revoked") });

type PendingOnboardingLink = {
  origin: string;
  token: string;
  userCode: string;
  expiresAt: number;
  handle: string | null;
  accountId: string | null;
};

let pendingHubLink: PendingOnboardingLink | null = null;

export function resetOnboardingHubLinkForTests() {
  pendingHubLink = null;
}

const abandonPendingHubLink = () => {
  if (!pendingHubLink) return;
  const previous = pendingHubLink;
  pendingHubLink = null;
  queueHubTokenRevoke(previous.origin, previous.token);
};

async function refreshPendingHubLink(): Promise<
  | { state: "none"; origin: string }
  | { state: "pending"; code: string; expiresAt: number; origin: string }
  | { state: "linked"; handle: string; accountId: string; origin: string; token: string }
> {
  const current = pendingHubLink;
  if (!current) return { state: "none", origin: SHARE_ORIGIN };

  const response = await hubRequest(current.origin, "/v1/link", {
    headers: { Authorization: `Bearer ${current.token}` },
  }).catch(() => null);

  if (!response) {
    if (pendingHubLink?.token !== current.token) {
      return { state: "none", origin: current.origin };
    }
    if (current.handle && current.accountId) {
      return {
        state: "linked",
        handle: current.handle,
        accountId: current.accountId,
        origin: current.origin,
        token: current.token,
      };
    }
    if (current.expiresAt > Date.now()) {
      return {
        state: "pending",
        code: current.userCode,
        expiresAt: current.expiresAt,
        origin: current.origin,
      };
    }
    pendingHubLink = null;
    return { state: "none", origin: current.origin };
  }

  const body: unknown = await response.json().catch(() => null);
  if (response.status === 401 && v.is(revokedSchema, body)) {
    if (pendingHubLink?.token === current.token) pendingHubLink = null;
    return { state: "none", origin: current.origin };
  }

  if (pendingHubLink?.token !== current.token) {
    return { state: "none", origin: current.origin };
  }

  const parsed = response.ok ? v.safeParse(statusSchema, body) : null;
  if (parsed?.success && parsed.output.status === "linked" && parsed.output.accountId) {
    pendingHubLink = {
      ...current,
      handle: parsed.output.handle,
      accountId: parsed.output.accountId,
    };
    return {
      state: "linked",
      handle: parsed.output.handle,
      accountId: parsed.output.accountId,
      origin: current.origin,
      token: current.token,
    };
  }

  if (!parsed?.success && current.handle && current.accountId) {
    return {
      state: "linked",
      handle: current.handle,
      accountId: current.accountId,
      origin: current.origin,
      token: current.token,
    };
  }

  if (current.expiresAt > Date.now()) {
    return {
      state: "pending",
      code: current.userCode,
      expiresAt: current.expiresAt,
      origin: current.origin,
    };
  }

  pendingHubLink = null;
  return { state: "none", origin: current.origin };
}

const hubLinkStartBody = v.optional(
  v.object({
    userName: v.optional(v.string()),
  }),
);

const completeBody = v.object({
  authUser: v.nullish(v.string()),
  authPassword: v.nullish(v.string()),
  useHubAccount: v.optional(v.boolean()),
  security: v.nullish(
    v.object({
      localNetworkBypass: v.nullish(v.object({ enabled: v.optional(v.boolean()) })),
    }),
  ),
  downloadFolderPath: v.optional(v.string()),
  existingMusic: v.nullish(
    v.object({ path: v.string(), mode: v.picklist(["read-in-place", "import"]) }),
  ),
});

const addExistingMusic = ({ path, mode }: { path: string; mode: "read-in-place" | "import" }) =>
  mode === "import"
    ? startIngest({ sourcePath: path, mode: "copy", monitor: "none" })
    : addReadOnlyFolder(path);

export default new Hono<AppEnv>()
  .basePath("/onboarding")
  .use(async (c, next) => {
    if (dbOps.getSettings().onboardingComplete) {
      return c.json({ error: "Forbidden", message: "Onboarding has already been completed" }, 403);
    }
    await next();
  })
  .get("/hub-link", async (c) => {
    const status = await refreshPendingHubLink();
    if (status.state === "linked") {
      return c.json(
        { state: "linked" as const, handle: status.handle, origin: status.origin },
        200,
      );
    }
    return c.json(status, 200);
  })
  .post("/hub-link", async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => undefined);
    const parsedBody = v.safeParse(hubLinkStartBody, rawBody);
    const userName = (parsedBody.success ? parsedBody.output?.userName?.trim() : "") || "admin";

    abandonPendingHubLink();

    const token = randomBytes(32).toString("base64url");
    const { id: instanceId, secret } = getShareInstance();
    const response = await hubRequest(SHARE_ORIGIN, "/v1/links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId, secret, token, userName }),
    }).catch(() => null);
    const started = response?.ok
      ? v.safeParse(startedSchema, await response.json().catch(() => null))
      : null;
    if (!started?.success) {
      return c.json({ error: "Couldn't reach aurral.org. Try again." }, 502);
    }

    pendingHubLink = {
      origin: SHARE_ORIGIN,
      token,
      userCode: started.output.userCode,
      expiresAt: started.output.expiresAt,
      handle: null,
      accountId: null,
    };
    return c.json(
      {
        state: "pending" as const,
        code: started.output.userCode,
        expiresAt: started.output.expiresAt,
        origin: SHARE_ORIGIN,
      },
      200,
    );
  })
  .delete("/hub-link", (c) => {
    abandonPendingHubLink();
    return c.json({ state: "none" as const, origin: SHARE_ORIGIN }, 200);
  })
  .post("/complete", validate("json", completeBody), async (c) => {
    try {
      const {
        authUser,
        authPassword,
        useHubAccount = false,
        security,
        downloadFolderPath,
        existingMusic,
      } = c.req.valid("json");

      if (!useHubAccount && authPassword != null && authPassword.length > 0) {
        const passwordValidation = requirePasswordStrength(authPassword);
        if (!passwordValidation.valid) {
          return c.json({ error: passwordValidation.error }, 400);
        }
      }

      let verifiedHubLink: {
        origin: string;
        token: string;
        handle: string;
        accountId: string;
      } | null = null;

      if (useHubAccount) {
        const status = await refreshPendingHubLink();
        if (status.state !== "linked") {
          return c.json(
            { error: "Approve the aurral.org link first, or switch to a local account." },
            400,
          );
        }
        verifiedHubLink = {
          origin: status.origin,
          token: status.token,
          handle: status.handle,
          accountId: status.accountId,
        };
      }

      let validatedDownloadFolderPath: string | undefined;
      if (downloadFolderPath !== undefined && downloadFolderPath.trim()) {
        const validation = validateDownloadFolderPath(downloadFolderPath, undefined, {
          create: true,
        });
        if (!validation.valid) {
          return c.json({ error: validation.error, message: validation.error }, 400);
        }
        validatedDownloadFolderPath = validation.path;
        dbOps.updateSettings({ ...dbOps.getSettings(), downloadFolderPath: validation.path });
      }

      if (existingMusic?.path.trim()) {
        try {
          await addExistingMusic({ ...existingMusic, path: existingMusic.path.trim() });
        } catch (error) {
          if (error instanceof ReadOnlyFolderError || error instanceof IngestSourceError) {
            return c.json({ error: error.message, message: error.message }, 400);
          }
          throw error;
        }
      }

      const clientIp = c.var.clientIp || null;
      const userAgent = c.req.header("user-agent") || null;

      const committed = db.transaction(() => {
        const current = dbOps.getSettings();
        if (current.onboardingComplete) {
          return { alreadyCompleted: true as const };
        }

        const nextSettings = {
          ...current,
          onboardingComplete: true,
          ...(validatedDownloadFolderPath !== undefined && {
            downloadFolderPath: validatedDownloadFolderPath,
          }),
          security: {
            ...(current.security || defaultData.settings.security || {}),
            localNetworkBypass: {
              enabled: security?.localNetworkBypass?.enabled === true,
            },
          },
        };
        dbOps.updateSettings(nextSettings);

        let token: string | null = null;
        if (userOps.countUsers() === 0) {
          if (verifiedHubLink) {
            const username = authUser?.trim() || verifiedHubLink.handle || "admin";
            const user = userOps.createUser(
              username,
              hashPassword(randomBytes(32).toString("hex")),
              "admin",
              null,
              false,
              true,
              null,
            );
            if (user) {
              saveApprovedOnboardingHubLink(user.id, {
                origin: verifiedHubLink.origin,
                token: verifiedHubLink.token,
                handle: verifiedHubLink.handle,
                accountId: verifiedHubLink.accountId,
                allowSignIn: true,
              });
              token = createSession(user.id, clientIp, userAgent, { reauthenticated: true }).token;
            }
          } else if (authPassword) {
            const user = userOps.createUser(
              authUser?.trim() || "admin",
              hashPassword(authPassword),
              "admin",
              null,
              true,
              true,
              authPassword,
            );
            if (user) {
              token = createSession(user.id, clientIp, userAgent, { reauthenticated: true }).token;
            }
          }
        }

        return { alreadyCompleted: false as const, token };
      })();

      if (committed.alreadyCompleted) {
        return c.json(
          { error: "Forbidden", message: "Onboarding has already been completed" },
          403,
        );
      }

      if (verifiedHubLink) {
        pendingHubLink = null;
      } else {
        abandonPendingHubLink();
      }

      reconcileLocalNetworkBypassSetting();
      await refreshLibraryFileWatcher();
      enqueueDiscoveryRefresh({ reason: "onboarding" });

      return c.json({ success: true, token: committed.token }, 200);
    } catch (error) {
      const failure = asAppError(error);
      logger.error("onboarding", "Complete error:", { message: failure?.message });
      return c.json({ error: "Failed to save onboarding", message: failure?.message }, 500);
    }
  });
