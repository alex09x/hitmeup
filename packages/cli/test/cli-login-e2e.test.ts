/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Replacement logins, the saved CA, server URL rules and `--json` errors
// (crates/hmu/tests/cli_login.rs).

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { revokeDevice } from "@hitmeup/store/src/server/devices.ts";
import { creds, EXIT_AUTH, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

// A relative path, as a person would type it.
const CA = relative(process.cwd(), join(import.meta.dir, "fixtures/test-ca.pem"));

test("a second login revokes the replaced device", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  const first = creds.load(h.configDir());
  h.out.take();
  expect(await h.login()).toBe(EXIT_OK);
  expect(h.out.take()).toContain(`Revoked the previous device ${first?.device_id}`);
  const second = creds.load(h.configDir());
  expect(second?.token).not.toBe(first?.token);
  // The old token is dead; the device list has one CLI device.
  const old = await fetch(`${h.srv.url}/v1/me`, {
    headers: { "Hmu-Version": "1", Authorization: `Bearer ${first?.token}` },
  });
  expect(old.status).toBe(401);
  expect(await h.run(["--json", "devices"])).toBe(EXIT_OK);
  const v = JSON.parse(h.out.take()) as { items: { id: string; kind: string }[] };
  const cli = v.items.filter((d) => d.kind === "cli");
  expect(cli.map((d) => d.id)).toEqual([second?.device_id ?? ""]);
});

test("the saved CA is absolute and reused for the same origin only", async () => {
  const h = await Harness.start();
  expect(await h.login(["--ca-file", CA])).toBe(EXIT_OK);
  const ca = creds.load(h.configDir())?.ca_file ?? "";
  expect(ca).toBe(realpathSync(CA));
  // A plain login again keeps it; whoami works with it.
  expect(await h.login()).toBe(EXIT_OK);
  expect(creds.load(h.configDir())?.ca_file).toBe(ca);
  expect(await h.run(["whoami"])).toBe(EXIT_OK);

  // Another server does not inherit this server's CA.
  const other = await Harness.start();
  mkdirSync(other.configDir(), { recursive: true });
  copyFileSync(
    join(h.configDir(), "credentials.json"),
    join(other.configDir(), "credentials.json"),
  );
  expect(await other.run(["login", "--server", other.srv.url])).toBe(EXIT_OK);
  expect(creds.load(other.configDir())?.ca_file).toBeUndefined();

  // A missing CA file is an error, not a silent fallback.
  expect(await h.login(["--ca-file", "no/such.pem"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("cannot use CA file");
});

test("plain http to a LAN host is refused before any request", async () => {
  const h = await Harness.start();
  for (const bad of [
    "http://198.51.100.10:8443",
    "http://hmu-lan",
    "https://u:p@hmu.lan",
    "https://hmu.lan/x",
  ]) {
    expect([bad, await h.run(["--json", "login", "--server", bad])]).toEqual([bad, EXIT_ERROR]);
    const v = JSON.parse(h.out.take().trim());
    expect([bad, v.error.code]).toEqual([bad, "client.config"]);
  }
  // The env-token path applies the same rule: the token is never sent.
  h.vars = { HMU_SERVER: "http://203.0.113.7", HMU_TOKEN: "secret" };
  expect(await h.run(["whoami"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("plain http is allowed only for localhost");
});

/** An HTTP server on 127.0.0.1 that answers every request with `status` and `body`. */
const canned: ReturnType<typeof Bun.serve>[] = [];
afterAll(() => {
  for (const s of canned.splice(0)) s.stop(true);
});
function serveCanned(status: number, body: string): string {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(body, { status, headers: { "Content-Type": "application/json" } }),
  });
  canned.push(s);
  return `http://127.0.0.1:${s.port}`;
}

test("json mode reports the full error", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  const saved = creds.load(h.configDir());
  h.out.take();
  revokeDevice(h.srv.db, saved?.device_id ?? "", 1);
  expect(await h.run(["--json", "whoami"])).toBe(EXIT_AUTH);
  const v = JSON.parse(h.out.take().trim());
  expect(v.exit_code).toBe(EXIT_AUTH);
  expect([v.error.code, v.error.status, typeof v.error.hint, v.error.docs]).toEqual([
    "auth.invalid",
    401,
    "string",
    "https://hitmeup.sh/errors/auth.invalid",
  ]);

  // A retryable error keeps retryable / retry_after_s / refetch.
  const url = serveCanned(
    429,
    '{"error":{"code":"rate_limit.auth","message":"Too many attempts.","hint":"Wait.","retryable":true,"refetch":true,"retry_after_s":7,"docs":"https://hitmeup.sh/errors/rate_limit.auth"}}',
  );
  h.vars = { HMU_SERVER: url, HMU_TOKEN: "t" };
  h.err.take();
  expect(await h.run(["--json", "devices"])).toBe(EXIT_ERROR);
  const e = JSON.parse(h.out.take().trim());
  expect([
    e.error.code,
    e.error.retryable,
    e.error.refetch,
    e.error.retry_after_s,
    e.error.status,
  ]).toEqual(["rate_limit.auth", true, true, 7, 429]);
  // People still get one line on stderr.
  expect(h.err.take().startsWith("hmu: rate_limit.auth: Too many attempts.")).toBe(true);
});
