const isEmptyObject = (node) => node.type === "ObjectExpression" && node.properties.length === 0;

const LOOSER_THAN_AND = new Set([
  "ConditionalExpression",
  "AssignmentExpression",
  "SequenceExpression",
  "ArrowFunctionExpression",
  "YieldExpression",
]);

const needsParens = (node) =>
  LOOSER_THAN_AND.has(node.type) || (node.type === "LogicalExpression" && node.operator !== "&&");

const NEGATED = { "==": "!=", "===": "!==", "!=": "==", "!==": "===" };

const negate = (node, sourceCode) => {
  if (node.type === "BinaryExpression" && node.operator in NEGATED) {
    // Operand ranges omit the parentheses that control precedence.
    const operator = sourceCode.getFirstTokenBetween(
      node.left,
      node.right,
      (token) => token.value === node.operator,
    );
    if (operator) {
      const before = sourceCode.text.slice(node.range[0], operator.range[0]);
      const after = sourceCode.text.slice(operator.range[1], node.range[1]);
      return before + NEGATED[node.operator] + after;
    }
  }
  const text = sourceCode.getText(node);
  return isSimple(node) ? `!${text}` : `!(${text})`;
};

const isSimple = (node) =>
  ["Identifier", "MemberExpression", "CallExpression", "ChainExpression"].includes(node.type);

export const noEmptyConditionalSpread = {
  meta: {
    type: "suggestion",
    fixable: "code",
    docs: {
      description: "Spread `cond && { ... }` instead of `cond ? { ... } : {}`.",
    },
    messages: {
      emptySpread: "Spread `cond && { ... }` instead of a conditional with an empty object.",
    },
    schema: [],
  },
  create(context) {
    const text = (node) => context.sourceCode.getText(node);
    return {
      SpreadElement(spread) {
        if (spread.parent?.type !== "ObjectExpression") return;
        const conditional = spread.argument;
        if (conditional.type !== "ConditionalExpression") return;
        const { test, consequent, alternate } = conditional;
        const emptyAlternate = isEmptyObject(alternate);
        if (!emptyAlternate && !isEmptyObject(consequent)) return;
        context.report({
          node: conditional,
          messageId: "emptySpread",
          fix(fixer) {
            const value = emptyAlternate ? consequent : alternate;
            const positiveCondition = needsParens(test) ? `(${text(test)})` : text(test);
            const condition = emptyAlternate ? positiveCondition : negate(test, context.sourceCode);
            const body = needsParens(value) ? `(${text(value)})` : text(value);
            return fixer.replaceText(conditional, `${condition} && ${body}`);
          },
        });
      },
    };
  },
};

export const noChainedTypeAssertion = {
  meta: {
    type: "problem",
    docs: {
      description: "Narrow values instead of asserting through another type.",
    },
    messages: {
      chained: "Narrow the value instead of chaining type assertions.",
    },
    schema: [],
  },
  create(context) {
    return {
      TSAsExpression(node) {
        if (node.expression.type === "TSAsExpression") {
          context.report({ node, messageId: "chained" });
        }
      },
    };
  },
};
