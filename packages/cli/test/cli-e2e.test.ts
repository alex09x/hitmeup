/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu` end to end against a real hmud (crates/hmu/tests/cli.rs): login
// (the device code approved by a test browser session), whoami, devices,
// revoke, logout.

import { expect, setDefaultTimeout, test } from "bun:test";
import { revokeDevice } from "@hitmeup/store/src/server/devices.ts";
import { creds, EXIT_AUTH, EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "../src/index.ts";
import { Harness } from "./harness.ts";

// Process tests run real commands and servers.
setDefaultTimeout(60_000);

test("login, whoami, devices and revoke", async () => {
  const h = await Harness.start();
  expect(await h.run(["whoami"])).toBe(EXIT_AUTH);
  expect(h.err.take()).toContain("not logged in");

  expect(await h.login()).toBe(EXIT_OK);
  expect(h.out.take()).toContain("Logged in as alex");
  const err = h.err.take();
  expect(err).toContain("/device?code=");
  expect(err).toContain("Waiting for approval");
  const saved = creds.load(h.configDir());
  expect(saved?.username).toBe("alex");

  expect(await h.run(["whoami"])).toBe(EXIT_OK);
  const out = h.out.take();
  expect(out.startsWith("alex (alex) on http://127.0.0.1:")).toBe(true);
  expect(out).toContain("device: laptop [cli]");

  expect(await h.run(["--json", "whoami"])).toBe(EXIT_OK);
  const v = JSON.parse(h.out.take());
  expect(v.me.device.id).toBe(saved?.device_id);

  expect(await h.run(["devices"])).toBe(EXIT_OK);
  const table = h.out.take();
  expect(table.startsWith("   ID")).toBe(true);
  expect(table.trimEnd().split("\n").length).toBe(3);
  expect(table.split("\n").some((l) => l.startsWith("*") && l.includes("laptop"))).toBe(true);

  // Revoke the browser device, then this one.
  expect(await h.run(["--json", "devices"])).toBe(EXIT_OK);
  const list = JSON.parse(h.out.take()) as { items: { id: string; current: boolean }[] };
  const other = list.items.find((d) => !d.current)?.id ?? "";
  expect(await h.run(["devices", "revoke", other])).toBe(EXIT_OK);
  expect(h.out.take()).toBe(`Revoked ${other}.\n`);
  expect(await h.run(["devices", "revoke", saved?.device_id ?? ""])).toBe(EXIT_OK);
  expect(h.out.take()).toContain("(this device). Logged out.");
  expect(creds.load(h.configDir())).toBeUndefined();
  expect(await h.run(["whoami"])).toBe(EXIT_AUTH);
});

test("revoked elsewhere, and after a restart", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  const saved = creds.load(h.configDir());
  if (saved === undefined) throw new Error("no saved login");
  expect(await h.run(["whoami"])).toBe(EXIT_OK);
  revokeDevice(h.srv.db, saved.device_id, 1);
  expect(await h.run(["whoami"])).toBe(EXIT_AUTH);
  expect(h.err.take()).toContain("no longer valid");

  // The restarted server has a new port; reach it with the saved token.
  await h.restart();
  h.vars = { HMU_SERVER: h.srv.url, HMU_TOKEN: saved.token };
  expect(await h.run(["whoami"])).toBe(EXIT_AUTH);
  expect(h.err.take()).toContain("no longer valid");
});

test("logout, a denied login, usage, and a token from the environment", async () => {
  const h = await Harness.start();
  expect(await h.run(["frobnicate"])).toBe(EXIT_USAGE);
  expect(await h.run(["login"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("which server?");

  h.decision = "deny";
  expect(await h.login()).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("denied");
  expect(creds.load(h.configDir())).toBeUndefined();

  h.decision = "approve";
  expect(await h.login()).toBe(EXIT_OK);
  const saved = creds.load(h.configDir());
  if (saved === undefined) throw new Error("no saved login");

  // An agent can run with only HMU_SERVER + HMU_TOKEN and no saved file.
  const agent = await Harness.start();
  agent.vars = { HMU_SERVER: h.srv.url, HMU_TOKEN: saved.token };
  expect(await agent.run(["whoami"])).toBe(EXIT_OK);
  expect(agent.out.take().startsWith("alex ")).toBe(true);

  expect(await h.run(["logout"])).toBe(EXIT_OK);
  expect(creds.load(h.configDir())).toBeUndefined();
  expect(await agent.run(["whoami"])).toBe(EXIT_AUTH);
  expect(await h.run(["logout"])).toBe(EXIT_AUTH);
});
