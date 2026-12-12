/** The Effect module an identifier was imported as, such as "Effect" for `import * as Effect from "effect/Effect"`. */
function importedEffectModule(sourceCode, identifier) {
  let scope = sourceCode.getScope(identifier);
  while (true) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) {
      for (const def of variable.defs) {
        if (
          def.type !== "ImportBinding" ||
          def.parent?.type !== "ImportDeclaration"
        )
          continue;
        const source = def.parent.source.value;
        if (source !== "effect" && !source.startsWith("effect/")) continue;
        if (def.node.type === "ImportNamespaceSpecifier") {
          return source.slice(source.lastIndexOf("/") + 1);
        }
        if (def.node.type === "ImportSpecifier") {
          return def.node.imported.type === "Identifier"
            ? def.node.imported.name
            : def.node.imported.value;
        }
      }
      return undefined;
    }
    if (scope.upper === null) return undefined;
    scope = scope.upper;
  }
}

/** The member name of `Module.member`, when `Module` is that Effect module. */
export function effectMemberName(sourceCode, node, module) {
  if (
    node.type !== "MemberExpression" ||
    node.computed ||
    node.object.type !== "Identifier" ||
    node.property.type !== "Identifier"
  ) {
    return undefined;
  }
  return importedEffectModule(sourceCode, node.object) === module
    ? node.property.name
    : undefined;
}

/** The member name of a `Module.member(...)` call, when `Module` is that Effect module. */
export function effectCallName(sourceCode, node, module) {
  return node.type === "CallExpression"
    ? effectMemberName(sourceCode, node.callee, module)
    : undefined;
}

const isPipeCall = (node) => {
  if (node?.type !== "CallExpression") return false;
  const callee = node.callee;
  return (
    (callee.type === "Identifier" && callee.name === "pipe") ||
    (callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier" &&
      callee.property.name === "pipe")
  );
};

/** The step directly before `step` in the `.pipe(...)` or `pipe(...)` call it is an argument of. */
export function previousPipeStep(step) {
  const pipe = step.parent;
  if (!isPipeCall(pipe)) return undefined;
  const index = pipe.arguments.findIndex((argument) => argument === step);
  return index > 0 ? pipe.arguments[index - 1] : undefined;
}

/** The steps that run after `node`, as a later `pipe` argument or as the receiver of `.pipe(...)`. */
export function laterPipeSteps(node) {
  const parent = node.parent;
  if (isPipeCall(parent)) {
    const index = parent.arguments.findIndex((argument) => argument === node);
    if (index >= 0) return parent.arguments.slice(index + 1);
  }
  if (
    parent?.type === "MemberExpression" &&
    parent.object === node &&
    isPipeCall(parent.parent)
  ) {
    return parent.parent.arguments;
  }
  return [];
}
