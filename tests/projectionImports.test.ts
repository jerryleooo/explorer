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

function resolveLocal(from: string, specifier: string): string | null {
  const base = resolve(ROOT, dirname(from), specifier);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return relative(ROOT, candidate);
  }
  return null;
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

  it("AC10: no path alias can hide an import from the scanner", () => {
    for (const config of ["tsconfig.base.json", "tsconfig.web.json", "tsconfig.worker.json", "tsconfig.node.json", "vite.config.ts"]) {
      const text = readFileSync(join(ROOT, config), "utf8");
      expect(text, config).not.toMatch(/"paths"|baseUrl|alias\s*:/);
    }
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
