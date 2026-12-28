/** #110 AC-B6 (`backfill-expiry` project, device TTL 5 s): a code the person never approves expires, and the CLI says so. */
import { expect, test } from "@playwright/test";
import { Cli } from "./backfillCli";
import { oracle } from "./onboardingClient";

test("AC-B6: an unapproved code expires; exit 1; nothing is created", async ({ request, baseURL }) => {
  const before = await oracle(request);
  const cli = new Cli(baseURL!);
  await cli.toApproval("1");
  expect(await cli.exited).toBe(1);
  expect(cli.stderr).toMatch(/expired/);
  expect(await oracle(request)).toBe(before);
});
