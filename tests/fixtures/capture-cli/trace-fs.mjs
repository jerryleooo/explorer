// Preload for AC-B2 (ii): `node --import trace-fs.mjs bin/explorer-capture.mjs …`. Records every path opened for reading, before the CLI loads.
import fs, { appendFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const trace = process.env.CAPTURE_CLI_TRACE;
const record = (p) => {
  if (trace && (typeof p === "string" || p instanceof URL)) appendFileSync(trace, `${String(p)}\n`);
};
for (const [target, names] of [
  [fs, ["openSync", "open", "readFileSync", "readFile", "createReadStream"]],
  [fsp, ["open", "readFile"]],
]) {
  for (const name of names) {
    const original = target[name];
    target[name] = function (...args) {
      record(args[0]);
      return original.apply(this, args);
    };
  }
}
syncBuiltinESMExports();
