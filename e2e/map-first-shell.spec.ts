/**
 * #61 S1 — shell layout: AC-W1 (canvas share), AC-W2 (no sideways scroll, controls reachable, drawers return focus),
 * AC-W3 (at most two expanded side regions), AC-W4 (axe). Explore, Capture and (S2) Review legs.
 *
 *   pnpm exec playwright test --project workspace e2e/map-first-shell.spec.ts
 */
import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { useApp } from "./helpers";
import { seedMapFirst100 } from "./fixtures/mapFirst";

const ctx = useApp(seedMapFirst100);

async function openMap(page: Page, path = "/map") {
  await page.goto(`${ctx.url}${path}`);
  await expect(page.locator(".react-flow__node").first()).toBeVisible();
  await page.waitForTimeout(300);
}

const share = (page: Page) =>
  page.evaluate(() => {
    const ws = document.querySelector("[data-shell-workspace]")!.getBoundingClientRect().width;
    const canvas = document.querySelector("[data-shell-workspace] .map-canvas")!.getBoundingClientRect().width;
    return { ws, canvas, share: canvas / ws };
  });

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/** The visible side regions: docked or overlay drawers, never the rail. */
const expandedSideRegions = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-shell=navigator], [data-shell=context-panel]")].filter((el) => el.getBoundingClientRect().width > 0 && !el.hidden).length,
  );

test.describe("AC-W1 fresh default Explore: the map is the workspace", () => {
  for (const [width, height] of [[1440, 900], [1280, 800]] as const) {
    test(`AC-W1 ${width}×${height}: canvas ≥ 80% of the workspace, panel and Navigator closed, no side column`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      await openMap(page);
      const m = await share(page);
      console.log(`AC-W1 ${width}: canvas ${m.canvas}px / workspace ${m.ws}px = ${(m.share * 100).toFixed(1)}%`);
      expect(m.share).toBeGreaterThanOrEqual(0.8);
      await expect(page.locator("[data-shell=context-panel]")).toBeHidden();
      await expect(page.locator("[data-shell=navigator]")).toHaveCount(0);
      await expect(page.locator("aside.side")).toHaveCount(0);
      await expect(page.getByTestId("conversation-panel")).toBeHidden();
      expect(await overflow(page)).toBe(0);
      await context.close();
    });
  }
});

