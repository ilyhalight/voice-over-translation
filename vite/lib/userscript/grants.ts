import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { type ESTree, parseAstAsync, Visitor } from "vite";
import { SOURCE_DIR } from "../paths.ts";

const analyzableCodeExtensions = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
]);

export interface UserscriptHeader {
  name: string;
  namespace?: string;
  version: string;
  author?: string;
  description?: string;
  icon?: string;
  match: string[] | string;
  exclude?: string[] | string;
  require?: string[] | string;
  connect?: string[] | string;
  grant?: string[] | string;
  homepageURL?: string;
  updateURL?: string;
  downloadURL?: string;
  supportURL?: string;
  [key: string]: string | string[] | undefined;
}

const legacyIdentifierGrantMap = new Map<string, string>([
  ["GM_addStyle", "GM_addStyle"],
  ["GM_deleteValue", "GM_deleteValue"],
  ["GM_getValue", "GM_getValue"],
  ["GM_getValues", "GM_getValues"],
  ["GM_info", "GM_info"],
  ["GM_listValues", "GM_listValues"],
  ["GM_notification", "GM_notification"],
  ["GM_setValue", "GM_setValue"],
  ["GM_xmlhttpRequest", "GM_xmlhttpRequest"],
]);

const gmMemberGrantMap = new Map<string, string>([
  ["deleteValue", "GM.deleteValue"],
  ["getValue", "GM.getValue"],
  ["getValues", "GM.getValues"],
  ["info", "GM.info"],
  ["listValues", "GM.listValues"],
  ["notification", "GM.notification"],
  ["setValue", "GM.setValue"],
  ["xmlHttpRequest", "GM.xmlHttpRequest"],
  ["xmlhttpRequest", "GM.xmlHttpRequest"],
]);

function readJsonFile<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

export function getHeaders<T = UserscriptHeader>(lang?: string): T {
  const localesDir = path.resolve(SOURCE_DIR, "localization", "locales");
  const localeHeadersDir = path.resolve(localesDir, "headers");
  const metaHeadersPath = path.resolve(SOURCE_DIR, "headers.json");
  const headersPath = lang
    ? path.resolve(localeHeadersDir, `${lang}.json`)
    : metaHeadersPath;
  return readJsonFile<T>(headersPath);
}

function sortGrantSet(grants: Iterable<string>): string[] {
  return [...new Set(grants)].sort((left, right) => left.localeCompare(right));
}

type ParserLang = "js" | "jsx" | "ts" | "tsx";

function getParserLang(filePath: string): ParserLang {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  return ext === "ts" || ext === "tsx" || ext === "jsx" ? ext : "js";
}

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
  switch (expression.type) {
    case "ParenthesizedExpression":
    case "TSAsExpression":
    case "TSTypeAssertion":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      return unwrapExpression(expression.expression);
    default:
      return expression;
  }
}

function isGlobalObjectName(name: string): boolean {
  return name === "globalThis" || name === "window" || name === "self";
}

function isGmNamespaceOrigin(expression: ESTree.Expression): boolean {
  const unwrappedExpression = unwrapExpression(expression);

  switch (unwrappedExpression.type) {
    case "Identifier":
      return unwrappedExpression.name === "GM";
    case "MemberExpression": {
      if (
        unwrappedExpression.computed ||
        unwrappedExpression.property.type !== "Identifier"
      ) {
        return false;
      }
      const baseExpression = unwrapExpression(unwrappedExpression.object);
      return (
        unwrappedExpression.property.name === "GM" &&
        baseExpression.type === "Identifier" &&
        isGlobalObjectName(baseExpression.name)
      );
    }
    case "ConditionalExpression":
      return (
        isGmNamespaceOrigin(unwrappedExpression.consequent) ||
        isGmNamespaceOrigin(unwrappedExpression.alternate)
      );
    case "LogicalExpression":
      return (
        (unwrappedExpression.operator === "||" ||
          unwrappedExpression.operator === "??") &&
        (isGmNamespaceOrigin(unwrappedExpression.left) ||
          isGmNamespaceOrigin(unwrappedExpression.right))
      );
    default:
      return false;
  }
}

