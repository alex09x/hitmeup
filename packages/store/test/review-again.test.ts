/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, test } from "bun:test";
import { workReviewAgain } from "../src/project/work-ticket-review.ts";
import { lineIn } from "./board-support.ts";
import { resubmitWorld } from "./resubmit-support.ts";

test("review again refuses invalid state, candidate and outstanding work without changes", () => {
  const w = resubmitWorld();
  const build = w.built();
  const retry = () => {
    const t = w.ticket();
    return workReviewAgain(
      w.db,
      t.id,
      t.rev,
      w.b.by(9000),
      lineIn(t.chat_id, "retry", t.thread_id, 9000),
    );
  };
  const snapshot = () =>
    w.sql((c) => ({
      ticket: c.query("SELECT * FROM work_tickets WHERE id='T1'").get(),
      dispatch: c.query("SELECT * FROM work_dispatch WHERE ticket_id='T1' ORDER BY id").all(),
    }));
  const refused = () => {
    const before = snapshot();
    expect(retry).toThrow();
    expect(snapshot()).toEqual(before);
  };
  refused(); // open review dispatch
  const run = w.claim("review", w.reviewer, build.id);
  w.sql((c) => c.run("UPDATE work_dispatch SET state='retired' WHERE ticket_id='T1'"));
  refused(); // active review
  w.sql((c) => {
    c.run("UPDATE work_runs SET state='retired' WHERE id=?1", [run.id]);
    c.run("UPDATE work_dispatch SET state='retired' WHERE ticket_id='T1'");
    c.run("UPDATE work_tickets SET state='ready' WHERE id='T1'");
  });
  refused();
  w.sql((c) =>
    c.run(
      "UPDATE work_tickets SET state='review', candidate_id=NULL, fix_source_id=?1 WHERE id='T1'",
      [build.id],
    ),
  );
  refused();
  w.sql((c) =>
    c.run("UPDATE work_tickets SET candidate_id=?1, criteria_rev=criteria_rev+1 WHERE id='T1'", [
      build.id,
    ]),
  );
  refused();
});
