/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The child of egress-proxy.test.ts, run with the proxy variables set:
// a control fetch goes through the proxy; the egress client connects to the
// checked address only. Prints "ok" when both hold; exits 1 otherwise.

import type { Resolved } from "../src/egress.ts";
import { requestPinned } from "../src/egress-client.ts";

let direct = 0;
const target = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    direct += 1;
    return new Response(null, { status: 204 });
  },
});
const url = `http://receiver.test:${target.port}/hook`;
let failed = "";
// Control: an ordinary client obeys the environment and goes to the proxy (which answers 502).
const control = await fetch(url).catch((e: Error) => e);
if (control instanceof Error || control.status !== 502) failed = `control: ${String(control)}`;
if (direct !== 0) failed ||= "control: reached the target directly";
// The egress client connects to the checked address only.
const to: Resolved = {
  host: "receiver.test",
  port: target.port ?? 0,
  addrs: [{ v: 4, n: 0x7f000001n }],
};
const r = await requestPinned("GET", url, to, {}, null, 5000, 1024).catch((e: Error) => e);
if (r instanceof Error || r.status !== 204)
  failed ||= `egress: ${r instanceof Error ? r.message : r.status}`;
if (direct !== 1) failed ||= `egress: the target got ${direct} requests`;
target.stop(true);
console.log(failed === "" ? "ok" : failed);
process.exit(failed === "" ? 0 : 1);
