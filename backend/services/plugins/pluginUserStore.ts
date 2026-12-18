import * as v from "valibot";
import { normalizeTextList } from "../../../lib/flows.ts";
import { db, dbHelpers } from "../../config/db-sqlite.ts";
import { decryptWithKey, encryptWithKey } from "../../config/encryption.ts";
import { getSettingsEncryptionKey } from "../../db/helpers/rawSettings.ts";
import type { PluginUserPreferencesRow, PluginUserSettingsRow } from "../../db/rows.ts";
import {
  pluginSettingValues,
  type PluginFormField,
  type PluginSectionPlacement,
} from "./pluginContract.ts";
import type { InstalledPlugin } from "./pluginStore.ts";

const MAX_TEXT_SETTING = 2000;
const hiddenPlacementsSchema = v.array(v.string());

export type PluginSettingValues = v.InferOutput<typeof pluginSettingValues>;
export type PluginUserPreferences = {
  pluginId: string;
  pinned: boolean;
  hiddenPlacements: string[];
};

const selectUserSetting = db.prepare<[number, string], PluginUserSettingsRow>(
  "SELECT * FROM plugin_user_settings WHERE user_id = ? AND plugin_id = ?",
);
const upsertUserSetting = db.prepare<[number, string, string, number]>(`
  INSERT INTO plugin_user_settings (user_id, plugin_id, settings, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(user_id, plugin_id) DO UPDATE SET settings = excluded.settings, updated_at = excluded.updated_at
`);
const deleteUserSetting = db.prepare<[number, string]>(
  "DELETE FROM plugin_user_settings WHERE user_id = ? AND plugin_id = ?",
);
const deletePluginAllUserSettings = db.prepare<[string]>(
  "DELETE FROM plugin_user_settings WHERE plugin_id = ?",
);

const selectUserPrefsForUser = db.prepare<[number], PluginUserPreferencesRow>(
  "SELECT * FROM plugin_user_preferences WHERE user_id = ?",
);
const selectUserPref = db.prepare<[number, string], PluginUserPreferencesRow>(
  "SELECT * FROM plugin_user_preferences WHERE user_id = ? AND plugin_id = ?",
);
const upsertUserPref = db.prepare<[number, string, number, string, number]>(`
  INSERT INTO plugin_user_preferences (user_id, plugin_id, pinned, hidden_placements, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(user_id, plugin_id) DO UPDATE SET
    pinned = excluded.pinned,
    hidden_placements = excluded.hidden_placements,
    updated_at = excluded.updated_at
`);
const deletePluginAllUserPrefs = db.prepare<[string]>(
  "DELETE FROM plugin_user_preferences WHERE plugin_id = ?",
);

function decryptUserSettings(stored: string): PluginSettingValues {
  if (!stored) return {};
  const json = decryptWithKey(stored, getSettingsEncryptionKey());
  return dbHelpers.readJSON(pluginSettingValues, json, "plugin user settings") ?? {};
}

export function readPluginUserSettingsRaw(userId: number, pluginId: string): PluginSettingValues {
  if (!Number.isSafeInteger(userId) || userId <= 0) return {};
  const row = selectUserSetting.get(userId, pluginId);
  return row ? decryptUserSettings(row.settings) : {};
}

export function resolvePluginUserSettings(
  userId: number,
  plugin: Pick<InstalledPlugin, "id" | "manifest">,
): PluginSettingValues {
  const fields = plugin.manifest.personalSettings;
  if (!fields.length || !Number.isSafeInteger(userId) || userId <= 0) return {};
  const stored = readPluginUserSettingsRaw(userId, plugin.id);
  const defaults = Object.fromEntries(
    fields.flatMap((field) => {
      if (field.default !== undefined) return [[field.key, field.default]];
      if (field.type === "boolean") return [[field.key, false]];
      return [];
    }),
  );
  const allowed = new Set(fields.map((field) => field.key));
  const filtered = Object.fromEntries(Object.entries(stored).filter(([key]) => allowed.has(key)));
  return { ...defaults, ...filtered };
}

export function redactPluginUserSettings(
  fields: readonly PluginFormField[],
  values: PluginSettingValues,
) {
  const secretKeys = new Set(
    fields.filter((field) => field.type === "password").map((field) => field.key),
  );
  const visible: PluginSettingValues = {};
  const configuredSecrets: string[] = [];
  for (const field of fields) {
    const value = values[field.key];
    if (secretKeys.has(field.key)) {
      if (typeof value === "string" && value.length > 0) configuredSecrets.push(field.key);
      continue;
    }
    if (value !== undefined) visible[field.key] = value;
  }
  return { values: visible, configuredSecrets };
}

function validateNumberField(
  field: PluginFormField,
  raw: unknown,
): { ok: true; value: number } | { ok: false; message: string } {
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(numeric)) return { ok: false, message: `${field.label}: enter a number` };
  if (field.min !== undefined && numeric < field.min) {
    return { ok: false, message: `${field.label}: must be at least ${field.min}` };
  }
  if (field.max !== undefined && numeric > field.max) {
    return { ok: false, message: `${field.label}: must be at most ${field.max}` };
  }
  return { ok: true, value: numeric };
}

