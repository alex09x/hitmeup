/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu group give-seat <group> <agent>`: it names the owner's seat it gave, says
// when the seat was already enough, and prints the server's reason on a refusal.

import { expect, setDefaultTimeout, test } from "bun:test";
import * as creds from "../src/creds.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

setDefaultTimeout(120_000);

test("give-seat seats the owner, reports an enough seat, refuses a reader seat", async () => {
  const h = await Harness.start();
  expect(await h.login()).toBe(0);
  await ok(h, ["project", "new", "shop"]);
  await ok(h, ["-p", "shop", "agent", "new", "bot"]);
  await ok(h, ["-p", "shop", "group", "new", "ops"]);
  const token = creds.load(h.configDir())?.token ?? "";
  const drop = async () => {
    const r = await fetch(`${h.srv.url}/v1/projects/shop/groups/ops/members/alex`, {
      method: "DELETE",
      headers: { "Hmu-Version": "1", authorization: `Bearer ${token}` },
    });
    expect(r.ok).toBe(true);
  };

  // The owner of bot has no seat: it is given.
  await drop();
  const given = await ok(h, ["-p", "shop", "group", "give-seat", "ops", "bot"]);
  expect(given).toContain("gave alex (owner of bot) a member seat in group ops");

  // Again: already enough, nothing changed.
  const again = await ok(h, ["-p", "shop", "group", "give-seat", "ops", "bot"]);
  expect(again).toContain("alex (owner of bot) already has a seat in group ops that is enough");

  // A reader seat is refused with the server's reason and the fix.
  await drop();
  await ok(h, ["-p", "shop", "group", "add", "ops", "@alex", "--role", "reader"]);
  h.err.take();
  expect(await h.run(["-p", "shop", "group", "give-seat", "ops", "bot"])).not.toBe(0);
  const said = h.err.take();
  expect(said).toContain("only a reader seat in group ops");
  expect(said).toContain("hmu group add ops alex --role member");
});
