/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Planning Runs whose claim is lost at the edges of a handover, a preserve or
// a fresh start: a resumed Run handed over again is adopted, not checked
// against its old manifest; a fresh shape Run keeps its folder until the server
// took its end, and keeps it as a carry-over when its claim is lost mid-run or
// at its end; the server's gone answer to the last renewal of a released agent
// stops it and keeps its folder, while no answer leaves the handover alone; an
// adopted coordinator job lost mid-wait keeps its question's start, so the next
// claim goes on in a copy of its folder; and a file the shape agent deleted in
// its copy of the repository is named in the carried work.

import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { coordinatePass } from "../src/runner-coordinate.ts";
import { RECORD_FILE } from "../src/runner-handover.ts";
import { questionOf } from "../src/runner-plan-layout.ts";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE, readResume } from "../src/saved-work.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  alive,
  endsOf,
  folderOf,
  gated,
  go,
  handOverAt,
  keptOf,
  killAll,
  type Machine,
  machine,
  program,
  recordIn,
  said,
  salvageOf,
  starts,
  takeAndPreserve,
  until,
  type Worker,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

/** A shape hand-off of Run `id` for the Request R1. */
const shapeH = (id: string) => ({
  ...handoffOf(id, "shape", []),
  request: { id: "R1", name: "web", code: "web", title: "Site", text: "a site" },
});

/** The sh text that writes a result asking the question the file `file` holds into `out`. */
const askFrom = (file: string, out: string) =>
  `printf '{"kind":"questions","questions":[{"text":"%s","options":["A","B"],"recommended":1}]}' "$(cat ${file})" > ${out}`;

const NOTES = "echo 'Which page, A or B?' > ../notes.md";
const PLAN = askFrom("../notes.md", '"$HMU_SHAPE_RESULT"');

/** Take shape Run `id` on worker `w` as its worker does. */
const takeShape = (w: Worker, id: string) =>
  w.as(() => w.r.take(shapeH(id), performance.now(), () => {}));

/** The saved files the resume record of the carry-over of `purpose` and `subject` lists. */
function savedFiles(m: Machine, purpose: string, subject: string): string[] {
  const entry = carryOverFor(salvageOf(m), purpose, subject);
  expect(entry).toBeDefined();
  const read = readResume(join(entry?.dir as string, FOLDER));
  expect(read.kind).toBe("readable");
  return read.kind === "readable" ? read.record.files.map((f) => f.path) : [];
}

test("a preserved shape Run resumed and then handed over again is adopted by the next worker: its earlier resume record does not send the running agent to salvage", async () => {
  const m = machine();
  program(m, "first", `${NOTES}\ntouch '${m.dir}/held'\nsleep 300`);
  const w1 = worker(m);
  expect(await takeAndPreserve(m, w1, shapeH("S1"), "held")).toBe("quit");
  w1.close();
  const folder = folderOf(m, "web", "S1");
  const scope = join(folder, "shape");
  expect(existsSync(join(folder, RESUME_FILE))).toBe(true);
  // The second worker restarts the agent in the folder, detached, and hands it over.
  const rest = [`touch '${m.dir}/held2'`, `while [ ! -f '${m.dir}/go' ]; do sleep 0.05; done`];
  program(m, "second", [...rest, PLAN].join("\n"));
  const w2 = worker(m);
  await handOverAt(
    m,
    w2,
    w2.as(() => w2.r.pass()),
    "held2",
  );
  const rec = recordIn(scope);
  expect(alive(rec.pid)).toBe(true);
  // The handover record names the agent now: the old resume record went.
  expect(existsSync(join(folder, RESUME_FILE))).toBe(false);
  expect(endsOf(m)).toEqual([]);
  program(m, "third", "exit 9");
  const w3 = worker(m);
  const pass = w3.as(() => w3.r.pass());
  await until(() => m.said.some((t) => t.includes("its agent is adopted in its folder")));
  expect(alive(rec.pid)).toBe(true);
  go(m);
  expect(await pass).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect(carryOverFor(salvageOf(m), "shape", "R1")).toBeUndefined();
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual(["/v1/projects/P1/shape-runs/S1/end"]);
  expect(JSON.stringify(ends[0]?.[1].shape)).toContain("Which page, A or B?");
});