function validateStringField(
  field: PluginFormField,
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (typeof raw !== "string") return { ok: false, message: `${field.label}: expected text` };
  const maxLength = field.maxLength ?? MAX_TEXT_SETTING;
  if (field.type === "tags") {
    const normalized = normalizeTextList(raw.split(",")).join(", ");
    if (normalized.length > maxLength) {
      return { ok: false, message: `${field.label}: at most ${maxLength} characters` };
    }
    return { ok: true, value: normalized || undefined };
  }
  if (field.type === "select") {
    if (!field.options?.some((option) => option.value === raw)) {
      return { ok: false, message: `${field.label}: choose a valid option` };
    }
    return { ok: true, value: raw };
  }
  if (raw.length > maxLength) {
    return { ok: false, message: `${field.label}: at most ${maxLength} characters` };
  }
  if (field.pattern && !new RegExp(field.pattern).test(raw)) {
    return { ok: false, message: `${field.label}: doesn't match the expected format` };
  }
  return { ok: true, value: raw };
}

function validateSingleField(
  field: PluginFormField,
  raw: unknown,
  requireRequired: boolean,
): { ok: true; value: string | number | boolean | undefined } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === "") {
    if (requireRequired && field.required && field.type !== "boolean") {
      return { ok: false, message: `Enter ${field.label}` };
    }
    return { ok: true, value: undefined };
  }
  if (field.type === "boolean") {
    return typeof raw === "boolean"
      ? { ok: true, value: raw }
      : { ok: false, message: `${field.label}: expected boolean` };
  }
  if (field.type === "number") return validateNumberField(field, raw);
  return validateStringField(field, raw);
}

export function validateFieldValues(
  fields: readonly PluginFormField[],
  input: Record<string, unknown>,
  options: { requireRequired?: boolean; existing?: PluginSettingValues } = {},
): { ok: true; values: PluginSettingValues } | { ok: false; message: string } {
  const values: PluginSettingValues = {};
  for (const field of fields) {
    const raw = Object.hasOwn(input, field.key) ? input[field.key] : options.existing?.[field.key];
    const checked = validateSingleField(field, raw, options.requireRequired === true);
    if (!checked.ok) return checked;
    if (checked.value !== undefined) values[field.key] = checked.value;
  }
  return { ok: true, values };
}

export function savePluginUserSettings(
  userId: number,
  pluginId: string,
  values: PluginSettingValues,
) {
  const encrypted = encryptWithKey(JSON.stringify(values), getSettingsEncryptionKey()) ?? "";
  upsertUserSetting.run(userId, pluginId, encrypted, Date.now());
}

export function clearPluginUserSettings(userId: number, pluginId: string) {
  deleteUserSetting.run(userId, pluginId);
}

export function purgePluginUserData(pluginId: string) {
  deletePluginAllUserSettings.run(pluginId);
  deletePluginAllUserPrefs.run(pluginId);
}

function readPrefRow(row: PluginUserPreferencesRow): PluginUserPreferences {
  return {
    pluginId: row.plugin_id,
    pinned: row.pinned === 1,
    hiddenPlacements:
      dbHelpers.readJSON(
        hiddenPlacementsSchema,
        row.hidden_placements,
        "plugin hidden placements",
      ) ?? [],
  };
}

export function listPluginUserPreferences(userId: number): Map<string, PluginUserPreferences> {
  if (!Number.isSafeInteger(userId) || userId <= 0) return new Map();
  return new Map(
    selectUserPrefsForUser.all(userId).map((row) => [row.plugin_id, readPrefRow(row)]),
  );
}

export function readPluginUserPreference(userId: number, pluginId: string): PluginUserPreferences {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return { pluginId, pinned: false, hiddenPlacements: [] };
  }
  const row = selectUserPref.get(userId, pluginId);
  return row ? readPrefRow(row) : { pluginId, pinned: false, hiddenPlacements: [] };
}

export function savePluginUserPreference(
  userId: number,
  pluginId: string,
  patch: { pinned?: boolean; hiddenPlacements?: string[] },
) {
  const current = readPluginUserPreference(userId, pluginId);
  const pinned = patch.pinned ?? current.pinned;
  const hiddenPlacements = patch.hiddenPlacements
    ? [...new Set(patch.hiddenPlacements)]
    : current.hiddenPlacements;
  upsertUserPref.run(
    userId,
    pluginId,
    pinned ? 1 : 0,
    JSON.stringify(hiddenPlacements),
    Date.now(),
  );
  return { pluginId, pinned, hiddenPlacements };
}

export function isPlacementHiddenForUser(
  userId: number,
  pluginId: string,
  placement: PluginSectionPlacement | "search" | "home",
) {
  const pref = readPluginUserPreference(userId, pluginId);
  return pref.hiddenPlacements.includes(placement);
}
