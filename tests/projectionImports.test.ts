import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");

/** Every module specifier a source file loads, in any syntax TypeScript accepts (type-only ones included). */
export function specifiersOf(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const found = new Set<string>();
  const patterns = [
    /\b(?:import|export)\b[^'";]*?\bfrom\s*["']([^"']+)["']/g, // import/export … from, `import type`, `export * as x from`
    /\bimport\s*["']([^"']+)["']/g, // side-effect import
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // dynamic import
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, // require and `import x = require()`
  ];
  for (const pattern of patterns) for (const match of code.matchAll(pattern)) found.add(match[1]!);
  return [...found];
}

function sourceFiles(dir: string): string[] {
  const abs = join(ROOT, dir);
  return readdirSync(abs).flatMap((name) => {
    const path = join(abs, name);
    if (statSync(path).isDirectory()) return sourceFiles(relative(ROOT, path));
    return /\.(ts|tsx)$/.test(name) ? [relative(ROOT, path)] : [];
  });
}

const EXTENSION_MAP: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};
const SOURCE_FILE = /\.(?:ts|tsx|mts|cts)$/;

/**
 * Resolves a relative specifier the way TypeScript's bundler/node resolution does: the written file, `./x.js` naming
 * `x.ts` or `x.tsx`, an appended extension, or a directory's index. A path alias would hide an import from this
 * resolver, so the next test fails the build if any config declares one (TypeScript 7 ships no JS API to reuse).
 */
function resolveLocal(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(ROOT, dirname(from), specifier);
  const ext = /\.[cm]?[jt]sx?$/.exec(base)?.[0];
  const stem = ext ? base.slice(0, -ext.length) : base;
  const candidates = [
    base,
    ...(ext ? (EXTENSION_MAP[ext] ?? []).map((replacement) => `${stem}${replacement}`) : []),
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile() && SOURCE_FILE.test(candidate) && !candidate.endsWith(".d.ts")) return relative(ROOT, candidate);
  }
  return null;
}

/** JSON with comments and trailing commas, as tsconfig files are written. */
function readJsonc(file: string): any {
  const text = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(text);
}

const UI_PACKAGES = /^(?:(?:react|react-dom|react-router|reactflow|dagre|elkjs|d3-force)(?:\/|$)|@(?:xyflow|dagrejs)\/)/;
const UI_FOLDERS = ["web/", "worker/", "prototypes/", "src/layout/"];

interface Reach {
  /** Files reachable from the roots, with the chain that reached them. */
  seen: Map<string, string[]>;
  violations: Array<{ file: string; target: string; chain: string[] }>;
}

function closure(roots: string[], forbidden: (file: string, specifier: string, target: string | null) => boolean): Reach {
  const seen = new Map<string, string[]>();
  const violations: Reach["violations"] = [];
  const queue = roots.map((file) => ({ file, chain: [file] }));
  while (queue.length) {
    const { file, chain } = queue.shift()!;
    if (seen.has(file)) continue;
    seen.set(file, chain);
    for (const specifier of specifiersOf(readFileSync(join(ROOT, file), "utf8"))) {
      const local = specifier.startsWith(".") ? resolveLocal(file, specifier) : null;
      if (forbidden(file, specifier, local)) violations.push({ file, target: local ?? specifier, chain });
      if (local) queue.push({ file: local, chain: [...chain, local] });
    }
  }
  return { seen, violations };
}

const isUi = (specifier: string, local: string | null) => UI_PACKAGES.test(specifier) || (local !== null && UI_FOLDERS.some((folder) => local.startsWith(folder)));

/**
 * `#7`'s ghost-placement helper predates this contract: it runs Dagre inside `src/domain` and only the web client
 * imports it. 8D replaces it with the §4.3 ghost geometry, and this entry goes away with it. No new entries.
 */
const LEGACY_DOMAIN_LAYOUT = new Map([["src/domain/diffPositions.ts", "@dagrejs/dagre"]]);

