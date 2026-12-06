import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  SETTINGS_SEARCH_ITEMS,
  resolveSettingsPath,
  searchSettings,
  type SettingsSearchContext,
} from "../../frontend/src/pages/Settings/settingsSections.ts";

const everything: SettingsSearchContext = {
  canManageServer: true,
  desktop: true,
  signInMethods: true,
  googleOAuth: true,
  sidebarArt: true,
};

const paths = (query: string, context = everything) =>
  searchSettings(query, context).map((result) => result.path);

test("every searchable group is a group title the settings pages render", () => {
  const settingsDir = path.resolve(import.meta.dirname, "../../frontend/src/pages/Settings");
  const titles = new Set(
    readdirSync(settingsDir, { recursive: true })
      .filter((file) => String(file).endsWith(".tsx"))
      .flatMap((file) =>
        readFileSync(path.join(settingsDir, String(file)), "utf8")
          .split("<SettingsGroup")
          .slice(1)
          .map((tag) => /^[^<]*?\btitle="([^"]+)"/.exec(tag)?.[1]),
      ),
  );
  const missing = SETTINGS_SEARCH_ITEMS.flatMap((item) =>
    item.group && !titles.has(item.group) ? [`${item.section.id}: ${item.group}`] : [],
  );
  assert.deepEqual(missing, []);
});

test("settings search opens services on their own page and groups on their section", () => {
  assert.deepEqual(paths("slskd"), ["downloads/slskd"]);
  assert.deepEqual(paths("soulseek"), ["downloads/slskd"]);
  assert.ok(paths("sso").includes("users/google"));
  assert.ok(paths("billing").includes("profile/aurral-account"));
  assert.equal(
    searchSettings("library folder", everything).find((result) => result.path === "library")?.group,
    "Library folder",
  );
});

test("settings search lists page names, then other names, then keyword matches", () => {
  assert.deepEqual(paths("plex"), ["listening/plex", "library"]);
  assert.equal(paths("system")[0], "system");
});

test("settings search hides groups the page would not show", () => {
  const hidden = { ...everything, signInMethods: false, googleOAuth: false };
  assert.equal(paths("sign in methods", hidden).length, 0);
  assert.ok(!paths("google", hidden).includes("users/google"));
  assert.ok(!paths("sso", hidden).includes("users/google"));
  const member = { ...hidden, canManageServer: false };
  assert.ok(paths("api key", member).includes("profile"));
  assert.ok(!paths("api key", member).includes("system"));
  assert.equal(paths("metadata server", member).length, 0);
});

test("settings paths fall back to profile and resolve legacy aliases", () => {
  assert.deepEqual(resolveSettingsPath("downloads/slskd", true), {
    section: resolveSettingsPath("downloads", true).section,
    item: "slskd",
  });
  assert.equal(resolveSettingsPath("downloads", false).section.id, "profile");
  assert.equal(resolveSettingsPath("", true).section.id, "profile");
  assert.equal(resolveSettingsPath(null, false).section.id, "profile");
  assert.deepEqual(resolveSettingsPath("shared-links", false), {
    section: resolveSettingsPath("profile", false).section,
    item: "shared-links",
  });
  assert.deepEqual(resolveSettingsPath("status/storage", true), {
    section: resolveSettingsPath("system", true).section,
    item: "storage",
  });
  assert.deepEqual(resolveSettingsPath("monitoring", true), {
    section: resolveSettingsPath("library", true).section,
    item: "monitoring",
  });
  assert.deepEqual(resolveSettingsPath("discovery/ticketmaster", true), {
    section: resolveSettingsPath("notifications", true).section,
    item: "ticketmaster",
  });
  assert.equal(resolveSettingsPath("general", true).section.id, "system");
  for (const inherited of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(resolveSettingsPath(inherited, true).section.id, "profile");
  }
});
