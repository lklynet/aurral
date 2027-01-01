import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { resolveDownloadsSubpage } from "../../frontend/src/pages/Settings/sections/DownloadsSection.tsx";
import {
  PathMappingDetail,
  readPathMappings,
} from "../../frontend/src/pages/Settings/sections/downloads/PathMappings.tsx";

const subpage = (item: string | null, mapping: { index: number | null } | null) =>
  resolveDownloadsSubpage({
    item,
    activeClient: undefined,
    availableClients: [],
    mapping,
  });

test("the add mapping route opens the mapping form, not the Downloads page", () => {
  const page = subpage("mapping", { index: null });
  assert.ok(page);
  assert.equal(page.type, PathMappingDetail);
  assert.deepEqual(page.props, { index: null });
});

test("the edit mapping route opens the mapping form at that index", () => {
  const page = subpage("mapping-2", { index: 2 });
  assert.ok(page);
  assert.equal(page.type, PathMappingDetail);
  assert.deepEqual(page.props, { index: 2 });
});

test("an item without a mapping route still falls back to the Downloads page", () => {
  assert.equal(subpage("downloads", null), null);
});

test("a mapping for a source that isn't offered anymore keeps that source", () => {
  const mapping = { source: "tidarr", remote: "/downloads", local: "/tidal" };
  const settings = { pathMappings: [mapping] } as Parameters<typeof readPathMappings>[0];
  assert.deepEqual(readPathMappings(settings), [mapping]);
});