test("a fresh shape Run whose end the server refuses as gone keeps its folder with the plan as a carry-over; the next shape Run of the Request delivers that plan", async () => {
  const m = machine();
  let ends = 0;
  m.endGone = () => (ends++ === 0 ? "work.run_gone" : undefined);
  program(m, "first", `${NOTES}\n${PLAN}`);
  const w1 = worker(m);
  expect(await takeShape(w1, "S1")).toBe("ran");
  w1.close();
  expect(keptOf(m)).toBeUndefined();
  expect(savedFiles(m, "shape", "R1")).toContain("shape/notes.md");
  // The next shape Run of the Request: the same start, the plan is whole, no agent runs.
  program(m, "second", "exit 9");
  const w2 = worker(m);
  expect(await takeShape(w2, "S2")).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first"]);
  const sent = endsOf(m);
  expect(sent.map(([p]) => p)).toEqual([
    "/v1/projects/P1/shape-runs/S1/end",
    "/v1/projects/P1/shape-runs/S2/end",
  ]);
  expect(JSON.stringify(sent[1]?.[1].shape)).toContain("Which page, A or B?");
});

test("a fresh shape Run, and one working on the carry-over it took, whose claim is lost mid-run stop their agent, send no end and keep what it wrote for the next Run of the Request", async () => {
  const m = machine();
  // The claim is lost once the agent holds, its notes written.
  let marker = "held";
  m.gone = () => (existsSync(join(m.dir, marker)) ? "work.run_gone" : undefined);
  program(m, "first", `${NOTES}\ntouch '${m.dir}/held'\nsleep 300`);
  const w1 = worker(m);
  expect(await takeShape(w1, "S1")).toBe("ran");
  w1.close();
  expect(endsOf(m)).toEqual([]);
  expect(keptOf(m)).toBeUndefined();
  expect(savedFiles(m, "shape", "R1")).toContain("shape/notes.md");
  // The next Run takes it, adds its own notes, and loses its claim as well.
  marker = "held2";
  const second = `echo 'Also the footer.' > ../more.md\ntouch '${m.dir}/held2'\nsleep 300`;
  program(m, "second", second);
  const w2 = worker(m);
  expect(await takeShape(w2, "S2")).toBe("ran");
  w2.close();
  expect(said(m, "second-prompt")).toContain("# Continue the earlier work");
  expect(endsOf(m)).toEqual([]);
  const files = savedFiles(m, "shape", "R1");
  expect(files).toContain("shape/notes.md");
  expect(files).toContain("shape/more.md");
  // The third Run delivers from both.
  m.gone = () => undefined;
  program(m, "third", askFrom("../more.md", '"$HMU_SHAPE_RESULT"'));
  const w3 = worker(m);
  expect(await takeShape(w3, "S3")).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "second", "third"]);
  const prompt = said(m, "third-prompt") ?? "";
  expect(prompt).toContain("shape/notes.md");
  expect(prompt).toContain("shape/more.md");
  const sent = endsOf(m);
  expect(sent.map(([p]) => p)).toEqual(["/v1/projects/P1/shape-runs/S3/end"]);
  expect(JSON.stringify(sent[0]?.[1].shape)).toContain("Also the footer.");
});

test("the server's gone answer to the last renewal of a released shape agent stops it, sends no end and keeps its folder; no answer leaves the handover for the next worker", async () => {
  const m = machine();
  program(m, "first", gated(m, NOTES, PLAN));
  const w1 = worker(m);
  const done = takeShape(w1, "S1");
  await until(() => existsSync(join(m.dir, "held")));
  const rec = recordIn(join(folderOf(m, "web", "S1"), "shape"));
  m.gone = () => "work.run_gone";
  w1.stop.handOver();
  expect(await done).toBe("quit");
  w1.close();
  expect(m.said.some((t) => t.includes("gone as it was handed over"))).toBe(true);
  await until(() => !alive(rec.pid));
  expect(endsOf(m)).toEqual([]);
  expect(keptOf(m)).toBeUndefined();
  expect(savedFiles(m, "shape", "R1")).toContain("shape/notes.md");
  // A renewal the server gives no answer to is no lost claim: the agent runs on, the record stays.
  m.gone = () => undefined;
  const w2 = worker(m);
  program(m, "second", gated(m, "echo 'Footer?' > ../notes.md", PLAN));
  const again = takeShape(w2, "S2");
  const scope2 = join(folderOf(m, "web", "S2"), "shape");
  await until(
    () =>
      existsSync(join(m.dir, "second-prompt")) && existsSync(join(scope2, "agent", RECORD_FILE)),
  );
  const rec2 = recordIn(scope2);
  m.gone = () => "internal";
  w2.stop.handOver();
  expect(await again).toBe("quit");
  w2.close();
  expect(alive(rec2.pid)).toBe(true);
  expect(keptOf(m)?.end).toBeNull();
  expect(m.said.some((t) => t.includes("the last renewal got no answer"))).toBe(true);
});

