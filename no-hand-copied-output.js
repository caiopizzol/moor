const EXACT_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toContain"]);
const EXPECT_MODIFIERS = new Set(["not", "resolves", "rejects"]);
const COPIED_LINES = 4;

function propertyName(node) {
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "Literal" && typeof node.property.value === "string")
    return node.property.value;
  return null;
}

const isNullLiteral = (node) => node.type === "Literal" && node.raw === "null";

function writtenText(node, constants, seen = new Set()) {
  if (node.type === "Identifier") {
    const init = constants.get(node.name);
    if (!init || seen.has(node.name)) return "";
    return writtenText(init, constants, new Set(seen).add(node.name));
  }
  if (node.type === "Literal") {
    const { value } = node;
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
      return String(value);
    return isNullLiteral(node) ? "null" : "";
  }
  if (node.type === "TemplateLiteral")
    return node.quasis
      .map((quasi, index) => {
        const value = node.expressions[index];
        return (quasi.value.cooked ?? "") + (value ? writtenText(value, constants, seen) : "");
      })
      .join("");
  if (node.type === "BinaryExpression" && node.operator === "+")
    return writtenText(node.left, constants, seen) + writtenText(node.right, constants, seen);
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "ArrayExpression" &&
    propertyName(node.callee) === "join"
  ) {
    const [separator] = node.arguments;
    return node.callee.object.elements
      .filter((element) => element?.type !== "SpreadElement")
      .map((element) =>
        element && !isNullLiteral(element) ? writtenText(element, constants, seen) : "",
      )
      .join(separator ? writtenText(separator, constants, seen) : "");
  }
  return "";
}

const outputLines = (node, constants) =>
  writtenText(node, constants)
    .split("\n")
    .filter((line) => line.trim() !== "").length;

function onExpect(node) {
  let receiver = node;
  while (receiver.type === "MemberExpression" && EXPECT_MODIFIERS.has(propertyName(receiver) ?? ""))
    receiver = receiver.object;
  if (receiver.type !== "CallExpression") return false;
  const { callee } = receiver;
  if (callee.type === "Identifier") return callee.name === "expect";
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.object.name === "expect" &&
    propertyName(callee) === "soft"
  );
}

const noHandCopiedOutput = {
  meta: {
    type: "suggestion",
    messages: {
      copied:
        "Don't write out output by hand. Record it to a file with the test runner's file snapshot, then read the recording, so a change in behavior shows up as a diff.",
    },
  },
  create(context) {
    const constants = new Map();
    const expectations = [];
    return {
      VariableDeclaration(node) {
        for (const declarator of node.declarations) {
          if (declarator.id.type !== "Identifier") continue;
          const { name } = declarator.id;
          const single = node.kind === "const" && declarator.init && !constants.has(name);
          constants.set(name, single ? declarator.init : null);
        }
      },
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression") return;
        if (!EXACT_MATCHERS.has(propertyName(node.callee) ?? "")) return;
        if (!onExpect(node.callee.object)) return;
        const [expected] = node.arguments;
        if (expected) expectations.push(expected);
      },
      "Program:exit"() {
        for (const expected of expectations)
          if (outputLines(expected, constants) >= COPIED_LINES)
            context.report({ messageId: "copied", node: expected });
      },
    };
  },
};

export default {
  meta: { name: "test-output" },
  rules: { "no-hand-copied-output": noHandCopiedOutput },
};
