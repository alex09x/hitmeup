/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board marks a group in merging for more than one hour as stuck (clock
// of the server, so the test sets the time), and carries per group the time
// it entered merging, the refusal count and the last refusal reason.

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get } from "./board.ts";
import { ready } from "./runs.ts";
import { call, ok, type Team, team } from "./team.ts";

const MIN = 60 * 1000;

type Card = Record<string, unknown>;

const cards = async (t: Team) =>
  ((await get(t, t.alex, "/board")) as { request_groups: Card[] }).request_groups;

test("stuck is false at 59 minutes and true at 61 in merging, false in other states; refusals are listed", async () => {
  const t = await team();
  await ready(t);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const since = t.srv.clock.nowMs();
  write(db, (c) => {
    c.run("UPDATE request_groups SET state='merging' WHERE code='g1'");
    c.run(
      "UPDATE request_groups SET merging_since=?1, refusals_total=2, refusal_reason='behind' WHERE code='g1'",
      [since],
    );
  });
  t.srv.clock.advance(59 * MIN);
  expect((await cards(t))[0]).toMatchObject({
    code: "g1",
    stuck: false,
    merging_since: since,
    refusals_total: 2,
    refusal_reason: "behind",
  });
  t.srv.clock.advance(2 * MIN);
  expect((await cards(t))[0]).toMatchObject({ stuck: true, refusals_total: 2 });
  // Any other state is not stuck, however old the group is.
  write(db, (c) => c.run("UPDATE request_groups SET state='full_test' WHERE code='g1'"));
  expect((await cards(t))[0]).toMatchObject({ stuck: false, merging_since: null });
});
