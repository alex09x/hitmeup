/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The egress client ignores proxies from the environment (hitmeup-server
// tests/egress_proxy.rs): a proxy would resolve and connect to the host
// itself, past the checked address. The check runs in a child process with
// the proxy variables set (they are process-wide). Loopback listeners only.

import { expect, test } from "bun:test";
import { join } from "node:path";

test("the egress client never goes through a proxy", async () => {
  let viaProxy = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      viaProxy += 1;
      return new Response(null, { status: 502 });
    },
  });
  const url = `http://127.0.0.1:${proxy.port}`;
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  delete env.NO_PROXY;
  delete env.no_proxy;
  for (const k of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    env[k] = url;
  }
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "egress-proxy-child.ts")], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = [
    await new Response(child.stdout).text(),
    await new Response(child.stderr).text(),
    await child.exited,
  ];
  proxy.stop(true);
  expect([code, out.trim(), err === "" ? "" : err.slice(0, 500)]).toEqual([0, "ok", ""]);
  // Only the control request reached the proxy.
  expect(viaProxy).toBe(1);
}, 20_000);
