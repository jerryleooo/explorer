/**
 * #95 O2, `stale` project (1440×900, one fresh D1): AC-O8 (a). While a draft from the card waits, the person adds by hand the claim
 * one of its items proposes. Review must not apply the duplicate: the person is told, and nothing is added twice.
 */
import { expect, test } from "@playwright/test";
import { answerRequest, collectToken, envelope, run, startDevice, upload } from "./onboardingClient";

test("AC-O8 (a): a draft made stale by a hand-made node never adds the duplicate", async ({ page, request }) => {
  await page.goto("/");
  const device = await startDevice(request, `Claude Code (stale ${run})`);
  await answerRequest(page, device.userCode, "approve");
  const token = await collectToken(request, device.deviceCode);
  expect((await upload(request, token, envelope())).status()).toBe(202);
  const receipt = page.getByTestId("first-memory-receipt");
  await expect(receipt).toContainText("Draft ready to review · not in your map yet");
  await receipt.getByRole("link", { name: "Review changes" }).click();
  await expect(page).toHaveURL(/view=diff&compare=input:/);
  await expect(page.getByRole("button", { name: "Accept all" })).toBeVisible();

  // The person adds, by hand, exactly the claim the draft's evidence node proposes.
  const manual = await request.post("/api/nodes", { data: { type: "evidence", title: "CoWoS capacity roughly doubles by 2027", body: "References:\n- Vendor 10-K — https://example.com/10k — FY2026 10-K", domain: "hbm", claimAttribution: { origin: "external", speaker: "Vendor filings" } } });
  expect(manual.status()).toBe(201);
  const copies = async () => ((await (await request.get("/api/graph")).json()).nodes as Array<{ title: string }>).filter((n) => n.title === "CoWoS capacity roughly doubles by 2027").length;
  expect(await copies()).toBe(1);

  await page.reload();
  await page.getByRole("button", { name: "Accept all" }).click();
  // Whatever the review applies, the duplicate claim is never added a second time, and the person is told what happened.
  await expect(page.getByText(/Nothing was applied|blocked|changed since you opened/i).first()).toBeVisible();
  expect(await copies()).toBe(1);
});
