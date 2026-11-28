/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu chat dm:@name` reads a DM by its people (crates/hmu/tests/
// cli_chat_dm.rs), and reading never starts one.

import { expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

type Json = Record<string, unknown>;

test("a DM is read by its people and never started by reading", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await ok(h, ["project", "new", "shop"]);
  for (const a of ["builder", "helper"]) await ok(h, ["-p", "shop", "agent", "new", a]);
  await ok(h, ["-p", "shop", "send", "dm:@builder", "hello builder"]);
  // Read by its people, as by its id.
  const v = JSON.parse(
    (await ok(h, ["-p", "shop", "--json", "chat", "dm:@builder"])).trim(),
  ) as Json;
  expect((v.items as Json[]).map((m) => m.body).filter((b) => typeof b === "string")).toEqual([
    "hello builder",
  ]);
  // No DM with helper yet: not found, and none is started.
  expect(await h.run(["-p", "shop", "chat", "dm:@helper"])).not.toBe(EXIT_OK);
  const err = h.err.take();
  expect(err).toContain("address.not_found");
  expect(err).not.toContain("#dm:");
  // Had reading started it, this second read would find it.
  expect(await h.run(["-p", "shop", "chat", "dm:@helper"])).not.toBe(EXIT_OK);
  h.err.take();
  // Someone unknown: not found either.
  expect(await h.run(["-p", "shop", "chat", "dm:@nobody"])).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("address.not_found");
});
