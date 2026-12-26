#!/usr/bin/env node
/**
 * Production-bundle check (#42 §11.1): run after `pnpm build`. The deployed Worker bundle must not contain the
 * local-development entry (fixed identity, stand-in AI), the capture class must stay behind CAPTURE_API_ENABLED (persistent
 * connections also behind CAPTURE_CONNECT_ENABLED), and the built Wrangler config must not switch either on. Reads files only.
 */
import { readFileSync } from "node:fs";

const dir = process.argv[2] || "dist/explorer";
const bundle = readFileSync(`${dir}/index.js`, "utf8");
const config = readFileSync(`${dir}/wrangler.json`, "utf8");
const checks = [
  ["no local identity (worker/auth/localIdentity.ts)", !bundle.includes("local-dev@explorer.invalid")],
  ["no local AI stand-in (worker/devAi.ts)", !bundle.includes("This is the local development stand-in")],
  ["no dev-only device TTL switch (#95 §16.7)", !bundle.includes("EXPLORER_DEV_DEVICE_TTL_S")],
  ["no dev-only capture switch (#95 §16.7)", !bundle.includes("EXPLORER_DEV_CAPTURE_API")],
  ["the capture class is gated on CAPTURE_API_ENABLED", bundle.includes("CAPTURE_API_ENABLED")],
  ["the built config does not enable the capture class", !/"CAPTURE_API_ENABLED"\s*:\s*"(1|true)"/i.test(config)],
  ["persistent connections are gated on CAPTURE_CONNECT_ENABLED (#110)", bundle.includes("CAPTURE_CONNECT_ENABLED")],
  ["the built config does not enable persistent connections", !/"CAPTURE_CONNECT_ENABLED"\s*:\s*"(1|true)"/i.test(config)],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
  if (!ok) failed++;
}
if (failed) {
  console.error(`\n${failed} bundle check(s) failed`);
  process.exit(1);
}
console.log("\nBundle checks passed");
