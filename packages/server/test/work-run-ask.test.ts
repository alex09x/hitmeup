/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run that ends with an ask (xtalk): over the Runner's end route, the
// ask is made once, the Ticket waits for it, and the Run is no failure.

import { expect, test } from "bun:test";
import { read } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post } from "./board.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { allowed, claim, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team } from "./team.ts";

const stop = (...ts: Team[]) => {
  for (const t of ts) t.srv.stop();
};

/** Project `shop` (A, Ticket site#1 Ready, a Runner `builder` that holds a Run) linked to `shopb`. */
async function started() {
  const a = await fedTeam("shop");
  const b = await fedTeam("shopb");
  await ok(accept(b, { code: await invite(a, a.alex) }));
  const profile = await ready(a);
  const [builder] = await runner(a, "builder", 1);
  const run = (await ok(claim(a, builder, "k1", allowed(profile)))).run as Json;
  return { a, b, builder, run };
}

const counters = (t: Team) =>
  read(getProjectDb(t.srv.state.projects, t.pid), (c) =>
    c
      .query<{ failed_runs: number; fix_round: number; state: string }, []>(
        "SELECT failed_runs, fix_round, state FROM work_tickets",
      )
      .get(),
  );

test("a Run ends with an ask: the Ticket waits for it and nothing counts as a failure", async () => {
  const { a, b, builder, run } = await started();
  const id = String(run.id);
  const before = counters(a);
  const ask = { project: b.pid, title: "Need an API", text: "Add /v1/x please." };
  const body = { fence: run.fence, key: "e1", ask };
  const done = await ok(post(a, builder, `/runs/${id}/end`, body));
  expect([done.ticket_state, done.waits]).toEqual(["backlog", null]);
  expect((done.run as Json).state).toBe("done");
  const tk = await get(a, a.alex, "/requests/site/tickets/1");
  expect(tk.state).toBe("backlog");
  const made = tk.ask as Json;
  expect(made.open).toBe(true);
  expect(made.id).toBe(id);
  // No failure and no fix round: the counters are as they were.
  expect(counters(a)).toEqual({ ...before, state: "backlog" } as typeof before);
  // The same end again answers the same, and no second ask is made.
  const again = await ok(post(a, builder, `/runs/${id}/end`, body));
  expect(again.run).toEqual(done.run);
  const asks = read(getProjectDb(a.srv.state.projects, a.pid), (c) =>
    c.query<{ n: number }, []>("SELECT count(*) AS n FROM work_asks").get(),
  );
  expect(asks?.n).toBe(1);
  stop(a, b);
});

test("an ask to a project with no link fails the Run and says so", async () => {
  const { a, b, builder, run } = await started();
  const id = String(run.id);
  const ask = { project: "nowhere", title: "Need an API", text: "Add /v1/x please." };
  const done = await ok(post(a, builder, `/runs/${id}/end`, { fence: run.fence, key: "e1", ask }));
  expect(done.ticket_state).toBe("ready");
  const ended = done.run as Json;
  expect(ended.state).toBe("failed");
  expect(String(ended.why)).toContain('"nowhere"');
  expect(String(ended.why)).toContain("no link");
  expect(counters(a)?.failed_runs).toBe(1);
  // An ask that breaks a limit of a person's ask is refused as theirs is.
  const long = { project: b.pid, title: "x".repeat(300), text: "y" };
  await expectError(
    await post(a, builder, `/runs/${id}/end`, { fence: run.fence, key: "e2", ask: long }),
    400,
    "request.invalid",
  );
  stop(a, b);
});
