const REPLACEMENTS = {
  tablist: "tabs",
  tab: "tabs",
  menu: "menu",
};

export const sharedWidgetRule = {
  meta: {
    type: "problem",
    docs: { description: "Require the shared tabs and menu instead of hand-built ones." },
    messages: {
      tabs: "Use Tabs from frontend/src/components/Tabs.tsx. It owns the look and the arrow keys.",
      menu: "Use LibraryItemMenu from frontend/src/components/LibraryItemMenu.tsx. It owns the look, focus, arrow keys and phone sheet.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXAttribute(node) {
        if (node.name.name !== "role") return;
        const value =
          node.value?.type === "JSXExpressionContainer" ? node.value.expression : node.value;
        if (value?.type !== "Literal" || !Object.hasOwn(REPLACEMENTS, value.value)) return;
        context.report({ node, messageId: REPLACEMENTS[value.value] });
      },
    };
  },
};
