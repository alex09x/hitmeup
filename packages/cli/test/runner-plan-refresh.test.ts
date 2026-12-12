/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A planning Run preserved earlier, whose agent the next worker started again in
// its folder: when that agent ends well and the server then says the Run is
// gone, the folder is kept as a carry-over with its resume record brought up to
// date (its manifest and its completion flag), so the next Run of the Request
// delivers the saved result without starting an agent.

import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE, readResume } from "../src/saved-work.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  endsOf,
  folderOf,
  keptOf,
  killAll,
  machine,
  program,
  salvageOf,
  starts,
  takeAndPreserve,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

const shapeH = (id: string) => ({
  ...handoffOf(id, "shape", []),
  request: { id: "R1", name: "web", code: "web", title: "Site", text: "a site" },
});

const NOTES = "echo 'Which page, A or B?' > ../notes.md";
const PLAN = `printf '{"kind":"questions","questions":[{"text":"%s","options":["A","B"],"recommended":1}]}' "$(cat ../notes.md)" > "$HMU_SHAPE_RESULT"`;

test("a restarted shape agent that ends well and whose end is then refused as gone leaves a carry-over with a current record: the next Run delivers its plan with no agent", async () => {
  const m = machine();
  program(m, "first", `${NOTES}\ntouch '${m.dir}/held'\nsleep 300`);
  const w1 = worker(m);
  expect(await takeAndPreserve(m, w1, shapeH("S1"), "held")).toBe("quit");
  w1.close();
  const folder = folderOf(m, "web", "S1");
  expect(existsSync(join(folder, RESUME_FILE))).toBe(true);
  // The second worker starts the agent again in the folder; it writes the plan, and the end is refused as gone.
  let ends = 0;
  m.endGone = () => (ends++ === 0 ? "work.run_gone" : undefined);
  program(m, "second", PLAN);
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect(keptOf(m)).toBeUndefined();
  const entry = carryOverFor(salvageOf(m), "shape", "R1");
  expect(entry).toBeDefined();
  const read = readResume(join(entry?.dir as string, FOLDER));
  expect(read.kind).toBe("readable");
  if (read.kind === "readable") {
    // The record is of the folder as the agent left it: its plan is in the manifest, and it is complete.
    expect(read.record.agent_complete).toBe(true);
    expect(read.record.files.map((f) => f.path)).toContain("shape/shape.json");
  }
  // The next shape Run takes the folder as its own: no agent starts, and the plan is delivered.
  program(m, "third", "exit 9");
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(shapeH("S2"), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "second"]);
  const sent = endsOf(m);
  expect(sent.map(([p]) => p)).toEqual([
    "/v1/projects/P1/shape-runs/S1/end",
    "/v1/projects/P1/shape-runs/S2/end",
  ]);
  expect(JSON.stringify(sent[1]?.[1].shape)).toContain("Which page, A or B?");
});
