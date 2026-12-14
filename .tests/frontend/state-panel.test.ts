import assert from "node:assert/strict";
import { isValidElement, type ReactElement } from "react";
import { test } from "vite-plus/test";
import { AlertCircle } from "../../frontend/src/components/icons.tsx";
import StatePanel from "../../frontend/src/components/StatePanel.tsx";

const iconWrapper = (panel: ReactElement<{ children?: unknown }>) => {
  const children = Array.isArray(panel.props.children) ? panel.props.children : [];
  return children.find(
    (child): child is ReactElement<{ className?: string; children?: unknown }> =>
      isValidElement<{ className?: string; children?: unknown }>(child) &&
      child.props.className === "search-empty-panel__icon",
  );
};

test("StatePanel defaults role='alert' to AlertCircle and respects explicit icon overrides", () => {
  const alertPanel = StatePanel({ role: "alert", title: "Couldn't load playlists" });
  const defaultIcon = iconWrapper(alertPanel)?.props.children;
  assert.ok(isValidElement(defaultIcon));
  assert.equal(defaultIcon.type, AlertCircle);

  const suppressed = StatePanel({ role: "alert", icon: null, title: "Couldn't load playlists" });
  assert.equal(iconWrapper(suppressed), undefined);

  const statusPanel = StatePanel({ role: "status", title: "No matching playlists" });
  assert.equal(iconWrapper(statusPanel), undefined);
});
