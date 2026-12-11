/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run whose earlier result cannot be fetched sends its Ticket to the lead after that one
// failure; any other failure still counts towards MAX_FAILED and is retried.

import { expect, test } from "bun:test";
import { leadNow } from "@hitmeup/proto";
import { MAX_FAILED } from "../src/project/work-run-end.ts";
import { resubmitWorld, type World } from "./resubmit-support.ts";

const open = (w: World) =>
  w.sql(
    (c) =>
      c
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM work_dispatch WHERE ticket_id='T1' AND state='open'",
        )
        .get()?.n,
  );

const gone = leadNow("the result ref refs/x (commit abc12345) is not in the repository.");

test("one unfetchable earlier result puts the Ticket in Ready, waiting for the lead", () => {
  const w = resubmitWorld();
  const run = w.claim("build", w.builder);
  w.end(run, w.builder, { kind: "failed", why: gone });
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["ready", "lead"]);
  expect(t.note).toContain("is not in the repository");
  expect(JSON.parse(w.run(run.id).outcome ?? "{}")).toEqual({
    ticket_state: "ready",
    waits: "lead",
  });
});

test("after one such failure no second Run is started", () => {
  const w = resubmitWorld();
  w.end(w.claim("build", w.builder), w.builder, { kind: "failed", why: gone });
  expect(open(w)).toBe(0);
});

test("another failure counts towards MAX_FAILED", () => {
  const w = resubmitWorld();
  w.end(w.claim("build", w.builder), w.builder, { kind: "failed", why: "a check failed" });
  expect(w.ticket().failed_runs).toBe(1);
  expect(w.ticket().failed_runs).toBeLessThan(MAX_FAILED);
});

test("another failure is retried: the Ticket is Ready and a Run is offered", () => {
  const w = resubmitWorld();
  w.end(w.claim("build", w.builder), w.builder, { kind: "failed", why: "a check failed" });
  const t = w.ticket();
  expect([t.state, t.waits]).toEqual(["ready", null]);
  expect(open(w)).toBe(1);
});
