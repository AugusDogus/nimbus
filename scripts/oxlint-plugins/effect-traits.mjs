// devinjameson/effect-traits@b85cebcae094f12fb21252d480bb024a2ad29349, bundled for Oxlint. See docs/effect.md.
// oxlint/effect/keep-effect-import-names.ts
var sharedNames = new Set([
  "Array",
  "BigInt",
  "Boolean",
  "Function",
  "Iterable",
  "Number",
  "Record",
  "RegExp",
  "Request",
  "String",
  "Symbol"
]);
var typeOnlyNames = new Set(["Iterable", "Record"]);
var isEffectModule = (source) => /^effect(\/|$)/.test(source);
var moduleOf = (source) => source.split("/").at(-1) ?? source;
var expressionWrappers = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression"
]);
var isInTypePosition = (node) => {
  const parent = node.parent;
  if (parent === null || parent === undefined)
    return false;
  if (expressionWrappers.has(parent.type))
    return false;
  return parent.type.startsWith("TS");
};
var isPropertyName = (node) => {
  const parent = node.parent;
  if (parent?.type === "MemberExpression")
    return parent.property === node && !parent.computed;
  if (parent?.type === "Property" || parent?.type === "MethodDefinition" || parent?.type === "PropertyDefinition") {
    return parent.key === node && !parent.computed;
  }
  return false;
};
var isDeclaredInScope = (context, node, name) => {
  for (let scope = context.sourceCode.getScope(node);scope !== null; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable !== undefined && variable.defs.length > 0)
      return true;
  }
  return false;
};
var importedName = (specifier) => specifier.imported.type === "Identifier" ? specifier.imported.name : `${specifier.imported.value}`;
var rule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Keep Effect's module names unaliased and write the native counterparts as `globalThis.X` (keep-effect-import-names).",
      url: "https://github.com/devinjameson/effect-traits/blob/main/oxlint/effect/keep-effect-import-names.md"
    }
  },
  create: (context) => {
    const importedFromEffect = new Set;
    return {
      Program: (program) => {
        for (const statement of program.body) {
          if (statement.type !== "ImportDeclaration" || !isEffectModule(statement.source.value))
            continue;
          for (const specifier of statement.specifiers) {
            if (specifier.type === "ImportSpecifier")
              importedFromEffect.add(importedName(specifier));
            else if (specifier.type === "ImportNamespaceSpecifier")
              importedFromEffect.add(moduleOf(statement.source.value));
          }
        }
      },
      ImportDeclaration: (node) => {
        const source = node.source.value;
        if (!isEffectModule(source))
          return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportSpecifier") {
            const name = importedName(specifier);
            if (sharedNames.has(name) && specifier.local.name !== name) {
              context.report({
                node: specifier,
                message: `Import \`${name}\` from Effect as \`${name}\`, not \`${specifier.local.name}\` (keep-effect-import-names).`
              });
            }
          } else if (specifier.type === "ImportNamespaceSpecifier") {
            const name = moduleOf(source);
            if (sharedNames.has(name) && specifier.local.name !== name) {
              context.report({
                node: specifier,
                message: `Import "${source}" as \`${name}\`, not \`${specifier.local.name}\` (keep-effect-import-names).`
              });
            }
          }
        }
      },
      Identifier: (node) => {
        if (!importedFromEffect.has(node.name) || typeOnlyNames.has(node.name))
          return;
        if (isInTypePosition(node) || isPropertyName(node))
          return;
        if (node.parent?.type === "ImportSpecifier" || node.parent?.type === "ImportNamespaceSpecifier")
          return;
        if (isDeclaredInScope(context, node, node.name))
          return;
        context.report({
          node,
          message: `This file imports Effect's \`${node.name}\`, so write the native one as \`globalThis.${node.name}\` (keep-effect-import-names).`
        });
      }
    };
  }
};
var keep_effect_import_names_default = rule;