describe("AC10: dependency direction", () => {
  it("AC10: the import scanner sees every import form, including type-only ones and re-exports", () => {
    const source = [
      `import { a } from "./a";`,
      `import type { B } from "./b";`,
      `import type * as ns from "./ns";`,
      `export * from "./c";`,
      `export type { D } from "./d";`,
      `export { e as f } from "./e";`,
      `import "./side";`,
      `const lazy = () => import("./lazy");`,
      `import legacy = require("./legacy");`,
      `import {\n  multi,\n  line,\n} from "@xyflow/react";`,
      `// import { commented } from "./commented";`,
      `/* import x from "./blocked" */`,
    ].join("\n");
    expect(specifiersOf(source).sort()).toEqual(["./a", "./b", "./c", "./d", "./e", "./lazy", "./legacy", "./ns", "./side", "@xyflow/react"]);
  });

  it("AC10: no path alias, baseUrl or subpath import can hide an import from the scanner", () => {
    const configs = readdirSync(ROOT).filter((name) => /^tsconfig.*\.json$/.test(name));
    expect(configs).toEqual(expect.arrayContaining(["tsconfig.base.json", "tsconfig.web.json", "tsconfig.worker.json"]));
    for (const config of configs) {
      const options = readJsonc(join(ROOT, config)).compilerOptions ?? {};
      expect(options.paths, config).toBeUndefined();
      expect(options.baseUrl, config).toBeUndefined();
    }
    expect(readJsonc(join(ROOT, "package.json")).imports, "package.json imports").toBeUndefined();
    for (const bundler of readdirSync(ROOT).filter((name) => /^(?:vite|vitest|playwright|wrangler).*\.(?:ts|mts|js|mjs|jsonc?)$/.test(name))) {
      expect(readFileSync(join(ROOT, bundler), "utf8"), bundler).not.toMatch(/\balias\b/);
    }
  });

  it("AC10: relative resolution follows TypeScript: extension-mapped, extensionless, directory and package specifiers", () => {
    // `./module.js` names `module.ts` in ESM TypeScript; appending an extension to the written path misses it.
    expect(resolveLocal("src/projection/service.ts", "./build.js")).toBe("src/projection/build.ts");
    expect(resolveLocal("src/projection/service.ts", "./build")).toBe("src/projection/build.ts");
    expect(resolveLocal("src/projection/service.ts", ".")).toBe("src/projection/index.ts");
    expect(resolveLocal("src/projection/service.ts", "../domain/repository")).toBe("src/domain/repository.ts");
    expect(resolveLocal("src/projection/service.ts", "hono")).toBeNull();
    expect(resolveLocal("src/projection/service.ts", "./missing.js")).toBeNull();
  });

  it("AC10: domain, diff, import and storage code never reach a projection, layout algorithm, React Flow, Dagre or the UI", () => {
    const roots = ["src/domain", "src/import", "src/storage"].flatMap(sourceFiles);
    const { violations } = closure(roots, (_file, specifier, local) => isUi(specifier, local) || (local?.startsWith("src/projection/") ?? false));
    const unexpected = violations.filter((v) => !(LEGACY_DOMAIN_LAYOUT.get(v.file) === v.target));
    expect(unexpected).toEqual([]);
    // The allowance is exactly the known file, nothing wider.
    expect(new Set(violations.filter((v) => LEGACY_DOMAIN_LAYOUT.has(v.file)).map((v) => v.file))).toEqual(new Set(LEGACY_DOMAIN_LAYOUT.keys()));
  });

  it("AC10: the shared projection depends on canonical types and repository ports only", () => {
    const roots = sourceFiles("src/projection");
    const { violations, seen } = closure(
      roots,
      (_file, specifier, local) => isUi(specifier, local) || (local?.startsWith("src/storage/") ?? false) || (local?.startsWith("src/import/") ?? false) || local === "src/domain/mapCamera.ts",
    );
    expect(violations).toEqual([]);
    // It reaches the legacy Dagre helper through nothing.
    for (const legacy of LEGACY_DOMAIN_LAYOUT.keys()) expect([...seen.keys()]).not.toContain(legacy);
    // The projection really is wired to the #6/#7 assemblers rather than a copy.
    expect([...seen.keys()]).toEqual(expect.arrayContaining(["src/domain/diffView.ts", "src/domain/comparisonView.ts", "src/domain/repository.ts"]));
  });

  it("AC10: the layout engine does not depend on the projection, storage or the UI", () => {
    const { violations } = closure(sourceFiles("src/layout"), (_file, specifier, local) => isUi(specifier, local) && !(local?.startsWith("src/layout/") ?? false) || (local?.startsWith("src/projection/") ?? false) || (local?.startsWith("src/storage/") ?? false));
    expect(violations).toEqual([]);
  });
});
