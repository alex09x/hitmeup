/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu worker adopt` on a group where the person has only a reader seat: the
// command fails and says who, which group and the command that fixes it; with
// the seat raised, the same command succeeds.

import { expect, setDefaultTimeout, test } from "bun:test";
import * as creds from "../src/creds.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { setup } from "./worker-team-support.ts";

setDefaultTimeout(120_000);

const ADOPT = ["worker", "adopt", "shop", "--repo", "web", "--template", "web", "--group", "dev"];

test("adopt with a reader seat is refused with the reason and the fix command", async () => {
  const h = await Harness.start();
  await setup(h);
  const token = creds.load(h.configDir())?.token ?? "";
  const r = await fetch(`${h.srv.url}/v1/projects/shop/groups/dev/members/alex`, {
    method: "DELETE",
    headers: { "Hmu-Version": "1", authorization: `Bearer ${token}` },
  });
  expect(r.ok).toBe(true);
  await ok(h, ["-p", "shop", "group", "add", "dev", "@alex", "--role", "reader"]);
  expect(await h.run(ADOPT)).not.toBe(0);
  const said = h.err.take();
  expect(said).toContain("alex has only a reader seat in group dev");
  expect(said).toContain("hmu group add dev alex --role member");
  // Raised as it says, the same command succeeds.
  await ok(h, ["-p", "shop", "group", "add", "dev", "@alex", "--role", "member"]);
  await ok(h, ADOPT);
});
