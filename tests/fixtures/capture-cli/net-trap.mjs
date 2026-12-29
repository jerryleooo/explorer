// Preload for AC-D3: any attempt to reach the network is recorded to $CAPTURE_CLI_NET_TRAP and then fails.
import { appendFileSync } from "node:fs";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";

const trap = process.env.CAPTURE_CLI_NET_TRAP;
const hit = (what) => {
  if (trap) appendFileSync(trap, `${what}\n`);
  throw new Error(`network blocked: ${what}`);
};
globalThis.fetch = (...a) => hit(`fetch ${String(a[0])}`);
net.connect = net.createConnection = (...a) => hit(`net.connect ${JSON.stringify(a[0])}`);
net.Socket.prototype.connect = (...a) => hit("Socket.connect");
http.request = http.get = (...a) => hit("http.request");
https.request = https.get = (...a) => hit("https.request");
dns.lookup = (...a) => hit("dns.lookup");
dns.promises.lookup = (...a) => hit("dns.promises.lookup");
syncBuiltinESMExports();
