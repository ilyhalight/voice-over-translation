import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { collectUsedUserscriptGrantsFromEntry } from "../vite/lib/userscript/grants";

async function createFixture(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "vot-grants-"));
  await Promise.all(
    Object.entries(files).map(async ([fileName, content]) => {
      const filePath = path.join(dir, fileName);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content);
    }),
  );
  return dir;
}

function createPackageJson(imports: Record<string, string>): string {
  return JSON.stringify({ imports });
}

test("collects grants once through shared and cyclic local dependencies", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "vot-grants-"));
  try {
    await Promise.all([
      writeFile(
        path.join(dir, "entry.ts"),
        'import "./left"; import "./right"; GM_getValue("key");',
      ),
      writeFile(
        path.join(dir, "left.ts"),
        'import "./shared"; GM.setValue("key", 1);',
      ),
      writeFile(
        path.join(dir, "right.ts"),
        'export * from "./shared"; window.focus();',
      ),
      writeFile(
        path.join(dir, "shared.ts"),
        'import "./entry"; GM_xmlhttpRequest({});',
      ),
    ]);
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual([
      "GM_getValue",
      "GM_xmlhttpRequest",
      "GM.setValue",
      "window.focus",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolves package.json imports aliases with files, extensions and index", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({
      "#utils/*": "./src/utils/*",
      "#features/*": "./src/features/*",
    }),
    "entry.ts":
      'import "#utils/gm.ts"; import "#utils/storage"; import "#features/panel";',
    "src/utils/gm.ts": 'GM.setValue("key", 1);',
    "src/utils/storage.ts": 'GM_getValue("key");',
    "src/features/panel/index.ts": "window.focus();",
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual(["GM_getValue", "GM.setValue", "window.focus"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mixes relative and alias imports with query, hash, re-exports and cycles", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({ "#utils/*": "./src/utils/*" }),
    "entry.ts": [
      'import "./local.ts";',
      'export * from "#utils/reexport.ts";',
      // the two files below are reachable only through their suffixed specifier
      'import "#utils/version.js?v=1";',
      'import "#utils/section.js#hash";',
    ].join("\n"),
    "local.ts": 'export { value } from "#utils/reexport"; GM_addStyle("a");',
    "src/utils/reexport.ts": 'import "#utils/cycle"; GM.xmlHttpRequest({});',
    "src/utils/cycle.ts": 'import "#utils/reexport.ts"; GM.deleteValue("key");',
    "src/utils/version.js": 'GM.getValue("version");',
    "src/utils/section.js": "GM.listValues();",
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual([
      "GM_addStyle",
      "GM.deleteValue",
      "GM.getValue",
      "GM.listValues",
      "GM.xmlHttpRequest",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prefers an exact alias over a wildcard declared before it", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({
      "#utils/*": "./src/utils/*",
      "#utils/gm.js": "./src/browser.js",
    }),
    "entry.ts": 'import "#utils/gm.js";',
    "src/browser.js": 'GM.setValue("key", 1);',
    "src/utils/gm.js": 'GM_getValue("key");',
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual(["GM.setValue"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("prefers the alias with the longest prefix, then the longest suffix", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({
      "#utils/*": "./src/utils/*",
      "#utils/deep/*": "./src/deep/*",
      "#utils/*.js": "./src/js/*.js",
      "#utils/*.gen.js": "./src/gen/*.gen.js",
    }),
    "entry.ts": 'import "#utils/deep/panel.js"; import "#utils/panel.gen.js";',
    "src/deep/panel.js": 'GM.setValue("key", 1);',
    "src/utils/deep/panel.js": 'GM_deleteValue("key");',
    "src/gen/panel.gen.js": "window.focus();",
    "src/js/panel.gen.js": "GM_info;",
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual(["GM.setValue", "window.focus"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("does not fall back to a broader alias when the best match is missing or external", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({
      "#utils/*": "./src/utils/*",
      "#utils/missing.js": "./src/absent.js",
      "#utils/ext/*": "some-external-package/*",
      "#utils/external.js": "some-external-package",
    }),
    "entry.ts": [
      'import "#utils/missing.js";',
      'import "#utils/ext/thing.js";',
      'import "#utils/external.js";',
    ].join("\n"),
    "src/utils/missing.js": "GM_info;",
    "src/utils/ext/thing.js": "GM_listValues();",
    "src/utils/external.js": 'GM_notification("a");',
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skips vite raw imports but keeps other query and hash imports", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({ "#utils/*": "./src/utils/*" }),
    "entry.ts": [
      'import "./raw-only.js?raw";',
      'import "./raw-with-params.js?v=1&raw";',
      'import "./kept-raw-value.js?raw=1";',
      'import "#utils/alias-raw.js?raw";',
      'import "./kept.js?v=1";',
      'import "./kept-hash.js#hash";',
      'import "./kept-rawish.js?rawish";',
      'import "./kept-raw-hash.js?raw#hash";',
    ].join("\n"),
    "raw-only.js": 'GM.setValue("key", 1);',
    "raw-with-params.js": 'GM_getValue("key");',
    "kept-raw-value.js": "GM.getValues();",
    "src/utils/alias-raw.js": 'GM.deleteValue("key");',
    "kept.js": "window.focus();",
    "kept-hash.js": "GM.listValues();",
    "kept-rawish.js": "GM.info;",
    "kept-raw-hash.js": 'GM_addStyle("a{}");',
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual([
      "GM_addStyle",
      "GM.getValues",
      "GM.info",
      "GM.listValues",
      "window.focus",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ignores unknown aliases, external targets, type-only imports and alias traversal", async () => {
  const dir = await createFixture({
    "package.json": createPackageJson({
      "#utils/*": "./src/utils/*",
      "#external": "some-external-package",
    }),
    "entry.ts": [
      'import "#external";',
      'import "#missing/mod.ts";',
      'import type { Thing } from "#utils/types.ts";',
      'export type { Other } from "#utils/other.ts";',
      'import "#utils/../../outside.ts";',
      'import "#utils/ok";',
    ].join("\n"),
    "outside.ts": "GM_info;",
    "src/utils/types.ts": 'GM_notification("a");',
    "src/utils/other.ts": "GM_listValues();",
    "src/utils/ok.ts": 'GM.setValue("key", 1);',
  });

  try {
    expect(
      await collectUsedUserscriptGrantsFromEntry(path.join(dir, "entry.ts")),
    ).toEqual(["GM.setValue"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
