import {
  getClosestToken,
  getSuggestedToken,
  hasStaticColor,
  isColorBearingProperty,
} from "../scripts/lint-ui-css.mts";

function toCssProperty(property) {
  return property.startsWith("--")
    ? property
    : property.replace(/[A-Z]/g, (character) => `-${character.toLowerCase()}`);
}

function readPropertyName(node) {
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function getTokenNames(context) {
  return new Set(context.options[0]?.tokenNames ?? []);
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

function collectStyleObjects(expression, scope, seen = new Set()) {
  if (!expression) return [];
  if (expression.type === "ObjectExpression") return [expression];

  if (expression.type === "Identifier") {
    if (seen.has(expression.name)) return [];
    const initializer = resolveConstantInitializer(expression, scope);
    if (!initializer) return [];
    seen.add(expression.name);
    return collectStyleObjects(initializer, scope, seen);
  }

  if (expression.type === "ConditionalExpression") {
    return [
      ...collectStyleObjects(expression.consequent, scope, seen),
      ...collectStyleObjects(expression.alternate, scope, seen),
    ];
  }

  if (expression.type === "LogicalExpression") {
    return [
      ...collectStyleObjects(expression.left, scope, seen),
      ...collectStyleObjects(expression.right, scope, seen),
    ];
  }

  return [];
}

function readMemberPropertyName(expression) {
  if (!expression.computed) return expression.property.name;
  return expression.property.type === "Literal" && typeof expression.property.value === "string"
    ? expression.property.value
    : null;
}

const STATIC_STRING_HANDLERS = {
  Literal: (expression) =>
    typeof expression.value === "string" ? [{ node: expression, value: expression.value }] : [],
  TemplateLiteral: (expression, scope, seen) =>
    expression.expressions.length === 0
      ? [{ node: expression.quasis[0], value: expression.quasis[0].value.raw }]
      : expression.expressions.flatMap((part) => collectStaticStrings(part, scope, seen)),
  Identifier: (expression, scope, seen) => {
    if (seen.has(expression.name)) return [];
    const initializer = resolveConstantInitializer(expression, scope);
    if (!initializer) return [];
    seen.add(expression.name);
    return collectStaticStrings(initializer, scope, seen);
  },
  MemberExpression: (expression, scope, seen) => {
    const object = resolveConstantInitializer(expression.object, scope);
    if (object?.type !== "ObjectExpression") return [];
    const propertyName = readMemberPropertyName(expression);
    if (!propertyName) return [];
    const property = object.properties.find(
      (entry) => entry.type === "Property" && readPropertyName(entry.key) === propertyName,
    );
    return property ? collectStaticStrings(property.value, scope, seen) : [];
  },
  ChainExpression: (expression, scope, seen) =>
    collectStaticStrings(expression.expression, scope, seen),
  ConditionalExpression: (expression, scope, seen) => [
    ...collectStaticStrings(expression.consequent, scope, seen),
    ...collectStaticStrings(expression.alternate, scope, seen),
  ],
  LogicalExpression: (expression, scope, seen) => [
    ...collectStaticStrings(expression.left, scope, seen),
    ...collectStaticStrings(expression.right, scope, seen),
  ],
  BinaryExpression: (expression, scope, seen) => [
    ...collectStaticStrings(expression.left, scope, seen),
    ...collectStaticStrings(expression.right, scope, seen),
  ],
  UnaryExpression: (expression, scope, seen) =>
    collectStaticStrings(expression.argument, scope, seen),
  CallExpression: (expression, scope, seen) =>
    expression.arguments.flatMap((argument) => collectStaticStrings(argument, scope, seen)),
  NewExpression: (expression, scope, seen) =>
    expression.arguments.flatMap((argument) => collectStaticStrings(argument, scope, seen)),
  ArrayExpression: (expression, scope, seen) =>
    expression.elements.flatMap((element) => collectStaticStrings(element, scope, seen)),
  SequenceExpression: (expression, scope, seen) =>
    expression.expressions.flatMap((part) => collectStaticStrings(part, scope, seen)),
};

function collectStaticStrings(expression, scope, seen = new Set()) {
  if (!expression) return [];
  const handler = STATIC_STRING_HANDLERS[expression.type];
  return handler ? handler(expression, scope, seen) : [];
}

function collectObjectProperties(objects, scope) {
  const properties = [];
  const visited = new Set();

  const visit = (object) => {
    if (visited.has(object)) return;
    visited.add(object);

    for (const property of object.properties) {
      if (property.type === "Property") {
        properties.push(property);
      } else if (property.type === "SpreadElement") {
        for (const nested of collectStyleObjects(property.argument, scope)) visit(nested);
      }
    }
  };

  for (const object of objects) {
    visit(object);
  }

  return properties;
}

function createStyleRule({ messages, analyze }) {
  return {
    meta: {
      type: "problem",
      docs: { description: messages.description },
      messages: messages.messages,
      schema: [
        {
          type: "object",
          properties: {
            tokenNames: { type: "array", items: { type: "string" } },
          },
          additionalProperties: false,
        },
      ],
    },
    create(context) {
      const tokenNames = getTokenNames(context);

      return {
        JSXAttribute(attribute) {
          if (
            attribute.name.name !== "style" ||
            attribute.value?.type !== "JSXExpressionContainer"
          ) {
            return;
          }

          const scope = context.sourceCode.getScope(attribute);
          const objects = collectStyleObjects(attribute.value.expression, scope);
          const properties = collectObjectProperties(objects, scope);

          for (const property of properties) {
            const name = readPropertyName(property.key);
            if (!name) continue;

            const cssProperty = toCssProperty(name);
            analyze({ context, property, cssProperty, tokenNames, scope });
          }
        },
      };
    },
  };
}

export const noHardCodedStyleColor = createStyleRule({
  messages: {
    description: "Require Aurral semantic tokens for static theme colors in JSX style props.",
    messages: {
      hardcoded:
        "Hard-coded color in JSX style property '{{property}}'; use var({{token}}) when this is Aurral theme styling.",
      hardcodedWithoutToken:
        "Hard-coded color in JSX style property '{{property}}'; use an existing Aurral semantic token when this is theme styling.",
    },
  },
  analyze({ context, property, cssProperty, tokenNames, scope }) {
    const isColorProperty = cssProperty.startsWith("--") || isColorBearingProperty(cssProperty);
    if (!isColorProperty) return;

    const suggestion =
      getSuggestedToken(cssProperty, tokenNames) ||
      (tokenNames.has("--aurral-text") ? "--aurral-text" : null);

    for (const entry of collectStaticStrings(property.value, scope)) {
      if (!hasStaticColor(entry.value)) continue;

      const propertySuggestion = cssProperty.startsWith("--") ? null : suggestion;
      context.report({
        node: entry.node,
        messageId: propertySuggestion ? "hardcoded" : "hardcodedWithoutToken",
        data: {
          property: cssProperty,
          token: propertySuggestion,
        },
      });
    }
  },
});

export const noUndefinedStyleToken = createStyleRule({
  messages: {
    description: "Reject JSX style references to undefined Aurral tokens.",
    messages: {
      undefined:
        "Undefined Aurral token {{token}} in JSX style; use var({{suggestion}}) or add the token to frontend/src/index.css.",
      undefinedWithoutSuggestion:
        "Undefined Aurral token {{token}} in JSX style; add it to frontend/src/index.css or use an existing Aurral token.",
    },
  },
  analyze({ context, property, tokenNames, scope }) {
    for (const entry of collectStaticStrings(property.value, scope)) {
      const references = new Set(
        [...entry.value.matchAll(/\bvar\(\s*(--aurral-[\w-]+)/g)].map((match) => match[1]),
      );

      for (const reference of references) {
        if (tokenNames.has(reference)) continue;

        const suggestion = getClosestToken(reference, tokenNames);
        context.report({
          node: entry.node,
          messageId: suggestion ? "undefined" : "undefinedWithoutSuggestion",
          data: {
            token: reference,
            suggestion,
          },
        });
      }
    }
  },
});

export const noBackdropBlurStyle = createStyleRule({
  messages: {
    description: "Reject backdrop-filter blur in JSX inline styles.",
    messages: {
      backdropBlur:
        "Floating surfaces in Aurral are solid with no backdrop blur; remove backdrop-filter blur.",
    },
  },
  analyze({ context, property, cssProperty, scope }) {
    if (cssProperty !== "backdrop-filter" && cssProperty !== "-webkit-backdrop-filter") return;
    for (const entry of collectStaticStrings(property.value, scope)) {
      if (/\bblur\s*\(/i.test(entry.value)) {
        context.report({ node: entry.node, messageId: "backdropBlur" });
      }
    }
  },
});
