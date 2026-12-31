import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { createTabStacks, parentOf, tabRootOf } from "../../frontend/src/navigation/tabStacks.ts";

function browse() {
  const tabs = createTabStacks();
  let index = -1;
  const go = (to: string, action = "PUSH") => {
    if (action === "PUSH") index += 1;
    return tabs.visit({ to, key: `k${index}-${to}-${action}`, index }, to, action);
  };
  return { tabs, go };
}

test("a page opened from a tab stays in that tab", () => {
  const { go } = browse();
  go("/library/albums");
  assert.equal(go("/album/1"), "/library");
  go("/favorites");
  assert.equal(go("/album/1"), "/favorites");
  assert.equal(go("/library/playlists/7"), "/favorites");
});

test("returning to a tab reopens the page it was left on", () => {
  const { tabs, go } = browse();
  go("/library/albums");
  go("/album/1");
  go("/");
  const target = tabs.select("/library");
  assert.equal(target?.to, "/album/1");
  assert.equal(go("/album/1"), "/library");
  assert.equal(tabs.resumedFrom("k3-/album/1-PUSH"), "k1-/album/1-PUSH");
  assert.equal(tabs.back()?.to, "/library/albums");
});

test("back stays inside the tab instead of following history", () => {
  const { tabs, go } = browse();
  go("/");
  go("/artist/a");
  go("/library");
  tabs.select("/");
  go("/artist/a");
  assert.equal(tabs.back()?.to, "/");
  assert.equal(go("/", "REPLACE"), "/");
  assert.equal(tabs.back(), null);
});

test("browser back returns to the tab and stack that page had", () => {
  const { tabs, go } = browse();
  go("/library/albums");
  tabs.visit({ to: "/album/1", key: "album", index: 1 }, "/album/1", "PUSH");
  go("/favorites");
  assert.equal(
    tabs.visit({ to: "/album/1", key: "album", index: 1 }, "/album/1", "POP"),
    "/library",
  );
  assert.equal(tabs.back()?.to, "/library/albums");
});

test("a pending tab switch is dropped when another page opens instead", () => {
  const { tabs, go } = browse();
  go("/library/albums");
  go("/album/1");
  go("/");
  tabs.select("/library");
  assert.equal(go("/artist/b"), "/");
});

test("section views are tab roots and details are not", () => {
  assert.equal(tabRootOf("/discover/trending"), "/");
  assert.equal(tabRootOf("/flows"), "more");
  assert.equal(tabRootOf("/library/songs"), "/library");
  assert.equal(tabRootOf("/shows/all"), "more");
  assert.equal(tabRootOf("/library/artist/3"), null);
  assert.equal(tabRootOf("/library/playlists/3"), null);
  assert.equal(tabRootOf("/discover/explore/moods"), null);
  assert.equal(tabRootOf("/flows/3"), null);
  assert.equal(tabRootOf("/activity"), null);
});

test("the previous page is the one back would return to", () => {
  const { tabs, go } = browse();
  go("/library/albums");
  assert.equal(tabs.previousKey(), undefined);
  go("/album/1");
  assert.equal(tabs.previousKey(), "k0-/library/albums-PUSH");
  go("/favorites");
  assert.equal(tabs.previousKey(), undefined);
});

test("a page opened from an outside link belongs to the tab above it", () => {
  assert.equal(browse().go("/library/playlists/3"), "/library/playlists");
  assert.equal(browse().go("/flows/3"), "more");
  assert.equal(browse().go("/album/1"), "/");
  assert.equal(parentOf("/flows/3"), "/flows");
  assert.equal(parentOf("/library/artist/3"), "/library");
  assert.equal(parentOf("/activity/history"), "/");
});

test("Activity goes back to the page that opened it", () => {
  const { tabs, go } = browse();
  go("/library/albums");
  assert.equal(go("/activity"), "/library");
  assert.equal(tabs.back()?.to, "/library/albums");
});
