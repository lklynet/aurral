import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { normalizeSettings, type SettingsState } from "../../frontend/src/pages/Settings/utils.ts";
import { createSettingsDraft } from "../../frontend/src/pages/Settings/hooks/settingsDraft.ts";

const initial = normalizeSettings({ dateTimeFormat: "browser" });
const changed = { ...initial, dateTimeFormat: "day-first" } as const;

function editor() {
  const writes: ReturnType<typeof Promise.withResolvers<SettingsState>>[] = [];
  let visible = initial;
  const draft = createSettingsDraft(
    initial,
    () => {
      const write = Promise.withResolvers<SettingsState>();
      writes.push(write);
      return write.promise;
    },
    (value) => {
      visible = value;
    },
  );
  return { draft, writes, visible: () => visible };
}

test("closing after the first edit flushes it once even when blur also fires", async () => {
  const { draft, writes } = editor();
  draft.edit(changed);
  const blur = draft.flush();
  const close = draft.flush();
  assert.equal(writes.length, 1);
  writes[0]!.resolve(changed);
  await Promise.all([blur, close]);
  await draft.flush();
  assert.equal(writes.length, 1);
});

test("changing back while a save is pending persists the latest choice", async () => {
  const { draft, writes, visible } = editor();
  draft.edit(changed);
  const first = draft.flush();
  draft.edit(initial);
  const second = draft.flush();
  writes[0]!.resolve(changed);
  await first;
  assert.deepEqual(visible(), initial);
  assert.equal(writes.length, 2);
  writes[1]!.resolve(initial);
  await second;
});

test("rejected settings revert to the confirmed value and closing does not resubmit them", async () => {
  const { draft, writes, visible } = editor();
  draft.edit(changed);
  const save = draft.flush();
  writes[0]!.reject(new Error("Rejected"));
  await assert.rejects(save, /Rejected/);
  assert.deepEqual(visible(), initial);
  await draft.flush();
  assert.equal(writes.length, 1);
});

test("an explicit form save leaves the list intact until confirmed and can be retried", async () => {
  const { draft, writes, visible } = editor();
  const failed = draft.flush(changed);
  assert.equal(visible(), initial);
  writes[0]!.reject(new Error("Rejected"));
  await assert.rejects(failed, /Rejected/);
  assert.equal(visible(), initial);
  assert.equal(draft.dirty, false);
  const retry = draft.flush(changed);
  writes[1]!.resolve(changed);
  await retry;
  assert.equal(visible(), changed);
});

test("a late rejection cannot discard text still being edited", async () => {
  const { draft, writes, visible } = editor();
  draft.edit(changed);
  const first = draft.flush();
  const next = { ...initial, downloadFolderPath: "/music" };
  draft.edit(next);
  writes[0]!.reject(new Error("Rejected"));
  await assert.rejects(first, /Rejected/);
  assert.equal(visible(), next);
  assert.equal(draft.unsent, true);
  const last = draft.flush();
  writes[1]!.resolve(next);
  await last;
  assert.equal(draft.dirty, false);
});