// oxlint/source.ts
var memberName = (node) => {
  if (node?.type !== "MemberExpression" || node.computed)
    return;
  return node.property.type === "Identifier" ? node.property.name : undefined;
};
var objectName = (node) => {
  if (node?.type !== "MemberExpression")
    return;
  return node.object.type === "Identifier" ? node.object.name : undefined;
};
var isCallOf = (node, object, property) => node?.type === "CallExpression" && objectName(node.callee) === object && memberName(node.callee) === property;
var propertyKey = (node) => {
  if (node.type !== "Property" || node.computed)
    return;
  if (node.key.type === "Identifier")
    return node.key.name;
  return node.key.type === "Literal" && typeof node.key.value === "string" ? node.key.value : undefined;
};

// oxlint/effect/use-named-combinators.ts
var casesOf = (call) => {
  const last = call.arguments.at(-1);
  return last?.type === "ObjectExpression" ? last : undefined;
};
var caseValue = (cases, name) => {
  const found = cases.properties.find((property) => propertyKey(property) === name);
  return found?.type === "Property" ? found.value : undefined;
};
var returned = (node) => {
  if (node?.type !== "ArrowFunctionExpression")
    return;
  if (node.body.type !== "BlockStatement")
    return node.body;
  const only = node.body.body.length === 1 ? node.body.body[0] : undefined;
  return only?.type === "ReturnStatement" ? only.argument ?? undefined : undefined;
};
var isEmptyArray = (node) => node?.type === "ArrayExpression" && node.elements.length === 0;
var isSingletonArray = (node) => node?.type === "ArrayExpression" && node.elements.length === 1 && node.elements[0]?.type !== "SpreadElement";
var nothingOf = (node) => {
  if (node?.type === "Literal" && node.value === null && node.raw === "null")
    return "null";
  if (node?.type === "Identifier" && node.name === "undefined")
    return "undefined";
  return;
};
var isEffectCall = (node, name) => isCallOf(node, "Effect", name);
var isSucceed = (node) => node?.type === "MemberExpression" && objectName(node) === "Effect" && memberName(node) === "succeed" || isEffectCall(returned(node), "succeed");
var isFromEntriesOfEntries = (call) => {
  if (!isCallOf(call, "Object", "fromEntries"))
    return false;
  let inner = call.arguments[0];
  while (inner?.type === "CallExpression") {
    if (isCallOf(inner, "Object", "entries"))
      return true;
    inner = inner.callee.type === "MemberExpression" ? inner.callee.object : undefined;
  }
  return false;
};
var rule2 = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Call the combinator Effect exports instead of rebuilding it with a match (use-named-combinators).",
      url: "https://github.com/devinjameson/effect-traits/blob/main/oxlint/effect/use-named-combinators.md"
    }
  },
  create: (context) => {
    const report = (node, instead) => context.report({
      node,
      message: `This rebuilds ${instead}; call it instead (use-named-combinators).`
    });
    return {
      CallExpression: (node) => {
        if (isFromEntriesOfEntries(node)) {
          report(node, "a `Record` function (`Record.map`, `Record.filter`, `Record.remove`)");
          return;
        }
        const cases = casesOf(node);
        if (cases === undefined)
          return;
        if (isCallOf(node, "Option", "match")) {
          const onNone = returned(caseValue(cases, "onNone"));
          const onSome = returned(caseValue(cases, "onSome"));
          if (isEmptyArray(onNone) && isSingletonArray(onSome)) {
            report(node, "`Option.toArray` (after `Option.map` when the element is computed)");
            return;
          }
          const nothing = nothingOf(onNone);
          if (nothing !== undefined && caseValue(cases, "onSome") !== undefined) {
            const getter = nothing === "null" ? "Option.getOrNull" : "Option.getOrUndefined";
            report(node, `\`${getter}\` (after \`Option.map\` when the value is computed)`);
          }
          return;
        }
        if (isCallOf(node, "Result", "match")) {
          const onFailure = returned(caseValue(cases, "onFailure"));
          if (isEffectCall(onFailure, "fail") && isSucceed(caseValue(cases, "onSuccess"))) {
            report(node, "`Effect.fromResult` (after `Result.mapError` when the failure is changed)");
          }
        }
      }
    };
  }
};
var use_named_combinators_default = rule2;

// nimbus.ts
var nimbus_default = {
  meta: { name: "effect-traits" },
  rules: {
    "keep-effect-import-names": keep_effect_import_names_default,
    "use-named-combinators": use_named_combinators_default
  }
};
export {
  nimbus_default as default
};
