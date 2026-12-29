import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { nightlyBackupHelp } from "../../frontend/src/pages/Settings/utils/nightlyBackupHelp.ts";

const backup = {
  available: true,
  enabled: true,
  lastAt: Date.now(),
  lastSize: 1024,
  error: null,
  restoredAt: null,
};

test("nightly backups say they're paused while Connect is off", () => {
  assert.match(nightlyBackupHelp(backup), /^Last backup: Today, .* Keeps 7 nights/);

  const off = { ...backup, available: false };
  assert.match(
    nightlyBackupHelp(off),
    /^Paused while Connect is off\. Last backup: Today, [^.]*\.$/,
  );
  assert.equal(nightlyBackupHelp({ ...off, lastAt: null }), "Paused while Connect is off.");
  assert.match(nightlyBackupHelp({ ...off, error: "Couldn't reach aurral.org." }), /^Paused/);
  assert.match(nightlyBackupHelp({ ...off, enabled: false }), /^Aurral Connect saves/);
});
