import { forgetHubLink, linkedLink } from "../services/hubLink.ts";
import {
  hasUsableSignInMethod,
  reauthRequiredPayload,
  type ReauthMethod,
} from "../services/authMethods.ts";
import { releaseDeletedUserFromPlaylists } from "../services/playlists/playlistMembers.ts";
import { Hono } from "hono";
import * as v from "valibot";
import { userOps, dbOps, userIdentityOps } from "../db/helpers/index.ts";
import { playlistFolders, playlistIds } from "../db/helpers/settings.ts";
import { hashPassword, verifyPassword } from "../services/passwordHash.ts";
import {
  requireAuth,
  requireAdmin,
  requireRecentAuth,
  requireUserAccount,
} from "../middleware/guards.ts";
import { logFailedSignIn } from "../middleware/signInLog.ts";
import { validate } from "../middleware/validate.ts";
import type { AppEnv } from "../middleware/requestUser.ts";
import { normalizeUserThemeDocument, ThemeValidationError } from "../services/userTheme.ts";
import {
  getUserApiKey,
  isRecentlyAuthenticated,
  reconcileLocalNetworkBypassSetting,
  requirePasswordStrength,
  rotateUserApiKey,
} from "../services/auth.ts";
import { deleteSessionsByUserId } from "../config/session-helpers.ts";
import { revokePluginUserTokensForUser } from "../services/plugins/pluginUserTokens.ts";
import { websocketService } from "../services/websocketService.ts";
import {
  getUserDiscoveryNamespace,
  requestUserDiscoveryRefresh,
} from "../services/discovery/index.ts";
import {
  getListenHistory,
  ListenHistoryError,
  updateListenHistory,
} from "../services/listeningHistory.ts";
import { asAppError } from "../../lib/errors.ts";
import { normalizeDiscoverLayout } from "../../lib/discoverLayout.ts";
import { getBlendSetting, setBlendSetting } from "../services/discovery/mixes.ts";
import { flowPlaylistConfig } from "../services/playlists/flowPlaylistConfig.ts";

type UserUpdate = Parameters<typeof userOps.updateUser>[1];

const reconcileLocalBypassAfterUserMutation = () => {
  const result = reconcileLocalNetworkBypassSetting();
  if (result.changed) {
    websocketService.reconcileAuthState();
  }
  return result;
};

const isValidPermissions = (permissions: unknown): permissions is Record<string, boolean> =>
  typeof permissions === "object" &&
  permissions !== null &&
  !Array.isArray(permissions) &&
  Object.values(permissions).every((value) => typeof value === "boolean");

const INVALID_PERMISSIONS_ERROR = "Permissions must be true or false";
const VALID_STATUSES = ["active", "suspended", "disabled"];

const createUserBody = v.object({
  username: v.optional(v.string()),
  password: v.optional(v.string()),
  role: v.optional(v.string()),
  permissions: v.optional(v.unknown()),
});
const nullableText = v.optional(v.nullable(v.string()));
const updateUserBody = v.object({
  password: v.optional(v.string()),
  currentPassword: v.optional(v.string()),
  permissions: v.optional(v.unknown()),
  role: v.optional(v.string()),
  status: v.optional(v.string()),
});
const listenHistoryBody = v.partial(v.object({ listenbrainz: nullableText, koito: nullableText }));
const themeBody = v.object({ theme: v.optional(v.unknown()) });
const discoverLayoutBody = v.object({ layout: v.optional(v.unknown()) });
const blendBody = v.object({ enabled: v.boolean() });
const playlistOrderBody = v.object({
  ids: playlistIds,
  folders: v.optional(playlistFolders),
});
function sidebarOrder(ids: string[], folders: v.InferOutput<typeof playlistFolders>) {
  return { ids, ...(folders.length > 0 && { folders }) };
}

const passwordBody = v.object({
  currentPassword: v.optional(v.string()),
  newPassword: v.optional(v.string()),
});

