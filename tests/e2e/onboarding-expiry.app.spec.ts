/**
 * #95 AC-O4 (`expiry` project): the device request lifetime is 5 s here (the dev-only EXPLORER_DEV_DEVICE_TTL_S switch), so
 * the expired-code path runs without a ten-minute wait. Local dev entry, fresh local D1, synthetic data only.
 */
import { expect, test } from "@playwright/test";

test("AC-O4: an expired code is refused with the existing message and creates nothing", async ({ page, request }) => {
  const start = await request.post("/capture-api/v1/device", { data: { client: { name: "slow-agent", kind: "cli" } } });
  const device = (await start.json()) as { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number };
  expect(device.expiresIn).toBe(5);

  await page.waitForTimeout(6_000);
  await page.goto(device.verificationUri);
  const box = page.getByLabel("Code from your agent");
  await expect(box).toBeFocused();
  // The line states the deployed lifetime; the test's shorter one is a dev-only switch.
  await expect(page.getByText("Codes last 10 minutes")).toBeVisible();
  await box.fill(device.userCode);
  await page.getByRole("button", { name: "Find request" }).click();
  await expect(page.getByRole("alert")).toContainText("That code was not found, or it has expired. Ask the agent for a new one.");

  const poll = await request.post("/capture-api/v1/token", { data: { deviceCode: device.deviceCode } });
  expect((await poll.json()).error.code).toBe("expired_token");
  expect((await (await request.get("/api/capture/captures")).json()).captures).toHaveLength(0);
  expect((await (await request.get("/api/capture/grants")).json()).grants).toHaveLength(0);
  expect((await (await request.get("/api/graph")).json()).nodes).toHaveLength(0);
});
