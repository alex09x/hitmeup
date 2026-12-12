/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The claims of one question, one after another: each claim (the question and
// its fence) takes the carry-over the claim before it left, a reply cut
// mid-write is never sent as a whole one, and a claim the server says is gone
// at its end keeps its reply for the next claim of the question.

import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { coordinatePass } from "../src/runner-coordinate.ts";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { readResume } from "../src/saved-work.ts";
import {
  endsOf,
  killAll,
  machine,
  program,
  salvageOf,
  starts,
  until,
  type Worker,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

type M = ReturnType<typeof machine>;

/** The claim answer of coordinator job M1 with `fence` and the lease `lease_ms`. */
const claim = (fence: number, lease_ms = 600_000) => ({
  job: { link: "L", ask: "A", message: "M1", fence, lease_ms },
  question: { text: "Which API?", author: "planner", author_project: "other" },
  ticket: { name: "web#1", title: "API", text: "x", criteria: [] },
  request: { code: "web", title: "Site", text: "a site" },
  thread: [],
});

const REPLY = "v2 it is.";

/** One pass of the Coordinator `w` that takes a job, as its worker runs it. */
const take = async (m: M, w: Worker) => {
  const out = await w.as(() => coordinatePass(w.r));
  w.close();
  return out;
};

/** The replies the server got, in order: [fence, reply or failed]. */
const sent = (m: M) => endsOf(m).map(([, b]) => [b.fence, b.reply ?? b.failed]);

test("each claim of a question takes the carry-over the claim before it left: the work added under fence 2 reaches fence 3", async () => {
  const m = machine();
  const held = join(m.dir, "held");
  // Short leases: the claim is renewed every second, and refused once the agent holds.
  m.gone = () => (existsSync(held) ? "address.not_found" : undefined);
  m.claims.push(claim(1, 3000));
  program(m, "first", `echo one > ../notes.md\ntouch '${held}'\nsleep 300`);
  expect(await take(m, worker(m))).toBe(true);
  rmSync(held);
  // Fence 2 goes on from fence 1's folder, adds to it, and is lost in its turn.
  m.claims.push(claim(2, 3000));
  program(m, "second", `echo two >> ../notes.md\ntouch '${held}'\nsleep 300`);
  expect(await take(m, worker(m))).toBe(true);
  expect(endsOf(m)).toEqual([]);
  // Fence 3 finds what fence 2 left, not the folder fence 2 had taken.
  m.gone = () => undefined;
  m.claims.push(claim(3));
  program(m, "third", 'cat ../notes.md > "$HMU_COORDINATE_REPLY"');
  expect(await take(m, worker(m))).toBe(true);
  expect(starts(m)).toEqual(["first", "second", "third"]);
  expect(sent(m)).toEqual([[3, "one\ntwo"]]);
});

test("a preserved coordinator job whose reply was cut mid-write runs its Coordinator again instead of sending the fragment", async () => {
  const m = machine();
  m.claims.push(claim(1));
  program(m, "first", `printf 'v2 it' > "$HMU_COORDINATE_REPLY"\ntouch '${m.dir}/held'\nsleep 300`);
  const w = worker(m);
  const done = take(m, w);
  await until(() => existsSync(join(m.dir, "held")));
  w.stop.preserve();
  expect(await done).toBe(true);
  expect(endsOf(m)).toEqual([]);
  program(m, "second", `echo '${REPLY}' > "$HMU_COORDINATE_REPLY"`);
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect(sent(m)).toEqual([[1, REPLY]]);
});

test("a coordinator job the server says is gone at its end keeps its reply as a carry-over; the next claim delivers it without running the Coordinator again", async () => {
  const m = machine();
  m.endGone = (body) => (body.fence === 1 ? "address.not_found" : undefined);
  m.claims.push(claim(1));
  program(m, "first", `echo '${REPLY}' > "$HMU_COORDINATE_REPLY"`);
  expect(await take(m, worker(m))).toBe(true);
  // The end was refused as gone once, and not sent again; the folder is kept with its whole reply.
  expect(sent(m)).toEqual([[1, REPLY]]);
  const entry = carryOverFor(salvageOf(m), "coordinate", "M1");
  const read = readResume(join(entry?.dir as string, FOLDER));
  expect(read.kind === "readable" && read.record.agent_complete).toBe(true);
  m.claims.push(claim(2));
  program(m, "second", "exit 9");
  expect(await take(m, worker(m))).toBe(true);
  expect(starts(m)).toEqual(["first"]);
  expect(sent(m)).toEqual([
    [1, REPLY],
    [2, REPLY],
  ]);
});