function validateCreateUserInput(input: {
  username?: string;
  password?: string;
  permissions?: unknown;
}): { error: string; status: 400 | 409 } | { username: string; password: string } {
  const un = (input.username || "").trim();
  if (!un || !input.password) return { error: "Username and password required", status: 400 };
  if (input.permissions && !isValidPermissions(input.permissions)) {
    return { error: INVALID_PERMISSIONS_ERROR, status: 400 };
  }
  if (userOps.getUserByUsername(un)) return { error: "Username already exists", status: 409 };
  const passwordValidation = requirePasswordStrength(input.password);
  if (!passwordValidation.valid) {
    return { error: passwordValidation.error || "Invalid password", status: 400 };
  }
  return { username: un, password: input.password };
}

function buildSelfPasswordUpdates(
  body: { password?: string; currentPassword?: string },
  existing: NonNullable<ReturnType<typeof userOps.getUserById>>,
): { error: string; status: 400 } | { updates: UserUpdate } {
  if (!body.password) return { updates: {} };
  if (!body.currentPassword) {
    return { error: "currentPassword required to change password", status: 400 };
  }
  if (!verifyPassword(body.currentPassword, existing.passwordHash)) {
    return { error: "Current password is incorrect", status: 400 };
  }
  const passwordValidation = requirePasswordStrength(body.password);
  if (!passwordValidation.valid) {
    return { error: passwordValidation.error || "Invalid password", status: 400 };
  }
  return {
    updates: {
      passwordHash: hashPassword(body.password),
      hasLocalPassword: true,
      subsonicPassword: body.password,
    },
  };
}

function buildAdminUserUpdates(
  body: {
    password?: string;
    permissions?: unknown;
    role?: string;
    status?: string;
  },
  existing: NonNullable<ReturnType<typeof userOps.getUserById>>,
  isSelf: boolean,
  actingUserId: number,
  authHeader: string | undefined,
):
  | { error: string; message?: string; methods?: ReauthMethod[]; status: 400 | 401 }
  | { updates: UserUpdate } {
  const updates: UserUpdate = {};
  if (body.password) {
    if (!isSelf && !isRecentlyAuthenticated(authHeader)) {
      return {
        ...reauthRequiredPayload(actingUserId),
        status: 401,
      };
    }
    const passwordValidation = requirePasswordStrength(body.password);
    if (!passwordValidation.valid) {
      return { error: passwordValidation.error || "Invalid password", status: 400 };
    }
    updates.passwordHash = hashPassword(body.password);
    updates.hasLocalPassword = true;
    updates.subsonicPassword = body.password;
  }
  if (body.permissions !== undefined) {
    updates.permissions = isValidPermissions(body.permissions) ? body.permissions : {};
  }
  if (body.role !== undefined) {
    updates.role = body.role;
    updates.roleSource = "local";
  }
  if (body.status !== undefined) {
    if (existing.isProtected && body.status !== "active") {
      return {
        error: "You cannot suspend or disable a protected recovery account",
        status: 400,
      };
    }
    updates.status = body.status;
  }
  return { updates };
}

function validateUserPatchFields(body: v.InferOutput<typeof updateUserBody>): string | null {
  if (body.status !== undefined && !VALID_STATUSES.includes(body.status)) return "Invalid status";
  if (body.permissions != null && !isValidPermissions(body.permissions)) {
    return INVALID_PERMISSIONS_ERROR;
  }
  return null;
}

function executeSelfUserPatch(
  id: number,
  body: v.InferOutput<typeof updateUserBody>,
  existing: NonNullable<ReturnType<typeof userOps.getUserById>>,
) {
  if (body.permissions !== undefined || body.role !== undefined || body.status !== undefined) {
    return { status: 403 as const, body: { error: "Forbidden" } };
  }
  const built = buildSelfPasswordUpdates(body, existing);
  if ("error" in built) return { status: built.status, body: { error: built.error } };
  if (Object.keys(built.updates).length === 0) {
    return { status: 200 as const, body: { id, username: existing.username, role: existing.role } };
  }
  const updated = userOps.updateUser(id, built.updates);
  if (built.updates.passwordHash) deleteSessionsByUserId(id);
  return { status: 200 as const, body: updated };
}

