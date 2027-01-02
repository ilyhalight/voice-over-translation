// @ts-nocheck
// biome-ignore-all lint: Vendored from yt-dlp/ejs 0.9.0 (Unlicense).
/*!
 * SPDX-License-Identifier: Unlicense
 * Adapted from https://github.com/yt-dlp/ejs
 */
import * as astring from "astring";
import * as meriyah from "meriyah";

export const preprocessYouTubePlayer = (function (meriyah, astring) {
  "use strict";
  function matchesStructure(obj, structure) {
    if (Array.isArray(structure)) {
      if (!Array.isArray(obj)) return false;
      return (
        structure.length === obj.length &&
        structure.every((value, index) => matchesStructure(obj[index], value))
      );
    }
    if (typeof structure === "object") {
      if (!obj) return !structure;
      if ("or" in structure) {
        return structure.or.some((node) => matchesStructure(obj, node));
      }
      if ("anykey" in structure && Array.isArray(structure.anykey)) {
        const haystack = Array.isArray(obj) ? obj : Object.values(obj);
        return structure.anykey.every((value) =>
          haystack.some((element) => matchesStructure(element, value)),
        );
      }
      for (const [key, value] of Object.entries(structure)) {
        if (!matchesStructure(obj[key], value)) return false;
      }
      return true;
    }
    return structure === obj;
  }

  function generateArrowFunction(data) {
    return meriyah.parse(data).body[0].expression;
  }

  const identifier = {
    or: [
      {
        type: "ExpressionStatement",
        expression: {
          type: "AssignmentExpression",
          operator: "=",
          left: { or: [{ type: "Identifier" }, { type: "MemberExpression" }] },
          right: { type: "FunctionExpression", async: false },
        },
      },
      { type: "FunctionDeclaration", async: false, id: { type: "Identifier" } },
      {
        type: "VariableDeclaration",
        declarations: {
          anykey: [
            {
              type: "VariableDeclarator",
              init: { type: "FunctionExpression", async: false },
            },
          ],
        },
      },
    ],
  };
  const markerCall = {
    type: "ExpressionStatement",
    expression: {
      type: "CallExpression",
      callee: {
        type: "MemberExpression",
        object: { type: "Identifier" },
        property: {},
        optional: false,
      },
      arguments: [
        { type: "Literal", value: "alr" },
        { type: "Literal", value: "yes" },
      ],
      optional: false,
    },
  };
  const split = {
    type: "CallExpression",
    callee: {
      type: "MemberExpression",
      property: { type: "Identifier", name: "split" },
      object: { type: "Literal" },
    },
    arguments: [{ type: "Literal" }],
  };

  function getExpressions(stmt) {
    if (stmt.type === "VariableDeclaration") {
      return stmt.declarations
        .map((d) => d.init)
        .filter((init) => Boolean(init));
    }
    if (
      stmt.type === "ExpressionStatement" &&
      stmt.expression.type === "AssignmentExpression"
    )
      return [stmt.expression.right];

    return [];
  }

  function extractArray(statements) {
    for (const statement of statements.slice(0, 30)) {
      for (const expr of getExpressions(statement)) {
        let pool = null;
        if (expr.type === "ArrayExpression" && expr.elements.length > 500) {
          pool = expr.elements.map((el) =>
            el && el.type === "Literal" && typeof el.value === "string"
              ? el.value
              : "",
          );
        } else if (matchesStructure(expr, split)) {
          const str = expr.callee.object.value;
          const delim = expr.arguments[0].value;
          if (typeof str === "string" && typeof delim === "string") {
            pool = str.split(delim);
          }
        }
        if (pool) {
          const actualSet = pool.indexOf("set");
          const actualAlr = pool.indexOf("alr");
          const actualYes = pool.indexOf("yes");
          if (actualSet !== -1 && actualAlr !== -1 && actualYes !== -1) {
            return [actualSet, actualSet ^ actualAlr, actualAlr ^ actualYes];
          }
        }
      }
    }
    return null;
  }

  function extract(node, pool, allStatements) {
    if (!matchesStructure(node, identifier)) return null;
    const options = [];
    if (node.type === "FunctionDeclaration") {
      if (node.id && node.body?.body) {
        options.push({ name: node.id, statements: node.body.body });
      }
    } else if (node.type === "ExpressionStatement") {
      if (node.expression.type !== "AssignmentExpression") return null;
      const name = node.expression.left;
      const fn = node.expression.right;
      if (
        name &&
        (name.type === "CallExpression" ||
          name.type === "Identifier" ||
          name.type === "MemberExpression") &&
        fn?.body?.body &&
        !fn.async
      ) {
        options.push({ name: name, statements: fn.body.body });
      }
    } else if (node.type === "VariableDeclaration") {
      for (const declaration of node.declarations) {
        const name = declaration.id;
        const fn = declaration.init;
        if (name && name.type === "Identifier" && fn?.body?.body && !fn.async) {
          options.push({ name: name, statements: fn.body.body });
        }
      }
    }
    for (const { name, statements } of options) {
      if (matchesStructure(statements, { anykey: [markerCall] })) {
        return createSolver(name);
      }
      if (pool) {
        const solver = matchPoolSolver(name, statements, pool, allStatements);
        if (solver) {
          return solver;
        }
      }
    }
    return null;
  }

  function isNode(val) {
    return typeof val === "object" && val !== null && "type" in val;
  }

  function getPosition(node) {
    if (!node) return null;
    if (node.type === "Literal" && typeof node.value === "number") {
      return { val: node.value, isXor: false };
    }
    if (node.type === "MemberExpression" && node.computed) {
      return getPosition(node.property);
    }
    if (node.type === "BinaryExpression" && node.operator === "^") {
      if (
        node.right.type === "Literal" &&
        typeof node.right.value === "number"
      ) {
        return { val: node.right.value, isXor: true };
      }
      if (node.left.type === "Literal" && typeof node.left.value === "number") {
        return { val: node.left.value, isXor: true };
      }
    }
    return null;
  }

  function hasNewWithTrue(node) {
    let has = false;
    function walk(n) {
      if (has) return;
      if (
        n?.type === "NewExpression" &&
        n.arguments?.length >= 2 &&
        ((n.arguments[1]?.type === "Literal" &&
          n.arguments[1].value === true) ||
          (n.arguments[1]?.type === "UnaryExpression" &&
            n.arguments[1].operator === "!" &&
            n.arguments[1].argument.type === "Literal" &&
            n.arguments[1].argument.value === 0))
      ) {
        has = true;
        return;
      }
      for (const child of Object.values(n)) {
        if (Array.isArray(child)) {
          for (const item of child) {
            if (isNode(item)) {
              walk(item);
            }
          }
        } else if (isNode(child)) {
          walk(child);
        }
      }
    }
    walk(node);
    return has;
  }

  function findXorValue(node, pool) {
    let result = null;
    function walk(n) {
      if (result) return;
      if (
        n.type === "CallExpression" &&
        n.callee.type === "MemberExpression" &&
        n.arguments?.length >= 2
      ) {
        const k1 = getPosition(n.callee.property);
        const k2 = getPosition(n.arguments[0]);
        const k3 = getPosition(n.arguments[1]);
        if (
          k1 !== null &&
          k2 !== null &&
          k3 !== null &&
          (k1.val ^ k2.val) === pool[1] &&
          (k2.val ^ k3.val) === pool[2]
        ) {
          if (!k1.isXor && !k2.isXor && !k3.isXor) {
            result = { key: 0, isDirect: true };
            return;
          }
          result = { key: k1.val ^ pool[0], isDirect: false };
          return;
        }
      }
      for (const child of Object.values(n)) {
        if (Array.isArray(child)) {
          for (const item of child) {
            if (isNode(item)) {
              walk(item);
            }
          }
        } else if (isNode(child)) {
          walk(child);
        }
      }
    }
    walk(node);
    return result;
  }

  function getCalleeName(callee) {
    if (callee.type === "Identifier") return callee.name;
    if (
      callee.type === "MemberExpression" &&
      callee.property.type === "Identifier"
    ) {
      return callee.property.name;
    }
    if (callee.type === "SequenceExpression") {
      const last = callee.expressions[callee.expressions.length - 1];
      return last ? getCalleeName(last) : null;
    }
    return null;
  }

  function findArgs(allStatements, name, key) {
    let found = null;
    function walk(node) {
      if (found) return;
      if (
        node.type === "CallExpression" &&
        getCalleeName(node.callee) === name &&
        node.arguments?.length
      ) {
        const a0 = node.arguments[0];
        const a1 = node.arguments[1];
        if (
          a0?.type === "Literal" &&
          typeof a0.value === "number" &&
          a1?.type === "Literal" &&
          typeof a1.value === "number"
        ) {
          if (
            (a0.value ^ a1.value) === key ||
            a0.value + a1.value === key ||
            a0.value - a1.value === key
          ) {
            found = [a0.value, a1.value];
            return;
          }
        }
        if (
          a0?.type === "Literal" &&
          typeof a0.value === "number" &&
          a0.value === key
        ) {
          found = [a0.value];
          return;
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) {
          for (const item of child) {
            if (isNode(item)) {
              walk(item);
            }
          }
        } else if (isNode(child)) {
          walk(child);
        }
      }
    }
    for (const s of allStatements) {
      walk(s);
      if (found) break;
    }
    return found;
  }

  function resolveOp(node, key) {
    let init = null;
    if (node.type === "VariableDeclaration") {
      for (const decl of node.declarations) {
        if (decl.init) {
          init = decl.init;
          break;
        }
      }
    } else if (
      node.type === "ExpressionStatement" &&
      node.expression.type === "AssignmentExpression"
    ) {
      init = node.expression.right;
    }

    if (!init) return null;

    if (init.type === "MemberExpression") {
      return `${astring.generate(init)} = ${key}`;
    }

    if (init.type === "BinaryExpression") {
      const isLeftMember = init.left.type === "MemberExpression";
      const slot = isLeftMember ? init.left : init.right;
      const lit = isLeftMember ? init.right : init.left;
      if (
        slot.type !== "MemberExpression" ||
        lit?.type !== "Literal" ||
        typeof lit.value !== "number"
      ) {
        return null;
      }
      const val = lit.value;
      switch (init.operator) {
        case "%":
          return `${astring.generate(slot)} = ${val > key ? key : key + val}`;
        case "^":
          return `${astring.generate(slot)} = ${key ^ val}`;
        case "+":
          return `${astring.generate(slot)} = ${key - val}`;
        case "-":
          return `${astring.generate(slot)} = ${isLeftMember ? key + val : val - key}`;
        case "&":
        case "|":
          return `${astring.generate(slot)} = ${key}`;
      }
    }

    return null;
  }

  function matchPoolSolver(identifier, bodyStatements, pool, allStatements) {
    const node = {
      type: "BlockStatement",
      body: bodyStatements,
    };

    if (!hasNewWithTrue(node)) return null;

    const found = findXorValue(node, pool);
    if (!found) return null;

    if (found.isDirect) {
      return createSolver(identifier);
    }

    if (allStatements) {
      const name =
        identifier.type === "Identifier"
          ? identifier.name
          : identifier.type === "MemberExpression" &&
              identifier.property.type === "Identifier"
            ? identifier.property.name
            : null;
      if (name) {
        const args = findArgs(allStatements, name, found.key);
        if (args) {
          return createSolver(identifier, args);
        }
      }
    }

    for (const stmt of bodyStatements.slice(0, 5)) {
      const code = resolveOp(stmt, found.key);
      if (code) {
        return createSolver(identifier, undefined, code);
      }
    }

    return null;
  }

  function createSolver(expression, args, code) {
    const moreArgs = args && args.length ? `${args.join(", ")}, ` : "";
    const prefix = code ? `${code};\n  ` : "";
    return generateArrowFunction(`
({sig, n}) => {
  ${prefix}const url = (${astring.generate(expression)})(${moreArgs}"https://youtube.com/watch?v=yt-dlp-wins", "s", sig ? encodeURIComponent(sig) : undefined);
  url.set("n", n);
  const proto = Object.getPrototypeOf(url);
  const keys = Object.keys(proto).concat(Object.getOwnPropertyNames(proto));
  for (const key of keys) {
    if (!["constructor", "set", "get", "clone"].includes(key)) {
      url[key]();
      break;
    }
  }
  const s = url.get("s");
  return {
    sig: s ? decodeURIComponent(s) : null,
    n: url.get("n") ?? null,
  };
}
`);
  }

  function preprocessPlayer(data) {
    const program = meriyah.parse(data);
    const plainStatements = modifyPlayer(program);
    const solutions = getSolutions(plainStatements);
    for (const [name, options] of Object.entries(solutions)) {
      plainStatements.push({
        type: "ExpressionStatement",
        expression: {
          type: "AssignmentExpression",
          operator: "=",
          left: {
            type: "MemberExpression",
            computed: false,
            object: { type: "Identifier", name: "_result" },
            property: { type: "Identifier", name },
            optional: false,
          },
          right: multiTry(options),
        },
      });
    }
    return astring.generate(program);
  }

  function modifyPlayer(program) {
    const body = program.body;
    const block = (() => {
      switch (body.length) {
        case 1: {
          const func = body[0];
          if (
            func?.type === "ExpressionStatement" &&
            func.expression.type === "CallExpression" &&
            func.expression.callee.type === "MemberExpression" &&
            func.expression.callee.object.type === "FunctionExpression"
          ) {
            return func.expression.callee.object.body;
          }
          break;
        }
        case 2: {
          const func = body[1];
          if (
            func?.type === "ExpressionStatement" &&
            func.expression.type === "CallExpression" &&
            func.expression.callee.type === "FunctionExpression"
          ) {
            const result = func.expression.callee.body;
            result.body.splice(0, 1);
            return result;
          }
          break;
        }
      }
      throw new Error("Unexpected YouTube player structure");
    })();
    const prototypeHelpers = findPrototypeHelpers(block.body);
    block.body = block.body.filter((node) => {
      if (node.type === "ExpressionStatement") {
        if (node.expression.type === "CallExpression") {
          return prototypeHelpers.some((identifier) =>
            matchesStructure(node.expression.callee, identifier),
          );
        }
        return (
          node.expression.type === "AssignmentExpression" ||
          node.expression.type === "Literal"
        );
      }
      return true;
    });
    return block.body;
  }

  function findPrototypeHelpers(body) {
    const result = [];
    for (const node of body) {
      if (
        node.type !== "ExpressionStatement" ||
        node.expression.type !== "AssignmentExpression" ||
        node.expression.right.type !== "FunctionExpression" ||
        node.expression.left.type.endsWith("Pattern")
      ) {
        continue;
      }
      const func = node.expression.right;
      for (const line of func.body?.body ?? []) {
        if (
          line.type === "ExpressionStatement" &&
          line.expression.type === "AssignmentExpression" &&
          line.expression.left.type === "MemberExpression" &&
          line.expression.left.property.type === "Identifier" &&
          line.expression.left.property.name === "prototype"
        ) {
          result.push(makePrototypeHelpersIdentifier(node.expression.left));
          break;
        }
      }
    }
    return result;
  }

  function makePrototypeHelpersIdentifier(member) {
    if (member.type === "MemberExpression" && member.object.type !== "Super") {
      const object = makePrototypeHelpersIdentifier(member.object);
      const property = makePrototypeHelpersIdentifier(member.property);
      if (!object || !property) {
        return null;
      }
      return {
        type: member.type,
        object,
        property,
      };
    }
    if (member.type === "Identifier") {
      return {
        type: member.type,
        name: member.name,
      };
    }
    return null;
  }

  function getSolutions(statements) {
    const found = { n: [], sig: [] };
    const pool = extractArray(statements);
    for (const statement of statements) {
      const result = extract(statement, pool, statements);
      if (result) {
        found.n.push(makeSolver(result, { type: "Identifier", name: "n" }));
        found.sig.push(makeSolver(result, { type: "Identifier", name: "sig" }));
      }
    }
    return found;
  }

  function makeSolver(result, identifierNode) {
    return {
      type: "ArrowFunctionExpression",
      params: [identifierNode],
      body: {
        type: "MemberExpression",
        object: {
          type: "CallExpression",
          callee: result,
          arguments: [
            {
              type: "ObjectExpression",
              properties: [
                {
                  type: "Property",
                  key: identifierNode,
                  value: identifierNode,
                  kind: "init",
                  computed: false,
                  method: false,
                  shorthand: true,
                },
              ],
            },
          ],
          optional: false,
        },
        computed: false,
        property: identifierNode,
        optional: false,
      },
      async: false,
      expression: true,
      generator: false,
    };
  }

  function multiTry(generators) {
    return generateArrowFunction(`
(_input) => {
  const _results = new Set();
  const errors = [];
  for (const _generator of ${astring.generate({ type: "ArrayExpression", elements: generators })}) {
    try {
      _results.add(_generator(_input));
    } catch (error) {
      errors.push(error);
    }
  }
  if (!_results.size) {
    throw new Error(\`no solutions: \${errors.join(", ")}\`);
  }
  if (_results.size !== 1) {
    throw new Error(\`invalid solutions: \${[..._results].map((value) => JSON.stringify(value)).join(", ")}\`);
  }
  return _results.values().next().value;
}
`);
  }

  return preprocessPlayer;
})(meriyah, astring);
