import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import * as v from "valibot";
import { db } from "../config/db-sqlite.ts";
import { dbOps, userOps } from "../db/helpers/index.ts";
import { hashPassword } from "../services/passwordHash.ts";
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
import { connectRestore } from "./shared/connectRestore.ts";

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

type PendingHubLinkState =
  | { state: "none"; origin: string }
  | { state: "pending"; code: string; expiresAt: number; origin: string }
  | { state: "linked"; handle: string; accountId: string; origin: string; token: string };

function fallbackPendingHubLinkState(
  current: NonNullable<typeof pendingHubLink>,
): PendingHubLinkState {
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

function resolveLinkedResponseStatus(
  current: NonNullable<typeof pendingHubLink>,
  responseOk: boolean,
  body: unknown,
): PendingHubLinkState {
  const parsed = responseOk ? v.safeParse(statusSchema, body) : null;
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
    return fallbackPendingHubLinkState(current);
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

async function refreshPendingHubLink(): Promise<PendingHubLinkState> {
  const current = pendingHubLink;
  if (!current) return { state: "none", origin: SHARE_ORIGIN };

  const response = await hubRequest(current.origin, "/v1/link", {
    headers: { Authorization: `Bearer ${current.token}` },
  }).catch(() => null);

  if (!response) {
    if (pendingHubLink?.token !== current.token) return { state: "none", origin: current.origin };
    return fallbackPendingHubLinkState(current);
  }

  const body: unknown = await response.json().catch(() => null);
  if (response.status === 401 && v.is(revokedSchema, body)) {
    if (pendingHubLink?.token === current.token) pendingHubLink = null;
    return { state: "none", origin: current.origin };
  }

  if (pendingHubLink?.token !== current.token) return { state: "none", origin: current.origin };
  return resolveLinkedResponseStatus(current, response.ok, body);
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

type VerifiedOnboardingHubLink = {
  origin: string;
  token: string;
  handle: string;
  accountId: string;
};

async function resolveOnboardingAuth(
  body: v.InferOutput<typeof completeBody>,
): Promise<{ error: string } | { verifiedHubLink: VerifiedOnboardingHubLink | null }> {
  const { authPassword, useHubAccount = false } = body;
  if (!useHubAccount) {
    if (authPassword) {
      const passwordValidation = requirePasswordStrength(authPassword);
      if (!passwordValidation.valid) {
        return { error: passwordValidation.error || "Invalid password" };
      }
    }
    return { verifiedHubLink: null };
  }
  const status = await refreshPendingHubLink();
  if (status.state !== "linked") {
    return { error: "Approve the aurral.org link first, or switch to a local account." };
  }
  return {
    verifiedHubLink: {
      origin: status.origin,
      token: status.token,
      handle: status.handle,
      accountId: status.accountId,
    },
  };
}

async function prepareOnboardingInputs(body: v.InferOutput<typeof completeBody>): Promise<
  | { error: string; message?: string }
  | {
      verifiedHubLink: VerifiedOnboardingHubLink | null;
      validatedDownloadFolderPath: string | undefined;
    }
> {
  const auth = await resolveOnboardingAuth(body);
  if ("error" in auth) return auth;

  let validatedDownloadFolderPath: string | undefined;
  if (body.downloadFolderPath?.trim()) {
    const validation = validateDownloadFolderPath(body.downloadFolderPath, undefined, {
      create: true,
    });
    if (!validation.valid) return { error: validation.error, message: validation.error };
    validatedDownloadFolderPath = validation.path;
    dbOps.updateSettings({ ...dbOps.getSettings(), downloadFolderPath: validation.path });
  }

  if (body.existingMusic?.path.trim()) {
    try {
      await addExistingMusic({ ...body.existingMusic, path: body.existingMusic.path.trim() });
    } catch (error) {
      if (error instanceof ReadOnlyFolderError || error instanceof IngestSourceError) {
        return { error: error.message, message: error.message };
      }
      throw error;
    }
  }

  return { verifiedHubLink: auth.verifiedHubLink, validatedDownloadFolderPath };
}

function createInitialAdminSession(params: {
  authUser: string | null | undefined;
  authPassword: string | null | undefined;
  verifiedHubLink: VerifiedOnboardingHubLink | null;
  clientIp: string | null;
  userAgent: string | null;
}): string | null {
  if (userOps.countUsers() !== 0) return null;
  if (params.verifiedHubLink) {
    const username = params.authUser?.trim() || params.verifiedHubLink.handle || "admin";
    const user = userOps.createUser(
      username,
      hashPassword(randomBytes(32).toString("hex")),
      "admin",
      null,
      false,
      true,
      null,
    );
    if (!user) return null;
    saveApprovedOnboardingHubLink(user.id, { ...params.verifiedHubLink, allowSignIn: true });
    return createSession(user.id, params.clientIp, params.userAgent, { reauthenticated: true })
      .token;
  }
  if (!params.authPassword) return null;
  const user = userOps.createUser(
    params.authUser?.trim() || "admin",
    hashPassword(params.authPassword),
    "admin",
    null,
    true,
    true,
    params.authPassword,
  );
  if (!user) return null;
  return createSession(user.id, params.clientIp, params.userAgent, { reauthenticated: true }).token;
}

export default new Hono<AppEnv>()
  .basePath("/onboarding")
  .use(async (c, next) => {
    if (dbOps.getSettings().onboardingComplete) {
      return c.json({ error: "Forbidden", message: "Onboarding has already been completed" }, 403);
    }
    await next();
  })
  .route("/restore", connectRestore)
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
    let fetchError: unknown = null;
    const response = await hubRequest(SHARE_ORIGIN, "/v1/links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId, secret, token, userName }),
    }).catch((error: unknown) => {
      fetchError = error;
      return null;
    });
    const started = response?.ok
      ? v.safeParse(startedSchema, await response.json().catch(() => null))
      : null;
    if (!started?.success) {
      logger.warn("onboarding", "Failed to start onboarding hub link", {
        origin: SHARE_ORIGIN,
        status: response?.status ?? null,
        error: fetchError instanceof Error ? fetchError.message : undefined,
      });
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
      const body = c.req.valid("json");
      const prepared = await prepareOnboardingInputs(body);
      if ("error" in prepared) {
        return c.json(
          prepared.message
            ? { error: prepared.error, message: prepared.message }
            : { error: prepared.error },
          400,
        );
      }
      const { verifiedHubLink, validatedDownloadFolderPath } = prepared;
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
            ...current.security,
            localNetworkBypass: {
              enabled: body.security?.localNetworkBypass?.enabled === true,
            },
          },
        };
        dbOps.updateSettings(nextSettings);

        const token = createInitialAdminSession({
          authUser: body.authUser,
          authPassword: body.authPassword,
          verifiedHubLink,
          clientIp,
          userAgent,
        });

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