function executeAdminUserPatch(
  id: number,
  body: v.InferOutput<typeof updateUserBody>,
  existing: NonNullable<ReturnType<typeof userOps.getUserById>>,
  isSelf: boolean,
  actingUserId: number,
  authHeader: string | undefined,
) {
  const built = buildAdminUserUpdates(body, existing, isSelf, actingUserId, authHeader);
  if ("error" in built) {
    return {
      status: built.status,
      body: {
        error: built.error,
        ...(built.message && { message: built.message }),
        ...(built.methods && { methods: built.methods }),
      },
    };
  }
  if (Object.keys(built.updates).length === 0) {
    return {
      status: 200 as const,
      body: {
        id: existing.id,
        username: existing.username,
        role: existing.role,
        permissions: existing.permissions,
      },
    };
  }
  const updated = userOps.updateUser(id, built.updates);
  if (built.updates.status && built.updates.status !== "active") {
    deleteSessionsByUserId(id);
    revokePluginUserTokensForUser(id);
  }
  if (built.updates.permissions || built.updates.role || built.updates.status) {
    websocketService.disconnectUser(id);
  }
  reconcileLocalBypassAfterUserMutation();
  return { status: 200 as const, body: updated };
}

export default new Hono<AppEnv>()
  .basePath("/users")
  .get("/", requireAuth, requireAdmin, async (c) => {
    try {
      const users = userOps.getAllUsers();
      return c.json(
        users.map((user) => ({
          ...user,
          listenHistory: getListenHistory(user.id),
          hubSignInOnly:
            user.status === "active" &&
            Boolean(linkedLink(user.id)?.allow_sign_in === 1) &&
            !hasUsableSignInMethod(user.id, { excludeHubSignIn: true }),
        })),
        200,
      );
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to list users", message: failure?.message }, 500);
    }
  })
  .post("/", requireAuth, requireAdmin, validate("json", createUserBody), (c) => {
    try {
      const body = c.req.valid("json");
      const validated = validateCreateUserInput(body);
      if ("error" in validated) return c.json({ error: validated.error }, validated.status);
      const role = body.role ?? "user";
      const hash = hashPassword(validated.password);
      const perms = isValidPermissions(body.permissions) ? body.permissions : null;
      const created = userOps.createUser(
        validated.username,
        hash,
        role,
        perms,
        true,
        false,
        validated.password,
      );
      if (!created) return c.json({ error: "Failed to create user" }, 500);
      reconcileLocalBypassAfterUserMutation();
      return c.json(
        {
          id: created.id,
          username: created.username,
          role: created.role,
          permissions: created.permissions,
        },
        201,
      );
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to create user", message: failure?.message }, 500);
    }
  })
  .patch("/:id", requireAuth, validate("json", updateUserBody), (c) => {
    try {
      const id = parseInt(c.req.param("id"), 10);
      const isAdmin = c.var.user.role === "admin";
      const isSelf = c.var.user.id === id;
      if (!isAdmin && !isSelf) return c.json({ error: "Forbidden" }, 403);
      const existing = userOps.getUserById(id);
      if (!existing) return c.json({ error: "User not found" }, 404);
      const body = c.req.valid("json");
      const fieldError = validateUserPatchFields(body);
      if (fieldError) return c.json({ error: fieldError }, 400);
      const result = isAdmin
        ? executeAdminUserPatch(
            id,
            body,
            existing,
            isSelf,
            c.var.user.id,
            c.req.header("authorization"),
          )
        : executeSelfUserPatch(id, body, existing);
      return c.json(result.body, result.status);
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to update user", message: failure?.message }, 500);
    }
  })
  .get("/me/api-key", requireAuth, requireUserAccount, (c) => {
    const apiKey = getUserApiKey(c.var.user.id);
    return apiKey ? c.json({ apiKey }, 200) : c.json({ error: "Failed to load API key" }, 500);
  })
  .post("/me/api-key/rotate", requireAuth, requireUserAccount, (c) => {
    const apiKey = rotateUserApiKey(c.var.user.id);
    return apiKey ? c.json({ apiKey }, 200) : c.json({ error: "Failed to rotate API key" }, 500);
  })
  .get("/me/listening-history", requireAuth, requireUserAccount, (c) =>
    c.json(getListenHistory(c.var.user.id), 200),
  )
  .patch(
    "/me/listening-history",
    requireAuth,
    requireUserAccount,
    validate("json", listenHistoryBody),
    (c) => {
      try {
        const { history, changed } = updateListenHistory(c.var.user.id, c.req.valid("json"));
        if (changed) requestUserDiscoveryRefresh(c.var.user.id, { reason: "listening_history" });
        return c.json(history, 200);
      } catch (error) {
        if (error instanceof ListenHistoryError) return c.json({ error: error.message }, 400);
        throw error;
      }
    },
  )
  .get("/me/theme", requireAuth, requireUserAccount, (c) => {
    try {
      const stored = dbOps.getUserTheme(c.var.user.id);
      let theme = null;
      try {
        theme = stored ? normalizeUserThemeDocument(stored) : null;
      } catch {
        theme = null;
      }
      return c.json({ theme }, 200);
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to get theme", message: failure?.message }, 500);
    }
  })
  .put("/me/theme", requireAuth, requireUserAccount, validate("json", themeBody), (c) => {
    try {
      const theme = normalizeUserThemeDocument(c.req.valid("json").theme);
      dbOps.setUserTheme(c.var.user.id, theme);
      return c.json({ theme }, 200);
    } catch (e) {
      const failure = asAppError(e);
      if (e instanceof ThemeValidationError) {
        return c.json({ error: "Invalid theme", message: failure?.message, field: "theme" }, 400);
      }
      return c.json({ error: "Failed to save theme", message: failure?.message }, 500);
    }
  })
  .get("/me/blend", requireAuth, async (c) => c.json(await getBlendSetting(c.var.user.id), 200))
  .put("/me/blend", requireAuth, validate("json", blendBody), async (c) =>
    c.json(await setBlendSetting(c.var.user.id, c.req.valid("json").enabled), 200),
  )
  .get("/me/discover-layout", requireAuth, (c) => {
    try {
      const user = userOps.getUserById(c.var.user.id);
      if (!user) {
        return c.json({ error: "User not found" }, 404);
      }
      const storedLayout = dbOps.getUserDiscoverLayout(c.var.user.id);
      return c.json({ layout: normalizeDiscoverLayout(storedLayout) }, 200);
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to get discover layout", message: failure?.message }, 500);
    }
  })
  .patch("/me/discover-layout", requireAuth, validate("json", discoverLayoutBody), (c) => {
    try {
      const user = userOps.getUserById(c.var.user.id);
      if (!user) {
        return c.json({ error: "User not found" }, 404);
      }
      const normalized = normalizeDiscoverLayout(c.req.valid("json").layout);
      if (!normalized) {
        return c.json(
          {
            error: "Invalid discover layout",
            message: "layout must be an array of discover section entries",
            field: "layout",
          },
          400,
        );
      }
      dbOps.setUserDiscoverLayout(c.var.user.id, normalized);
      return c.json(
        { layout: normalizeDiscoverLayout(dbOps.getUserDiscoverLayout(c.var.user.id)) },
        200,
      );
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to save discover layout", message: failure?.message }, 500);
    }
  })
  .get("/me/playlist-order", requireAuth, requireUserAccount, (c) =>
    c.json(
      sidebarOrder(
        dbOps.getUserPlaylistOrder(c.var.user.id),
        dbOps.getUserPlaylistFolders(c.var.user.id),
      ),
      200,
    ),
  )
  .put(
    "/me/playlist-order",
    requireAuth,
    requireUserAccount,
    validate("json", playlistOrderBody),
    (c) => {
      const { user } = c.var;
      const visible = new Set(
        [
          ...flowPlaylistConfig.getFlowsForUser(user),
          ...flowPlaylistConfig.getStaticPlaylistsForUser(user),
        ].map(({ id }) => id),
      );
      const body = c.req.valid("json");
      const ids = [...new Set(body.ids)].filter((id) => visible.has(id));
      const folders = body.folders?.map((folder) => ({
        ...folder,
        ids: folder.ids.filter((id) => visible.delete(id)),
      }));
      dbOps.setUserPlaylistOrder(user.id, ids);
      if (folders) dbOps.setUserPlaylistFolders(user.id, folders);
      return c.json(sidebarOrder(ids, folders ?? dbOps.getUserPlaylistFolders(user.id)), 200);
    },
  )
  .post("/me/password", requireAuth, requireRecentAuth(), validate("json", passwordBody), (c) => {
    try {
      const { currentPassword, newPassword } = c.req.valid("json");
      if (!newPassword) {
        return c.json({ error: "New password required" }, 400);
      }
      const passwordValidation = requirePasswordStrength(newPassword);
      if (!passwordValidation.valid) {
        return c.json({ error: passwordValidation.error }, 400);
      }
      const u = userOps.getUserById(c.var.user.id);
      if (!u) {
        return c.json({ error: "Current password is incorrect" }, 400);
      }
      if (u.hasLocalPassword && !verifyPassword(currentPassword || "", u.passwordHash)) {
        logFailedSignIn(c);
        return c.json({ error: "Current password is incorrect" }, 400);
      }
      userOps.updateUser(c.var.user.id, {
        passwordHash: hashPassword(newPassword),
        hasLocalPassword: true,
        subsonicPassword: newPassword,
      });
      deleteSessionsByUserId(c.var.user.id);
      return c.json({ success: true }, 200);
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to change password", message: failure?.message }, 500);
    }
  })
  .delete("/:id", requireAuth, requireAdmin, async (c) => {
    try {
      const id = parseInt(c.req.param("id"), 10);
      if (c.var.user.id === id) {
        return c.json({ error: "Cannot delete your own account" }, 400);
      }
      const existing = userOps.getUserById(id);
      if (!existing) {
        return c.json({ error: "User not found" }, 404);
      }
      deleteSessionsByUserId(id);
      revokePluginUserTokensForUser(id);
      forgetHubLink(id, { force: true });
      await releaseDeletedUserFromPlaylists(id);
      userOps.deleteUser(id);
      dbOps.deleteUserSettings(id);
      dbOps.deleteDiscoveryCacheByPrefix(`${getUserDiscoveryNamespace(id)}:`);
      reconcileLocalBypassAfterUserMutation();
      return c.json({ success: true }, 200);
    } catch (e) {
      const failure = asAppError(e);
      return c.json({ error: "Failed to delete user", message: failure?.message }, 500);
    }
  })
  .get("/me/identities", requireAuth, (c) => {
    const user = userOps.getUserById(c.var.user.id);
    if (!user) {
      return c.json({ error: "User not found" }, 404);
    }
    return c.json(
      {
        hasLocalPassword: user.hasLocalPassword,
        identities: userIdentityOps.getForUser(c.var.user.id).map((identity) => ({
          id: identity.id,
          providerType: identity.providerType,
          providerKey: identity.providerKey,
          displayName: identity.displayName,
          linkedAt: identity.linkedAt,
        })),
      },
      200,
    );
  })
  .delete("/me/identities/:id", requireAuth, requireRecentAuth(), async (c) => {
    const identityId = parseInt(c.req.param("id"), 10);
    const identity = userIdentityOps.getById(identityId);
    if (!identity || identity.userId !== c.var.user.id) {
      return c.json({ error: "Identity not found" }, 404);
    }

    if (!hasUsableSignInMethod(c.var.user.id, { excludeIdentityId: identityId })) {
      return c.json(
        {
          error: "last_auth_method",
          message:
            "This is your only way to sign in. Set a local password or link another account before removing it.",
        },
        400,
      );
    }

    userIdentityOps.unlink(identityId);
    return c.json({ success: true }, 200);
  });