function visitGrantNodes(
  program: ESTree.Program,
  detectedGrants: Set<string>,
): void {
  const gmNamespaceAliases = new Set<string>();

  new Visitor({
    VariableDeclarator(node) {
      if (
        node.id.type === "Identifier" &&
        node.init &&
        isGmNamespaceOrigin(node.init)
      ) {
        gmNamespaceAliases.add(node.id.name);
      }
    },
    Identifier(node) {
      const grant = legacyIdentifierGrantMap.get(node.name);
      if (grant) detectedGrants.add(grant);
    },
    MemberExpression(node) {
      if (
        node.computed ||
        node.object.type !== "Identifier" ||
        node.property.type !== "Identifier"
      ) {
        return;
      }

      const targetName = node.object.name;
      const propertyName = node.property.name;

      if (targetName === "GM" || gmNamespaceAliases.has(targetName)) {
        const grant = gmMemberGrantMap.get(propertyName);
        if (grant) detectedGrants.add(grant);
      }

      if (propertyName === "focus" && isGlobalObjectName(targetName)) {
        detectedGrants.add("window.focus");
      }
    },
  }).visit(program);
}

// vite hands "?raw" imports over as plain strings, so their code never runs
function isRawImport(specifier: string): boolean {
  // vite tests this against the raw id, so "?raw=1" and "?raw#hash" are not raw
  return /(\?|&)raw(?:&|$)/.test(specifier);
}

// strips vite query/hash suffixes, keeping the leading "#" of an imports alias
function normalizeImportSpecifier(specifier: string): string {
  const suffixIndex = specifier.slice(1).search(/[?#]/);
  return suffixIndex === -1 ? specifier : specifier.slice(0, suffixIndex + 1);
}

function findModuleFile(basePath: string): string | null {
  const candidates = [
    basePath,
    ...Array.from(analyzableCodeExtensions, (ext) => `${basePath}${ext}`),
    ...Array.from(analyzableCodeExtensions, (ext) =>
      path.join(basePath, `index${ext}`),
    ),
  ];

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // file does not exist — try next candidate
    }
  }

  return null;
}

interface ImportAliasRule {
  packageDir: string;
  patternPrefix: string;
  patternSuffix: string;
  isPattern: boolean;
  /** bare targets point to external packages, the bundler resolves those */
  isExternal: boolean;
  target: string;
  /** the resolved file must stay inside the static part of the target */
  targetRoot: string | null;
}

function parseImportAliasRule(
  packageDir: string,
  pattern: string,
  target: unknown,
): ImportAliasRule | null {
  if (typeof target !== "string") return null;

  const patternParts = /^([^*]*)\*([^*]*)$/.exec(pattern);
  const targetWildcardIndex = target.indexOf("*");
  if (Boolean(patternParts) !== (targetWildcardIndex !== -1)) return null;

  const isExternal = !target.startsWith("./");
  const staticTarget =
    targetWildcardIndex === -1 ? target : target.slice(0, targetWildcardIndex);

  return {
    packageDir,
    patternPrefix: patternParts ? patternParts[1] : pattern,
    patternSuffix: patternParts ? patternParts[2] : "",
    isPattern: Boolean(patternParts),
    isExternal,
    target,
    targetRoot: isExternal
      ? null
      : path.resolve(
          packageDir,
          staticTarget.endsWith("/")
            ? staticTarget
            : path.dirname(staticTarget),
        ),
  };
}

const importAliasRulesCache = new Map<string, ImportAliasRule[]>();

function readImportAliasRules(packageJsonPath: string): ImportAliasRule[] {
  const cachedRules = importAliasRulesCache.get(packageJsonPath);
  if (cachedRules) return cachedRules;

  const packageDir = path.dirname(packageJsonPath);
  let rules: ImportAliasRule[] = [];

  try {
    const packageJson = readJsonFile<{ imports?: Record<string, unknown> }>(
      packageJsonPath,
    );
    rules = Object.entries(packageJson.imports ?? {}).flatMap(
      ([pattern, target]) => {
        const rule = parseImportAliasRule(packageDir, pattern, target);
        return rule ? [rule] : [];
      },
    );
  } catch {
    // unreadable package.json — treat the package as alias-free
  }

  importAliasRulesCache.set(packageJsonPath, rules);
  return rules;
}

function findNearestPackageJson(fromDir: string): string | null {
  let currentDir: string | null = fromDir;
  while (currentDir) {
    const candidate = path.join(currentDir, "package.json");
    if (fs.existsSync(candidate)) return candidate;

    const parentDir = path.dirname(currentDir);
    currentDir = parentDir === currentDir ? null : parentDir;
  }

  return null;
}

