import { describe, expect, it } from "vitest";
import { balancedAnd } from "../src/interchange/archive/restore";

/** Deepest parenthesis-free AND chain plus nesting, a proxy for SQLite's expression-tree depth (D1 allows 100). */
const depth = (sql: string): number => {
  let level = 0;
  let max = 0;
  let chain = 0;
  const chains: number[] = [0];
  for (const token of sql.split(/(\(|\)| AND )/)) {
    if (token === "(") chains.push(0), level++;
    else if (token === ")") level--, chains.pop();
    else if (token === " AND ") chains[chains.length - 1]!++;
    max = Math.max(max, chains.reduce((a, b) => a + b, 0) + level);
  }
  void chain;
  return max;
};

describe("balancedAnd (restore guard on D1: expression depth limit 100)", () => {
  const terms = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);
  it("keeps every term, in order, so positional parameters still line up", () => {
    const sql = balancedAnd(terms(500));
    expect(sql.replace(/[()]/g, "").split(" AND ")).toEqual(terms(500));
  });
  it("leaves short lists as a plain chain", () => {
    expect(balancedAnd(["a", "b", "c"])).toBe("a AND b AND c");
  });
  it("keeps the depth well under D1's 100 even for hundreds of terms", () => {
    expect(depth(balancedAnd(terms(1000)))).toBeLessThan(60);
    expect(depth(terms(120).join(" AND "))).toBeGreaterThan(100);
  });
});
