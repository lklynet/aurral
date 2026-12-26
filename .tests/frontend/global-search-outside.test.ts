import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { isOutsideSearchEvent, opensSearch } from "../../frontend/src/utils/globalSearchUtils.ts";

interface FakeElement extends EventTarget {
  closest: (selector: string) => FakeElement | null;
  matches: (selector: string) => boolean;
}

function fakeElement(selectorSet: string[], parent: FakeElement | null = null): FakeElement {
  const matches = (selector: string) =>
    selector
      .split(",")
      .map((part) => part.trim())
      .some((part) => selectorSet.includes(part));
  const element: FakeElement = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false;
    },
    matches,
    closest(selector: string): FakeElement | null {
      if (matches(selector)) return element;
      return parent ? parent.closest(selector) : null;
    },
  };
  return element;
}

test("clicking or focusing a notification toast does not dismiss search autocomplete", () => {
  const searchForm = fakeElement([".global-search"]);
  const toastContainer = fakeElement([".app-toast-container"]);
  const closeButton = fakeElement([".app-toast__close"], toastContainer);

  assert.equal(
    isOutsideSearchEvent(
      { target: closeButton, composedPath: () => [closeButton, toastContainer] },
      searchForm,
    ),
    false,
  );
});

test("dismissing a toast still stays ignored when the close button detached before bubbling", () => {
  const searchForm = fakeElement([".global-search"]);
  const toastContainer = fakeElement([".app-toast-container"]);
  const detachedButton = fakeElement([".app-toast__close"]);

  assert.equal(
    isOutsideSearchEvent(
      { target: detachedButton, composedPath: () => [detachedButton, toastContainer] },
      searchForm,
    ),
    false,
  );
});

test("events inside search, menus, or dialogs stay open while clicks on page content dismiss", () => {
  const searchForm = fakeElement([".global-search"]);
  const searchInput = fakeElement(["input"], searchForm);
  const menu = fakeElement(['[role="menu"]']);
  const menuItem = fakeElement(["button"], menu);
  const dialog = fakeElement(['[role="dialog"]']);
  const dialogButton = fakeElement(["button"], dialog);
  const popupBackdrop = fakeElement([".popup-backdrop"]);
  const pageBody = fakeElement(["main"]);

  assert.equal(
    isOutsideSearchEvent(
      { target: searchInput, composedPath: () => [searchInput, searchForm] },
      searchForm,
    ),
    false,
  );
  assert.equal(
    isOutsideSearchEvent({ target: menuItem, composedPath: () => [menuItem, menu] }, searchForm),
    false,
  );
  assert.equal(
    isOutsideSearchEvent(
      { target: dialogButton, composedPath: () => [dialogButton, dialog] },
      searchForm,
    ),
    false,
  );
  assert.equal(
    isOutsideSearchEvent(
      { target: popupBackdrop, composedPath: () => [popupBackdrop] },
      searchForm,
    ),
    false,
  );
  assert.equal(
    isOutsideSearchEvent({ target: pageBody, composedPath: () => [pageBody] }, searchForm),
    true,
  );
});

test("⌘K or Ctrl+K opens search from anywhere, and / also works with Shift", () => {
  const press = (key: string, held: Partial<KeyboardEvent> = {}) => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...held,
  });
  assert.equal(opensSearch(press("/"), false, false), true);
  assert.equal(opensSearch(press("/", { shiftKey: true }), false, false), true);
  assert.equal(opensSearch(press("/"), true, false), false);
  assert.equal(opensSearch(press("/", { ctrlKey: true }), false, false), false);
  for (const isMac of [true, false]) {
    assert.equal(opensSearch(press("k", { metaKey: true }), true, isMac), isMac);
    assert.equal(opensSearch(press("k", { ctrlKey: true }), true, isMac), !isMac);
    assert.equal(opensSearch(press("k"), false, isMac), false);
  }
  assert.equal(opensSearch(press("K", { ctrlKey: true, shiftKey: true }), false, false), false);
});