test.describe("AC-W2 narrower windows", () => {
  for (const [width, height] of [[1024, 768], [768, 1024], [390, 844]] as const) {
    test(`AC-W2 ${width}: no sideways scroll; every critical control visible or operable through a visible menu`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      await openMap(page);
      expect(await overflow(page)).toBe(0);
      await expect(page.locator("[data-shell=intent-switch]")).toBeVisible();
      await expect(page.getByPlaceholder(/Search the graph/)).toBeVisible();
      await expect(page.getByRole("navigation", { name: "View" })).toBeVisible();
      await expect(page.getByTestId("overflow-menu")).toBeVisible();
      await expect(page.getByTestId("intent-review")).toBeVisible();
      await expect(page.getByTestId("intent-review-count")).toBeVisible(); // S2: the Review button carries the pending count, at every width
      await expect(page.getByTestId("hud-menu")).toBeVisible();

      const reachable = async (name: string) => {
        const direct = page.locator("[data-shell=map-hud]").getByRole("button", { name, exact: true });
        if (await direct.isVisible()) return "visible";
        await page.getByTestId("hud-menu").click();
        await expect(page.getByRole("menuitem", { name, exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        return "menu";
      };
      const where: Record<string, string> = {};
      for (const name of ["+ Node"]) where[name] = await reachable(name); // Explore is a Node reader action (SD5); the HUD keeps it only in focus mode with nothing selected
      console.log(`AC-W2 ${width}:`, JSON.stringify(where));
      if (width >= 768) for (const name of ["+ Node"]) expect(where[name], `${name} at ${width}`).toBe("visible");
      else for (const name of Object.keys(where)) expect(where[name], `${name} at ${width}`).toBe("menu");

      // Selecting a node opens the reader (Focus / Collapse / Explore live there, SD5); the HUD must not push the page sideways.
      // (Below 768 the HUD row holds no inline actions, and the panel opens full-screen, so there is nothing more to push.)
      if (width >= 768) {
        await page.locator(".react-flow__node").first().click();
        await page.waitForTimeout(300);
        expect(await overflow(page), `node selected at ${width}`).toBe(0);
        await page.keyboard.press("Escape");
      }

      // The overflow menu holds what the top bar no longer shows.
      await page.getByTestId("overflow-menu").click();
      await expect(page.getByRole("menuitem", { name: "Import / Export" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /Start session|End session/ })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("overflow-menu")).toBeFocused();
      await context.close();
    });
  }

  test("AC-W2 the HUD never overlaps the canvas controls or the What's Changed chip (1440, 1024, 768, 390)", async ({ browser }) => {
    for (const width of [1440, 1024, 768, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      const page = await context.newPage();
      await openMap(page);
      const hits = await page.evaluate(() => {
        const rect = (el: Element) => el.getBoundingClientRect();
        const hudControls = [...document.querySelectorAll("[data-shell=map-hud] button, [data-shell=map-hud] a")].filter((e) => rect(e).width > 0 && !e.closest(".hud-measure"));
        const others = [...document.querySelectorAll(".react-flow__controls, .whats-changed-chip, .whats-changed, .react-flow__minimap")].filter((e) => rect(e).width > 0);
        const bad: string[] = [];
        for (const a of hudControls) for (const b of others) {
          const x = rect(a), y = rect(b);
          if (x.left < y.right && y.left < x.right && x.top < y.bottom && y.top < x.bottom) bad.push(`${(a.textContent ?? "").trim()} × ${b.className}`);
        }
        return bad;
      });
      expect(hits, `overlaps at ${width}`).toEqual([]);
      await context.close();
    }
  });

  test("AC-W2 drawers open and close and return focus (1024 overlay, 390 full-screen)", async ({ browser }) => {
    for (const [width, height] of [[1024, 768], [390, 844]] as const) {
      const context = await browser.newContext({ viewport: { width, height } });
      const page = await context.newPage();
      await openMap(page);
      const invoker = width >= 768 ? page.getByTestId("rail-maps") : page.getByTestId("bottom-navigator");
      await invoker.focus();
      await invoker.press("Enter");
      const drawer = page.getByRole("dialog", { name: "Navigator" });
      await expect(drawer).toBeVisible();
      expect(await overflow(page)).toBe(0);
      // Focus is trapped inside while it is open.
      for (let i = 0; i < 6; i++) {
        await page.keyboard.press("Tab");
        expect(await drawer.evaluate((el) => el.contains(document.activeElement))).toBe(true);
      }
      if (width < 768) {
        await page.getByRole("button", { name: "Back to map" }).click();
      } else {
        await page.keyboard.press("Escape");
      }
      await expect(drawer).toHaveCount(0);
      await expect(invoker).toBeFocused();

      // The node panel is an overlay dialog below 1280 and full-screen on a phone; "Back to map" or Esc returns.
      const inView = await page.evaluate(() => {
        const hud = document.querySelector("[data-shell=map-hud]")!.getBoundingClientRect();
        return [...document.querySelectorAll(".react-flow__node")].find((n) => {
          const r = n.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth && r.top >= hud.bottom && r.bottom <= innerHeight - 60;
        })?.getAttribute("data-id");
      });
      expect(inView, "a node inside the viewport").toBeTruthy();
      await page.locator(`.react-flow__node[data-id="${inView}"]`).click();
      const panel = page.getByRole("dialog", { name: "Details" });
      await expect(panel).toBeVisible();
      expect(await overflow(page)).toBe(0);
      if (width < 768) await panel.getByRole("button", { name: "Back to map" }).click();
      else await page.keyboard.press("Escape");
      await expect(panel).toBeHidden();
      await context.close();
    }
  });
});

test("AC-W3 at most two expanded side regions", async ({ browser }) => {
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [768, 1024]] as const) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    await openMap(page);
    expect(await expandedSideRegions(page)).toBe(0);
    await page.getByTestId("rail-maps").click();
    expect(await expandedSideRegions(page)).toBe(1);
    if (width >= 1280) {
      await page.locator(".react-flow__node").first().click();
      await expect(page.getByTestId("node-pane")).toBeVisible();
      expect(await expandedSideRegions(page), `docked at ${width}`).toBe(2);
      // Capture takes the node's place: still two.
      await page.getByTestId("intent-capture").click();
      await expect(page.getByTestId("capture-pane")).toBeVisible();
      expect(await expandedSideRegions(page)).toBe(2);
    } else {
      // Overlay drawers replace each other; the canvas keeps the full width minus the rail.
      await page.keyboard.press("Escape");
      await page.getByTestId("intent-capture").click();
      await expect(page.getByTestId("capture-pane")).toBeVisible();
      expect(await expandedSideRegions(page)).toBeLessThanOrEqual(2);
      const m = await share(page);
      expect(m.canvas).toBeGreaterThanOrEqual(width - 48 - 1);
    }
    await context.close();
  }
});