test("a file the shape agent deleted in its copy of the repository is named in the carried work of the next shape Run", async () => {
  const m = machine();
  program(m, "first", `rm README.md\n${NOTES}\ntouch '${m.dir}/held'\nsleep 300`);
  const w1 = worker(m);
  expect(await takeAndPreserve(m, w1, shapeH("S1"), "held")).toBe("quit");
  w1.close();
  const folder = folderOf(m, "web", "S1");
  const read = readResume(folder);
  expect(read.kind === "readable" ? read.record.files : []).toContainEqual({
    path: "shape/tree/README.md",
    sha256: null,
  });
  // A changed note: the folder no longer matches, and the next Run gets a carried folder.
  writeFileSync(join(folder, "shape", "notes.md"), "Which page, B or C?\n");
  program(m, "second", "exit 9");
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  program(m, "third", askFrom("../carried/files/shape/notes.md", '"$HMU_SHAPE_RESULT"'));
  const w3 = worker(m);
  expect(await takeShape(w3, "S2")).toBe("ran");
  w3.close();
  const prompt = said(m, "third-prompt") ?? "";
  expect(prompt).toContain("# Work carried from an earlier Run");
  expect(prompt).toContain("shape/tree/README.md (deleted by the earlier agent)");
});

/** The claim answer of coordinator job M1 with `fence` and the lease `lease_ms`. */
const claim = (fence = 1, lease_ms = 600_000) => ({
  job: { link: "L", ask: "A", message: "M1", fence, lease_ms },
  question: { text: "Which API?", author: "planner", author_project: "other" },
  ticket: { name: "web#1", title: "API", text: "x", criteria: [] },
  request: { code: "web", title: "Site", text: "a site" },
  thread: [],
});

const REPLY = "v2 it is.";
const NOTE_REPLY = `echo '${REPLY}' > ../notes.md`;
const WRITE_REPLY = 'cat ../notes.md > "$HMU_COORDINATE_REPLY"';

/** One pass of the Coordinator `w` that takes a job, as its worker runs it. */
const take = (w: Worker) => w.as(() => coordinatePass(w.r));

test("an adopted coordinator job whose claim is lost while its agent is waited for keeps its question's start: the next claim goes on in a copy of its folder", async () => {
  const m = machine();
  // A short lease: the claim is renewed every second.
  m.claims.push(claim(1, 3000));
  program(m, "first", gated(m, NOTE_REPLY, WRITE_REPLY));
  const w1 = worker(m);
  expect(await handOverAt(m, w1, take(w1))).toBe(true);
  const rec = recordIn(join(folderOf(m, "ask", "M1"), "coordinate"));
  const w2 = worker(m);
  const pass = w2.as(() => w2.r.pass());
  await until(() => m.said.some((t) => t.includes("its agent is adopted in its folder")));
  m.gone = () => "address.not_found";
  expect(await pass).toBe("ran");
  w2.close();
  await until(() => !alive(rec.pid));
  expect(endsOf(m)).toEqual([]);
  const entry = carryOverFor(salvageOf(m), "coordinate", "M1");
  const read = readResume(join(entry?.dir as string, FOLDER));
  expect(read.kind === "readable" ? read.record.start_commit : null).toBe(questionOf(claim()));
  m.gone = () => undefined;
  m.claims.push(claim(2));
  program(m, "third", WRITE_REPLY);
  const w3 = worker(m);
  expect(await take(w3)).toBe(true);
  w3.close();
  expect(said(m, "third-prompt")).toContain("# Continue the earlier work");
  expect(endsOf(m).at(-1)?.[1]).toMatchObject({ message: "M1", fence: 2, reply: REPLY });
});

test("the server's gone answer to the last renewal of a released Coordinator stops it, sends no end and keeps its folder for the next claim", async () => {
  const m = machine();
  m.claims.push(claim());
  program(m, "first", gated(m, NOTE_REPLY, WRITE_REPLY));
  const w1 = worker(m);
  const done = take(w1);
  await until(() => existsSync(join(m.dir, "held")));
  const rec = recordIn(join(folderOf(m, "ask", "M1"), "coordinate"));
  m.gone = () => "address.not_found";
  w1.stop.handOver();
  expect(await done).toBe(true);
  w1.close();
  await until(() => !alive(rec.pid));
  expect(endsOf(m)).toEqual([]);
  expect(existsSync(join(m.state, "coordinate-jobs", "m1.json"))).toBe(false);
  expect(savedFiles(m, "coordinate", "M1")).toContain("coordinate/notes.md");
  m.gone = () => undefined;
  m.claims.push(claim(2));
  program(m, "second", WRITE_REPLY);
  const w2 = worker(m);
  expect(await take(w2)).toBe(true);
  w2.close();
  expect(said(m, "second-prompt")).toContain("# Continue the earlier work");
  expect(endsOf(m).at(-1)?.[1]).toMatchObject({ message: "M1", fence: 2, reply: REPLY });
});
