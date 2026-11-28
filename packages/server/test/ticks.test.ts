/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One pass of the background sweep (hitmeup-server app_ticks.rs
// sweep_once): each piece of work it runs is done by one pass.

import { expect, test } from "bun:test";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { getProjectDb } from "../src/projects.ts";
import { sweepOnce } from "../src/ticks.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

test("one sweep revokes unused devices, expires messages and closes collections", async () => {
  const t = await team();
  // A device that got a token and never used it.
  const idle = t.srv.cliToken(t.accounts[2] ?? "");
  const short = await t.sent(t.alex, { chat: "#ops", body: "short", ttl: "30m" });
  const asked = await t.sent(t.alex, { chat: "#ops", body: "@bob green?", collect: "5m" });
  t.srv.clock.advance(31 * 60_000);
  sweepOnce(t.srv.state);
  // The device is gone, the ttl message is cleaned up, the collection closed with its digest.
  await expectError(await t.get(idle, "/v1/me"), 401, "auth.invalid");
  const m = message(getProjectDb(t.srv.state.projects, t.pid), String((short.message as Json).id));
  expect(m?.body).toBeNull();
  const col = await ok(
    t.get(t.alex, `/v1/projects/shop/collections/${String((asked.message as Json).id)}`),
  );
  expect(col.closed_at).not.toBeNull();
  expect((await t.inbox(t.alex, "")).some((d) => d.reason === "digest")).toBe(true);
});