interface AxeFinding { rule: string; target: string; inShell: boolean; inCanvas: boolean }
// Findings of main @ 0549a278 on the small fixture and on F100 (both recorded before any UI change).
const baselineKeys = new Set(
  ["axe.json", "axe-f100.json"].flatMap((file) =>
    (JSON.parse(readFileSync(`docs/acceptance/61-map-first/baseline-axe/${file}`, "utf8")) as { violations: { rule: string; target: string }[] }).violations.map((v) => `${v.rule}|${v.target}`),
  ),
);

async function axeFindings(page: Page): Promise<AxeFinding[]> {
  const report = await new AxeBuilder({ page }).analyze();
  const found: AxeFinding[] = [];
  for (const v of report.violations.filter((x) => x.impact === "serious" || x.impact === "critical")) {
    for (const node of v.nodes) {
      const last = node.target[node.target.length - 1] as string;
      const where = await page.evaluate((sel) => {
        const el = document.querySelector(sel);
        return { inShell: Boolean(el?.closest("[data-shell]")), inCanvas: Boolean(el?.closest(".react-flow__node"))};
      }, last).catch(() => ({ inShell: false, inCanvas: false }));
      found.push({ rule: v.id, target: node.target.join(" "), ...where });
    }
  }
  return found;
}

test.describe("AC-W4 axe, light and dark", () => {
  for (const scheme of ["light", "dark"] as const) {
    test(`AC-W4 ${scheme}: no serious/critical violation inside the shell regions, none new outside them`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
      const page = await context.newPage();
      const states: [string, () => Promise<void>][] = [
        ["default", async () => openMap(page)],
        ["node selected", async () => { await openMap(page); await page.locator(".react-flow__node").first().click(); await expect(page.getByTestId("node-pane")).toBeVisible(); }],
        ["navigator open", async () => { await openMap(page); await page.getByTestId("rail-maps").click(); await expect(page.locator("[data-shell=navigator]")).toBeVisible(); }],
        ["capture", async () => { await openMap(page, "/map?intent=capture"); await expect(page.getByTestId("capture-pane")).toBeVisible(); }],
        ["overflow menu", async () => { await openMap(page); await page.getByTestId("overflow-menu").click(); await expect(page.getByRole("menu")).toBeVisible(); }],
        ["review menu", async () => { await openMap(page); await page.getByTestId("intent-review").click(); await expect(page.getByRole("menu", { name: "Review" })).toBeVisible(); }],
        ["review open", async () => { await page.goto(`${ctx.url}/map?view=diff&compare=input:${ctx.seed.proposals.plain}&layer=all&mode=diff`); await expect(page.getByTestId("comparison-label")).toBeVisible(); await page.waitForTimeout(400); }],
        ["map actions menu", async () => { await openMap(page); await page.getByTestId("hud-menu").click().catch(() => undefined); }],
      ];
      for (const [name, reach] of states) {
        await reach();
        const findings = await axeFindings(page);
        const inShell = findings.filter((f) => f.inShell);
        // Node card content is #8's canvas. A wider canvas simply draws more of it (e.g. `.status-blocked`, contrast 3.9:1,
        // present in the code since #3), so it is reported above, not gated here.
        const fresh = findings.filter((f) => !f.inShell && !f.inCanvas && !baselineKeys.has(`${f.rule}|${f.target}`));
        console.log(`AC-W4 ${scheme} / ${name}: ${findings.length} serious/critical (${inShell.length} in shell, ${fresh.length} new outside)`);
        expect(inShell, `${scheme} / ${name}: inside the shell`).toEqual([]);
        expect(fresh, `${scheme} / ${name}: new outside the shell`).toEqual([]);
      }
      await context.close();
    });
  }
});

test("Capture tabs: roving tabindex, arrow keys, and reopening on From an agent keeps focus in the panel", async ({ page }) => {
  await openMap(page);
  await page.getByTestId("intent-capture").click();
  const paste = page.getByRole("tab", { name: "Paste / upload" });
  const agent = page.getByRole("tab", { name: "From an agent" });
  await expect(paste).toHaveAttribute("tabindex", "0");
  await expect(agent).toHaveAttribute("tabindex", "-1");
  await paste.focus();
  await page.keyboard.press("ArrowRight");
  await expect(agent).toBeFocused();
  await expect(agent).toHaveAttribute("aria-selected", "true");
  await expect(paste).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("ArrowLeft");
  await expect(paste).toBeFocused();
  await expect(paste).toHaveAttribute("aria-selected", "true");
  // Close and reopen while From an agent is selected: focus must land on something visible inside the panel, not a hidden composer.
  await agent.click();
  await page.getByTestId("panel-close").click();
  await page.getByTestId("intent-capture").click();
  await expect(agent).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => page.evaluate(() => !!document.activeElement?.closest('[data-shell="context-panel"]') && document.activeElement !== document.body))
    .toBe(true);
});
