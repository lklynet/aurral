const LOOPS = new Set(["WhileStatement", "DoWhileStatement", "ForStatement"]);

const findParent = (node, matches) => {
  let current = node.parent;
  while (current && !matches(current)) current = current.parent;
  return current;
};

const isFunction = (node) =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

// Matches `new Promise((resolve) => setTimeout(resolve, 50))`, which only waits.
const isPromiseWait = (node) => {
  const executor = findParent(node, isFunction);
  const [callback] = node.arguments;
  return (
    executor?.parent.type === "NewExpression" &&
    executor.parent.callee.name === "Promise" &&
    callback?.type === "Identifier" &&
    callback.name === executor.params[0]?.name
  );
};

// Checking a condition again and again is fine, such as for another process to finish.
const isPolling = (node) => {
  const waiting = findParent(node, (parent) => parent.type === "AwaitExpression");
  return Boolean(
    waiting &&
    findParent(waiting, (parent) => LOOPS.has(parent.type) || isFunction(parent))?.type.endsWith(
      "Statement",
    ),
  );
};

export const noFixedWait = {
  meta: {
    type: "problem",
    docs: { description: "Disallow waiting a fixed time in tests." },
    messages: {
      fixedWait:
        "Don't wait a fixed time. It slows every run and still fails on a busy machine. Await the event or condition, or use fakeClock.ts.",
    },
    schema: [],
  },
  create(context) {
    const timers = new Set();
    return {
      ImportDeclaration(node) {
        if (!/^(?:node:)?timers\/promises$/.test(node.source.value)) return;
        for (const { imported, local } of node.specifiers) {
          if (imported?.name === "setTimeout") timers.add(local.name);
        }
      },
      CallExpression(node) {
        if (node.callee.type !== "Identifier") return;
        const { name } = node.callee;
        const fromPromises = timers.has(name);
        if (!fromPromises && !(name === "setTimeout" && isPromiseWait(node))) return;
        // Zero only lets other queued work run first.
        if (node.arguments[fromPromises ? 0 : 1]?.value === 0 || isPolling(node)) return;
        context.report({ node, messageId: "fixedWait" });
      },
    };
  },
};
