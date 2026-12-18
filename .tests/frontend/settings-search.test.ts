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
  friendLibraries: true,
  pluginsInstalled: true,
  connectEnabled: true,
  historyServers: ["navidrome", "plex", "jellyfin"],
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
  assert.equal(searchSettings("read-only folders", everything)[0]?.group, "Folders");
});

test("settings search lists page names, then other names, then keyword matches", () => {
  assert.deepEqual(paths("plex"), ["listening/plex", "library/playlist-files"]);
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
  assert.deepEqual(
    resolveSettingsPath("appearance/themes", false),
    resolveSettingsPath("appearance", false),
  );
  assert.equal(resolveSettingsPath("general", true).section.id, "system");
  for (const inherited of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(resolveSettingsPath(inherited, true).section.id, "profile");
  }
});

test("visible labels and import sources lead to their actual settings", () => {
  const targets = {
    "color scheme": "appearance",
    "immersive mode": "appearance",
    "artwork tint": "appearance",
    theme: "appearance",
    "custom theme": "appearance",
    "create theme": "appearance",
    "edit theme": "appearance",
    "imported history": "listening/spotify",
    "bring your own history": "listening/history",
    "google takeout": "listening/spotify",
    "youtube music": "listening/spotify",
    "friend libraries": "library/friends",
    "library folder": "library/folder",
    "playlist files": "library/playlist-files",
    "add a folder": "library/add-folder",
    "add read-only": "library/add-folder",
    "new releases only": "library/monitoring",
    "removed from monitoring": "library/excluded",
    "excluded music": "library/excluded",
    "keep originals": "library/import",
    tools: "library",
    "share listening on this server": "profile",
    "allow aurral accounts": "users",
    "cached data": "system",
    "set up Aurral Connect": "connect",
    date: "system",
    recommendations: "listening",
    scrobbling: "listening/scrobbling",
    gain: "listening",
    "discord rich presence": "desktop",
    "download clients": "downloads",
    "add source": "downloads/add-client",
    "remote path mappings": "downloads/mappings",
    "remote paths": "downloads/mappings",
    "advanced quality": "downloads/quality",
    indexers: "downloads/prowlarr",
    "upgrade interval": "downloads/quality",
    "automatic upgrades": "downloads",
    "album priority": "downloads",
    "completed download path": "downloads/nzbget",
  };
  for (const [term, path] of Object.entries(targets)) {
    assert.equal(paths(term, everything)[0], path, term);
  }
});

test("search only offers services and setup steps the listener can use", () => {
  const listener = { ...everything, canManageServer: false, historyServers: ["jellyfin"] as const };
  assert.deepEqual(paths("plex", listener), []);
  assert.deepEqual(paths("navidrome", listener), []);
  assert.deepEqual(paths("jellyfin", listener), ["listening/jellyfin"]);
  const fresh = {
    ...everything,
    connectEnabled: false,
    pluginsInstalled: false,
    friendLibraries: false,
  };
  assert.deepEqual(paths("friend libraries", fresh), []);
  assert.deepEqual(paths("installed", fresh), []);
  assert.deepEqual(paths("server details", fresh), []);
  assert.equal(searchSettings("connect", fresh)[0]?.path, "connect");
});
