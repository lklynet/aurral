import { test } from "vite-plus/test";
import { RuleTester } from "vite-plus/lint/plugins-dev";

import { sharedWidgetRule } from "../../frontend/lint-rules/shared-widget-rule.js";

const tester = new RuleTester({
  languageOptions: {
    sourceType: "module",
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

test("tabs and menus must come from the shared components", () => {
  tester.run("aurral/shared-widgets", sharedWidgetRule as Parameters<typeof tester.run>[1], {
    valid: [
      '<Tabs label="View" tabs={tabs} value={tab} onChange={setTab} />;',
      '<LibraryItemMenu label="Album" items={items} />;',
      '<a role="menuitem" href="/">Home</a>;',
      '<div role="dialog" />;',
    ],
    invalid: [
      { code: '<div role="tablist" />;', errors: [{ messageId: "tabs" }] },
      { code: '<button role={"tab"}>All</button>;', errors: [{ messageId: "tabs" }] },
      { code: '<div role="menu" />;', errors: [{ messageId: "menu" }] },
    ],
  });
});
