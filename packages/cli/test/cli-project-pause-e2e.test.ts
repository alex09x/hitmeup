/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu project pause P` and `hmu project resume P`: they pause and resume the
// project, and fail the way every other command does when the caller may not
// manage the project or the project is not there.

import { expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import { jsonOf, ok, shop } from "./hosting.ts";

setDefaultTimeout(60_000);

test("project pause and resume change the project's scheduling", async () => {
  const h = await shop();
  expect(await ok(h, ["project", "pause", "shop"])).toBe(
    "paused project shop; no new work starts until it is resumed\n",
  );
  const board = jsonOf(await ok(h, ["--json", "project", "pause", "shop"]));
  const first = board.pause as { paused_at: number; paused_by: string };
  expect(typeof first.paused_at).toBe("number");
  expect(await ok(h, ["project", "resume", "shop"])).toBe("resumed project shop\n");
  // Resuming a project that is not paused is not an error.
  expect(await ok(h, ["project", "resume", "shop"])).toBe("resumed project shop\n");
  expect(jsonOf(await ok(h, ["--json", "project", "resume", "shop"])).pause).toBeNull();
});

test("a member who is not an admin is refused, with the server's reason", async () => {
  const h = await shop();
  const v = jsonOf(await ok(h, ["-p", "shop", "--json", "invite"]));
  const bob = await h.tokenFor("bob");
  expect(await h.runAs(bob, ["join", String(v.url)])).toBe(EXIT_OK);
  h.out.take();
  for (const verb of ["pause", "resume"]) {
    expect(await h.runAs(bob, ["project", verb, "shop"])).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("Project owners and admins set the project's settings.");
  }
});

test("an unknown project fails as a lookup failure", async () => {
  const h = await shop();
  for (const verb of ["pause", "resume"]) {
    const code = await h.run(["--json", "project", verb, "ghost"]);
    expect(code).not.toBe(EXIT_OK);
    expect(h.err.take()).toContain("not_found");
  }
});
