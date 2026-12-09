/**
 * Real-browser check of the layout candidates on DOM-measured bilingual cards, plus the
 * comparison screenshots. ARTIFACTS_DIR=<dir> saves the PNGs there.
 */
import { expect, test, type Page } from "@playwright/test";

const out = process.env.ARTIFACTS_DIR ?? "test-results/layout";

async function open(page: Page, layout: string, fixture: string) {
  await page.goto(`http://localhost:5199/?layout=${layout}&fixture=${fixture}`);
  await page.locator("main[data-ready] .react-flow__node").first().waitFor();
  await page.waitForTimeout(300);
}

/** Overlapping card pairs and clipped cards, from the rendered DOM. */
function inspect(page: Page) {
  return page.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>("main .proto-card")];
    const rects = cards.map((c) => c.getBoundingClientRect());
    let overlaps = 0;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i]!;
        const b = rects[j]!;
        if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) overlaps++;
      }
    }
    const clipped = cards.filter((c) => c.scrollHeight > c.clientHeight + 1 || c.scrollWidth > c.clientWidth + 1).length;
    return { cards: cards.length, overlaps, clipped };
  });
}

const positions = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll<HTMLElement>("main .react-flow__node")].map((n) => [n.dataset.id, n.style.transform]),
    ),
  );

for (const fixture of ["42", "120"]) {
  for (const layout of ["a", "b"]) {
    test(`AC1/AC4: candidate ${layout} on the ${fixture} fixture has no overlapping or clipped cards`, async ({ page }) => {
      await open(page, layout, fixture);
      expect(await inspect(page)).toEqual({ cards: Number(fixture), overlaps: 0, clipped: 0 });
      const first = await positions(page);
      await page.reload();
      await page.locator("main[data-ready] .react-flow__node").first().waitFor();
      expect(await positions(page)).toEqual(first);
    });
  }
}

test("AC2/AC4: appending keeps every settled card where it was", async ({ page }) => {
  await open(page, "a", "appended-before");
  const before = await positions(page);
  await page.screenshot({ path: `${out}/a-before-append.png` });
  await open(page, "a", "appended");
  const after = await positions(page);
  for (const [id, transform] of Object.entries(before)) expect(after[id], id).toBe(transform);
  expect(await inspect(page)).toEqual({ cards: 54, overlaps: 0, clipped: 0 });
  await page.screenshot({ path: `${out}/a-after-append.png` });
});

for (const scheme of ["light", "dark"] as const) {
  test(`AC4: comparison screenshots (${scheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    for (const layout of ["dagre", "a", "b"]) {
      await open(page, layout, "42");
      await page.screenshot({ path: `${out}/compare-${layout}-${scheme}.png` });
    }
  });
}
