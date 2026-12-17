import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { pluginSettings } from "../../frontend/src/pages/Settings/sections/PluginsSection.tsx";

test("reopening plugin settings uses the latest pending edit for each field until refresh", () => {
  const saved = { genres: "rock", greeting: "Hello" };
  const jazz = { variables: { settings: { genres: "rock, jazz" } } };
  const greeting = { variables: { settings: { greeting: "Hi" } } };
  const clear = { variables: { settings: { genres: "" } } };

  assert.deepEqual(pluginSettings(saved, [jazz, greeting]), {
    genres: "rock, jazz",
    greeting: "Hi",
  });
  assert.deepEqual(pluginSettings(saved, [jazz, greeting, clear]), { genres: "", greeting: "Hi" });
  assert.deepEqual(pluginSettings(saved, []), { genres: "rock", greeting: "Hello" });
});
