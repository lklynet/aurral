function readAttribute(element, name) {
  return element.openingElement.attributes.find(
    (attribute) => attribute.type === "JSXAttribute" && attribute.name.name === name,
  );
}

function readStringValue(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function resolveConstantInitializer(identifier, scope) {
  if (identifier.type !== "Identifier") return null;

  for (let current = scope; current; current = current.upper) {
    const variable = current.set.get(identifier.name);
    if (!variable) continue;

    const definition = variable.defs.find(
      (entry) => entry.type === "Variable" && entry.node.type === "VariableDeclarator",
    );
    if (definition?.parent?.kind !== "const") return null;
    return definition.node.init;
  }

  return null;
}

const STATIC_STRING_COLLECTORS = {
  JSXText: (node) => [node.value],
  JSXExpressionContainer: (node, scope, seen) => collectStaticStrings(node.expression, scope, seen),
  TemplateLiteral: (node, scope, seen) => [
    ...node.quasis.map((quasi) => quasi.value.raw),
    ...node.expressions.flatMap((expression) => collectStaticStrings(expression, scope, seen)),
  ],
  Identifier: (node, scope, seen) => {
    if (seen.has(node.name)) return [];
    const initializer = resolveConstantInitializer(node, scope);
    if (!initializer) return [];
    seen.add(node.name);
    return collectStaticStrings(initializer, scope, seen);
  },
  ConditionalExpression: (node, scope, seen) => [
    ...collectStaticStrings(node.consequent, scope, seen),
    ...collectStaticStrings(node.alternate, scope, seen),
  ],
  LogicalExpression: (node, scope, seen) => [
    ...collectStaticStrings(node.left, scope, seen),
    ...collectStaticStrings(node.right, scope, seen),
  ],
  BinaryExpression: (node, scope, seen) => [
    ...collectStaticStrings(node.left, scope, seen),
    ...collectStaticStrings(node.right, scope, seen),
  ],
  JSXElement: (node, scope, seen) =>
    node.children.flatMap((child) => collectStaticStrings(child, scope, seen)),
  ArrayExpression: (node, scope, seen) =>
    node.elements.flatMap((element) => collectStaticStrings(element, scope, seen)),
  CallExpression: (node, scope, seen) =>
    node.arguments.flatMap((argument) => collectStaticStrings(argument, scope, seen)),
};

function collectStaticStrings(node, scope, seen = new Set()) {
  if (!node) return [];
  if (node.type === "Literal") return typeof node.value === "string" ? [node.value] : [];
  const collector = STATIC_STRING_COLLECTORS[node.type];
  return collector ? collector(node, scope, seen) : [];
}

function isArrayJoinOrFilterCall(node) {
  return (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    ["filter", "join"].includes(node.callee.property.name)
  );
}

function collectClassTokens(attribute, scope) {
  const tokens = new Set();
  if (!attribute) return tokens;

  const value =
    attribute.value?.type === "JSXExpressionContainer"
      ? attribute.value.expression
      : attribute.value;

  const add = (text) => {
    for (const token of text.split(/\s+/).filter(Boolean)) tokens.add(token);
  };

  const visitors = {
    Identifier(node, seen) {
      if (seen.has(node.name)) return;
      const initializer = resolveConstantInitializer(node, scope);
      if (!initializer) return;
      seen.add(node.name);
      visit(initializer, seen);
    },
    TemplateLiteral(node, seen) {
      for (const quasi of node.quasis) add(quasi.value.raw);
      for (const expression of node.expressions) visit(expression, seen);
    },
    ConditionalExpression(node, seen) {
      visit(node.consequent, seen);
      visit(node.alternate, seen);
    },
    LogicalExpression(node, seen) {
      visit(node.left, seen);
      visit(node.right, seen);
    },
    ArrayExpression(node, seen) {
      for (const entry of node.elements) visit(entry, seen);
    },
    CallExpression(node, seen) {
      if (isArrayJoinOrFilterCall(node)) visit(node.callee.object, seen);
      for (const argument of node.arguments) visit(argument, seen);
    },
  };

  const visit = (node, seen = new Set()) => {
    if (!node) return;
    const literal =
      node.type === "JSXAttribute" ? readStringValue(node.value) : readStringValue(node);
    if (literal !== null) {
      add(literal);
      return;
    }
    const visitor = visitors[node.type];
    if (visitor) visitor(node, seen);
  };

  visit(value);
  return tokens;
}

function collectGuaranteedClassTokens(attribute, scope) {
  const value =
    attribute?.value?.type === "JSXExpressionContainer"
      ? attribute.value.expression
      : attribute?.value;

  const tokenize = (text) => new Set(text.split(/\s+/).filter(Boolean));
  const intersect = (left, right) => new Set([...left].filter((token) => right.has(token)));
  const mergeAll = (nodes, seen) =>
    nodes.reduce((tokens, entry) => {
      for (const token of collect(entry, new Set(seen))) tokens.add(token);
      return tokens;
    }, new Set());

  const collectors = {
    Literal: (node) => (typeof node.value === "string" ? tokenize(node.value) : new Set()),
    Identifier: (node, seen) => {
      if (seen.has(node.name)) return new Set();
      const initializer = resolveConstantInitializer(node, scope);
      if (!initializer) return new Set();
      const nextSeen = new Set(seen);
      nextSeen.add(node.name);
      return collect(initializer, nextSeen);
    },
    TemplateLiteral: (node, seen) => {
      const tokens = new Set(node.quasis.flatMap((quasi) => [...tokenize(quasi.value.raw)]));
      for (const expression of node.expressions) {
        for (const token of collect(expression, new Set(seen))) tokens.add(token);
      }
      return tokens;
    },
    ConditionalExpression: (node, seen) =>
      intersect(collect(node.consequent, new Set(seen)), collect(node.alternate, new Set(seen))),
    LogicalExpression: (node, seen) =>
      intersect(collect(node.left, new Set(seen)), collect(node.right, new Set(seen))),
    ArrayExpression: (node, seen) => mergeAll(node.elements, seen),
    CallExpression: (node, seen) =>
      isArrayJoinOrFilterCall(node)
        ? collect(node.callee.object, seen)
        : mergeAll(node.arguments, seen),
  };

  const collect = (node, seen = new Set()) => {
    if (!node) return new Set();
    const handler = collectors[node.type];
    return handler ? handler(node, seen) : new Set();
  };

  return collect(value);
}

const DYNAMIC_VISIBLE_NODE_TYPES = new Set([
  "CallExpression",
  "Identifier",
  "MemberExpression",
  "ChainExpression",
  "TaggedTemplateExpression",
]);

function isHiddenJsxAttribute(attribute) {
  if (attribute.type !== "JSXAttribute") return false;
  if (attribute.name.name === "aria-hidden") return readStringValue(attribute.value) === "true";
  if (attribute.name.name !== "className") return false;
  return collectStaticStrings(attribute.value, null).some((value) =>
    /(?:^|\s)(?:sr-only|visually-hidden)(?:\s|$)/.test(value),
  );
}

function logicalHasVisibleText(node) {
  if (node.operator === "&&") return hasVisibleText(node.right);
  const isFallbackOperator = node.operator === "||" || node.operator === "??";
  const rightIsJsx = node.right.type === "JSXElement" || node.right.type === "JSXFragment";
  if (isFallbackOperator && !hasVisibleText(node.right) && rightIsJsx) return false;
  return hasVisibleText(node.left) || hasVisibleText(node.right);
}

const VISIBLE_TEXT_CHECKS = {
  JSXText: (node) => node.value.trim().length > 0,
  JSXFragment: (node) => node.children.some(hasVisibleText),
  JSXElement: (node) =>
    !node.openingElement.attributes.some(isHiddenJsxAttribute) &&
    node.children.some(hasVisibleText),
  JSXExpressionContainer: (node) => hasVisibleText(node.expression),
  Literal: (node) => typeof node.value === "string" && node.value.trim().length > 0,
  TemplateLiteral: (node) =>
    node.quasis.some((quasi) => quasi.value.raw.trim().length > 0) || node.expressions.length > 0,
  ConditionalExpression: (node) =>
    hasVisibleText(node.consequent) || hasVisibleText(node.alternate),
  LogicalExpression: logicalHasVisibleText,
  ArrayExpression: (node) => node.elements.some(hasVisibleText),
};

function hasVisibleText(node) {
  if (!node) return false;
  if (DYNAMIC_VISIBLE_NODE_TYPES.has(node.type)) return true;
  const check = VISIBLE_TEXT_CHECKS[node.type];
  return check ? check(node) : false;
}

function isIconOnly(element) {
  return !element.children.some(hasVisibleText);
}

function hasSharedButtonVariant(classTokens) {
  return [...classTokens].some(
    (token) => token.startsWith("btn-") || token.startsWith("btn--") || token === "btn-min-h",
  );
}

function isUnstyled(classNameAttribute) {
  if (!classNameAttribute) return true;

  const value =
    classNameAttribute.value?.type === "JSXExpressionContainer"
      ? classNameAttribute.value.expression
      : classNameAttribute.value;
  return value?.type === "Literal" && typeof value.value === "string" && !value.value.trim();
}

function checkNativeButton(
  context,
  element,
  scope,
  classNameAttribute,
  classTokens,
  guaranteedClassTokens,
) {
  const role = collectStaticStrings(readAttribute(element, "role")?.value, scope)[0];
  if (role === "menuitem" || role === "switch") return;

  const iconOnly = isIconOnly(element);
  const unstyled = isUnstyled(classNameAttribute);
  const usesSharedVariant = hasSharedButtonVariant(classTokens);

  if (iconOnly && (unstyled || usesSharedVariant)) {
    context.report({ node: element.openingElement, messageId: "iconAction" });
    return;
  }

  if (unstyled || (usesSharedVariant && !guaranteedClassTokens.has("btn"))) {
    context.report({ node: element.openingElement, messageId: "standardAction" });
  }
}

export const sharedControlRules = {
  meta: {
    type: "problem",
    docs: {
      description: "Require Aurral shared button patterns for standard and icon-only actions.",
    },
    messages: {
      standardAction: "Use the shared .btn base class for standard action buttons.",
      iconAction: "Use TooltipButton with a .btn class for icon-only actions.",
      sharedButtonBase: "Add the .btn base class to TooltipButton.",
      nativeSelect:
        "Use Select from frontend/src/components/Select.tsx instead of a native <select>.",
    },
    schema: [],
  },
  create(context) {
    return {
      JSXElement(element) {
        const name = element.openingElement.name;
        if (name.type !== "JSXIdentifier") return;
        if (name.name === "select") {
          context.report({ node: element.openingElement, messageId: "nativeSelect" });
          return;
        }
        if (name.name !== "button" && name.name !== "TooltipButton") return;

        const scope = context.sourceCode.getScope(element);
        const classNameAttribute = readAttribute(element, "className");
        const classTokens = collectClassTokens(classNameAttribute, scope);
        const guaranteedClassTokens = collectGuaranteedClassTokens(classNameAttribute, scope);

        if (name.name === "button") {
          checkNativeButton(
            context,
            element,
            scope,
            classNameAttribute,
            classTokens,
            guaranteedClassTokens,
          );
          return;
        }

        if (
          !guaranteedClassTokens.has("btn") &&
          (isUnstyled(classNameAttribute) || hasSharedButtonVariant(classTokens))
        ) {
          context.report({ node: element.openingElement, messageId: "sharedButtonBase" });
        }
      },
    };
  },
};
