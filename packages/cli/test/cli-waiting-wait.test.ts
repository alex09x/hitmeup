/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu waiting --wait [--timeout N]`: returns at once when something waits,
// waits until something does, and ends with its own exit status on timeout.

import { expect, setDefaultTimeout, test } from "bun:test";
import { waitForWaiting } from "../src/board-wait.ts";
import { creds, EXIT_ERROR, EXIT_OK, EXIT_TIMEOUT, run } from "../src/index.ts";
import { session } from "../src/io.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

setDefaultTimeout(60_000);

const S = ["-p", "shop"];

async function shop(): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  h.out.take();
  const r = await fetch(`${h.srv.url}/v1/projects`, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({ name: "shop" }),
  });
  expect(r.status).toBeLessThan(300);
  await ok(h, [...S, "group", "new", "dev"]);
  return h;
}

/** `hmu args…` with its own output, so it can run next to other commands. */
function background(
  h: Harness,
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const env = h.env();
  let out = "";
  let err = "";
  env.out = (t) => {
    out += t;
  };
  env.err = (t) => {
    err += t;
  };
  return run(args, env).then((code) => ({ code, out, err }));
}

test("--wait returns at once with the list when something already waits", async () => {
  const h = await shop();
  await ok(h, [...S, "request", "new", "#dev", "Site:", "a", "page"]);
  const before = h.clock.nowMs();
  expect(await h.run([...S, "waiting", "--wait", "--timeout", "30"])).toBe(EXIT_OK);
  const text = h.out.take();
  expect(text).toContain("site  Site: a page");
  expect(text).toContain("    hmu -p shop request move site shaping");
  expect(h.clock.nowMs()).toBe(before);
});

test("--wait blocks until something waits, then prints it like waiting", async () => {
  const h = await shop();
  const waiter = background(h, [...S, "waiting", "--wait", "--timeout", "600"]);
  await Bun.sleep(100);
  await ok(h, [...S, "request", "new", "#dev", "Site:", "a", "page"]);
  const r = await waiter;
  expect(r.code).toBe(EXIT_OK);
  expect(r.out).toContain("site  Site: a page");
  expect(r.out).toContain("    hmu -p shop request move site shaping");
});

test("--wait with nothing waiting ends with its own exit status and says so", async () => {
  const h = await shop();
  const before = h.clock.nowMs();
  const code = await h.run([...S, "waiting", "--wait", "--timeout", "5"]);
  expect(code).toBe(EXIT_TIMEOUT);
  expect(code).not.toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("nothing waited for you within 5 seconds");
  expect(h.clock.nowMs() - before).toBeGreaterThanOrEqual(5000);
  expect(h.clock.nowMs() - before).toBeLessThan(10_000);
});

test("--timeout without --wait is refused", async () => {
  const h = await shop();
  expect(await h.run([...S, "waiting", "--timeout", "5"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("--timeout needs --wait");
});

test("waitForWaiting takes a time bound and gives undefined at its end", async () => {
  const h = await shop();
  const env = h.env();
  const c = session(env).client;
  expect(await waitForWaiting(c, "shop", env, { timeoutS: 0 })).toBeUndefined();
  await ok(h, [...S, "request", "new", "#dev", "Site"]);
  const v = await waitForWaiting(c, "shop", env, { timeoutS: 0 });
  expect(JSON.stringify(v)).toContain("site");
});
