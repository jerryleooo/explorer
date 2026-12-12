/**
 * #95 O2, `file` project (1440×900, one fresh D1): AC-O6, the manual fallback. The person declines access, so the scripted client
 * takes rung 2: it writes the envelope it would have uploaded to explorer-capture.json and the person uploads it from the card.
 */
import { expect, test } from "@playwright/test";
import { FIXTURE_NODES, envelope, mapOnly, run } from "./onboardingClient";

test("AC-O6: a declined connection falls back to a file; the secret warning still holds; review and Accept build the map", async ({ page, request }) => {
  const before = await mapOnly(request);
  await page.goto("/");
  const card = page.getByTestId("first-memory-card");
  const choose = async (body: unknown) => {
    const chooser = page.waitForEvent("filechooser");
    await card.getByRole("button", { name: "Upload a capture file" }).click();
    await (await chooser).setFiles({ name: "explorer-capture.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(body)) });
  };

  // A seeded secret is refused with its location, stores nothing, and can be cancelled.
  const secret = ["ghp_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
  const leaky = envelope({ title: `Leaky ${run}`, items: [{ id: "i1", kind: "finding", title: "A finding", body: `use ${secret}`, origin: "ai" }] });
  await choose(leaky);
  const alert = card.getByRole("alert").filter({ hasText: "may contain a secret" });
  await expect(alert).toBeVisible();
  await alert.getByRole("button", { name: "Cancel" }).click();
  await expect(alert).toHaveCount(0);
  expect((await (await request.get("/api/capture/captures")).json()).captures).toHaveLength(0);
  expect(await mapOnly(request)).toBe(before);

  // The clean file is received, shown as a draft, reviewed and accepted by the person.
  await choose(envelope({ title: `From a file ${run}` }));
  const receipt = page.getByTestId("first-memory-receipt");
  await expect(receipt).toContainText("Draft ready to review · not in your map yet");
  expect(await mapOnly(request)).toBe(before);
  await receipt.getByRole("link", { name: "Review changes" }).click();
  await expect(page).toHaveURL(/view=diff&compare=input:/);
  await page.getByRole("button", { name: "Accept all" }).click();
  await expect.poll(async () => (await (await request.get("/api/graph")).json()).nodes.length).toBe(FIXTURE_NODES);
});