// node picks exact keys first, then the longest static prefix, then the longest suffix
function selectImportAliasRule(
  rules: readonly ImportAliasRule[],
  specifier: string,
): ImportAliasRule | null {
  let patternRule: ImportAliasRule | null = null;

  for (const rule of rules) {
    if (!rule.isPattern) {
      // an exact key wins over any wildcard, whatever the declaration order
      if (rule.patternPrefix === specifier) return rule;
      continue;
    }

    if (
      specifier.length <
        rule.patternPrefix.length + rule.patternSuffix.length ||
      !specifier.startsWith(rule.patternPrefix) ||
      !specifier.endsWith(rule.patternSuffix)
    ) {
      continue;
    }

    if (
      !patternRule ||
      rule.patternPrefix.length > patternRule.patternPrefix.length ||
      (rule.patternPrefix.length === patternRule.patternPrefix.length &&
        rule.patternSuffix.length > patternRule.patternSuffix.length)
    ) {
      patternRule = rule;
    }
  }

  return patternRule;
}

function resolveAliasTarget(rule: ImportAliasRule, specifier: string): string {
  if (!rule.isPattern) return rule.target;

  const matchedPart = specifier.slice(
    rule.patternPrefix.length,
    specifier.length - rule.patternSuffix.length,
  );
  return rule.target.replace("*", matchedPart);
}

function isInsideDirectory(directory: string, candidatePath: string): boolean {
  const relativePath = path.relative(directory, candidatePath);
  return (
    relativePath === "" ||
    (!relativePath.startsWith("..") && !path.isAbsolute(relativePath))
  );
}

function resolveImportAlias(
  specifier: string,
  importerDir: string,
): string | null {
  const packageJsonPath = findNearestPackageJson(importerDir);
  if (!packageJsonPath) return null;

  const rule = selectImportAliasRule(
    readImportAliasRules(packageJsonPath),
    specifier,
  );
  // the winning rule decides, a missing file never falls back to a broader alias
  if (!rule || rule.isExternal || !rule.targetRoot) return null;

  const targetPath = path.resolve(
    rule.packageDir,
    resolveAliasTarget(rule, specifier),
  );
  // aliases must not escape the folder they map into
  if (!isInsideDirectory(rule.targetRoot, targetPath)) return null;

  return findModuleFile(targetPath);
}

function resolveLocalModule(
  importerPath: string,
  specifier: string,
): string | null {
  if (isRawImport(specifier)) return null;

  const pathname = normalizeImportSpecifier(specifier);
  const importerDir = path.dirname(importerPath);

  if (pathname.startsWith(".")) {
    return findModuleFile(path.resolve(importerDir, pathname));
  }

  // "#..." is a package.json#imports alias, anything else is an external package
  if (!pathname.startsWith("#")) return null;

  return resolveImportAlias(pathname, importerDir);
}

function collectLocalDependencies(
  filePath: string,
  program: ESTree.Program,
): string[] {
  const dependencies = new Set<string>();

  function addDependency(specifier: string) {
    const resolved = resolveLocalModule(filePath, specifier);
    if (resolved) dependencies.add(resolved);
  }

  new Visitor({
    ImportDeclaration(node) {
      if (node.importKind !== "type") addDependency(node.source.value);
    },
    ExportNamedDeclaration(node) {
      if (node.source && node.exportKind !== "type") {
        addDependency(node.source.value);
      }
    },
    ExportAllDeclaration(node) {
      if (node.exportKind !== "type") addDependency(node.source.value);
    },
  }).visit(program);

  return [...dependencies];
}

export async function collectUsedUserscriptGrantsFromEntry(
  entryFilePath: string,
): Promise<string[]> {
  const visitedFiles = new Set<string>();
  const detectedGrants = new Set<string>();

  async function visitFile(currentFilePath: string): Promise<void> {
    if (visitedFiles.has(currentFilePath)) return;

    visitedFiles.add(currentFilePath);

    const ext = path.extname(currentFilePath).toLowerCase();
    if (
      !analyzableCodeExtensions.has(ext) ||
      currentFilePath.endsWith(".d.ts")
    ) {
      return;
    }

    const source = await fsPromises.readFile(currentFilePath, "utf8");
    const program = await parseAstAsync(
      source,
      { lang: getParserLang(currentFilePath) },
      currentFilePath,
    );

    visitGrantNodes(program, detectedGrants);

    await Promise.all(
      collectLocalDependencies(currentFilePath, program).map(visitFile),
    );
  }

  await visitFile(path.resolve(entryFilePath));
  return sortGrantSet(detectedGrants);
}

export function mergeUserscriptGrants(
  autoDetectedGrants: readonly string[],
  manualGrants?: string | readonly string[],
): string[] {
  const merged = new Set<string>(autoDetectedGrants);
  if (manualGrants) {
    const list = Array.isArray(manualGrants) ? manualGrants : [manualGrants];
    for (const grant of list) merged.add(grant);
  }

  return sortGrantSet(merged);
}
