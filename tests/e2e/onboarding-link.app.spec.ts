/**
 * #110 B3 / AC-B7 (link leg): a printed capture link (`/?intent=capture&capture=<id>`) opens that capture's Graph Diff when it is
 * ready, and fails soft with a notice when the id is unknown. One fresh local D1, synthetic envelope, no AI.
 */
import { expect, test } from "@playwright/test";
import { answerRequest, collectToken, envelope, mapOnly, run, startDevice, upload } from "./onboardingClient";

test("AC-B7 link: a ready capture's link lands on its Graph Diff and changes nothing in the map", async ({ page, request }) => {
  const before = await mapOnly(request);
  await page.goto("/");
  const device = await startDevice(request, `link-${run}`);
  await answerRequest(page, device.userCode, "approve", "1");
  const token = await collectToken(request, device.deviceCode);
  const res = await upload(request, token, envelope());
  expect(res.status()).toBe(202);
  const { reviewUrl, captureId } = await res.json();
  expect(reviewUrl).toContain(`capture=${captureId}`);
  await expect.poll(async () => (await (await request.get(`/api/capture/captures/${captureId}`)).json()).capture.status, { timeout: 30_000 }).toBe("ready");
  const { capture } = await (await request.get(`/api/capture/captures/${captureId}`)).json();

  await page.goto(reviewUrl);
  await expect(page).toHaveURL(new RegExp(`view=diff.*compare=input(%3A|:)${capture.proposal.id}`));
  expect(await mapOnly(request)).toBe(before);
});

test("an unknown capture id shows a notice and falls back to the plain capture landing", async ({ page }) => {
  await page.goto("/?intent=capture&capture=does-not-exist");
  await expect(page.getByRole("status").filter({ hasText: "That capture was not found in this workspace." })).toBeVisible();
  await expect(page.getByTestId("first-memory-card")).toBeVisible();
});
