/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A shape Run handed over, preserved, lost and carried over between workers:
// the worker hands its running agent over, the new worker adopts that agent or
// starts one again in the same folder with the continue prompt, sends the plan
// with the kept end key, and keeps the folder of a Run the server says is gone
// (or whose record it cannot read) as a carry-over that the next shape Run of
// the Request takes. What the agent writes in its copy of the repository is
// saved work too.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CARRIED, CARRIED_FILES } from "../src/carry-over.ts";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE, readResume } from "../src/saved-work.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  acpProgram,
  alive,
  endsOf,
  folderOf,
  gated,
  go,
  keptOf,
  killAll,
  machine,
  program,
  recordIn,
  said,
  salvageOf,
  starts,
  takeAndHandOver,
  takeAndPreserve,
  until,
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

/** Preserve shape Run S1 on a first worker whose agent ran `body` and made `held`. */
async function preserved(m: ReturnType<typeof machine>, body: string) {
  program(m, "first", body);
  const w = worker(m);
  expect(await takeAndPreserve(m, w, shapeH("S1"), "held")).toBe("quit");
  w.close();
  const k = keptOf(m);
  expect(k?.end).toBeNull();
  const folder = folderOf(m, "web", "S1");
  expect(existsSync(join(folder, RESUME_FILE))).toBe(true);
  return { k, folder, scope: join(folder, "shape") };
}

const NOTES = "echo 'Which page, A or B?' > ../notes.md";

/** Hand over shape Run S1 of a first worker whose agent wrote its notes and waits for `go`, then writes its plan. */
async function handedOver(m: ReturnType<typeof machine>) {
  program(m, "first", gated(m, NOTES, askFrom("../notes.md", '"$HMU_SHAPE_RESULT"')));
  expect(await takeAndHandOver(m, worker(m), shapeH("S1"))).toBe("quit");
  const k = keptOf(m);
  const folder = folderOf(m, "web", "S1");
  const scope = join(folder, "shape");
  return { k, folder, scope, rec: recordIn(scope) };
}

test("c1, c2, c3: a shape Run whose worker released its agent mid-run is finished by the next worker: the plan that agent wrote, no new start, the kept end key", async () => {
  const m = machine();
  const { k, folder, rec } = await handedOver(m);
  // The first worker let its agent go: it runs on, the Run has no end and no resume record.
  expect(alive(rec.pid)).toBe(true);
  expect(k?.end).toBeNull();
  expect(rec.run).toBe("S1");
  expect(existsSync(join(folder, RESUME_FILE))).toBe(false);
  expect(endsOf(m)).toEqual([]);
  // It renewed the claim just before it let the agent go.
  expect(m.calls.filter((c) => c.path.endsWith("/shape-runs/S1/renew")).length).toBeGreaterThan(0);
  program(m, "second", "exit 9");
  const w = worker(m);
  const pass = w.as(() => w.r.pass());
  // The plan is written by the agent the first worker started, only now.
  await until(() => m.said.some((t) => t.includes("its agent is adopted in its folder")));
  expect(alive(rec.pid)).toBe(true);
  go(m);
  expect(await pass).toBe("ran");
  w.close();
  // c2: that agent was adopted: no program started again.
  expect(starts(m)).toEqual(["first"]);
  // c1, c3: its plan is sent, with the kept end key.
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual(["/v1/projects/P1/shape-runs/S1/end"]);
  const body = ends[0]?.[1] as Record<string, unknown>;
  expect(JSON.stringify(body.shape)).toContain("Which page, A or B?");
  expect(body.key).toBe(k?.end_key);
  expect(keptOf(m)).toBeUndefined();
});

test("c4, c5: a preserved shape Run (ACP agent) goes on in its folder with the continue prompt and delivers what was written before", async () => {
  const m = machine({ acp: true });
  acpProgram(m, "first", `echo 'Which page, A or B?' > ../notes.md\ntouch '${m.dir}/held'`, true);
  const w1 = worker(m);
  expect(await takeAndPreserve(m, w1, shapeH("S1"), "held")).toBe("quit");
  w1.close();
  const k = keptOf(m);
  const scope = join(folderOf(m, "web", "S1"), "shape");
  acpProgram(m, "second", askFrom("../notes.md", '"$HMU_SHAPE_RESULT"'));
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first", "second"]);
  // The same folder: the session of the second agent is the first one's.
  const session = (tag: string) =>
    JSON.parse(readFileSync(join(m.dir, `${tag}-acp.jsonl`), "utf8").split("\n")[0] as string);
  expect(session("second").cwd).toBe(join(scope, "tree"));
  expect(session("second").cwd).toBe(session("first").cwd);
  const prompt = said(m, "second-prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain(join(scope, "shape.json"));
  expect(prompt).toContain("shape/notes.md");
  const ends = endsOf(m);
  expect(ends).toHaveLength(1);
  expect(JSON.stringify(ends[0]?.[1].shape)).toContain("Which page, A or B?");
  expect(ends[0]?.[1].key).toBe(k?.end_key);
});

test("c6, c7, c8: a handed-over shape Run the server says is gone at its adoption stops its agent, sends no end, and the next shape Run of the Request continues from its folder", async () => {
  const m = machine();
  const { rec } = await handedOver(m);
  // The renewal of the adoption is the first the new worker sends: the server says the Run is gone.
  m.gone = () => "work.run_gone";
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  await until(() => !alive(rec.pid));
  expect(endsOf(m)).toEqual([]);
  expect(keptOf(m)).toBeUndefined();
  const entry = carryOverFor(salvageOf(m), "shape", "R1");
  expect(entry).toBeDefined();
  // What the stopped agent wrote was listed before the folder moved: the next Run can trust it.
  const read = readResume(join(entry?.dir as string, FOLDER));
  expect(read.kind).toBe("readable");
  if (read.kind === "readable")
    expect(read.record.files.map((f) => f.path)).toContain("shape/notes.md");
  // The next shape Run of the Request takes the folder and finds the saved file.
  m.gone = () => undefined;
  program(m, "third", askFrom("../notes.md", '"$HMU_SHAPE_RESULT"'));
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(shapeH("S2"), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "third"]);
  expect((said(m, "third-cwd") ?? "").trim()).toBe(join(folderOf(m, "web", "S2"), "shape", "tree"));
  expect(said(m, "third-prompt")).toContain("# Continue the earlier work");
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual(["/v1/projects/P1/shape-runs/S2/end"]);
  expect(JSON.stringify(ends[0]?.[1].shape)).toContain("Which page, A or B?");
});

test("a file the shape agent writes in its copy of the repository is saved work: a change to it is found, and the next Run gets it carried without the rest of the copy", async () => {
  const m = machine();
  const { folder } = await preserved(
    m,
    `echo '<p>A</p>' > index.html\n${NOTES}\ntouch '${m.dir}/held'\nsleep 300`,
  );
  const read = readResume(folder);
  const listed = read.kind === "readable" ? read.record.files.map((f) => f.path) : [];
  // Of the copy, only what the agent wrote is listed.
  expect(listed.filter((p) => p.startsWith("shape/tree/"))).toEqual(["shape/tree/index.html"]);
  expect(listed).toContain("shape/notes.md");
  writeFileSync(join(folder, "shape", "tree", "index.html"), "<p>changed</p>\n");
  program(m, "second", "exit 9");
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first"]);
  const failed = String(endsOf(m)[0]?.[1].failed);
  expect(failed).toContain("its folder does not match its manifest");
  expect(failed).toContain("shape/tree/index.html");
  // The next shape Run gets the written file carried, and none of the copy it did not write.
  const files = join("..", CARRIED, CARRIED_FILES);
  program(
    m,
    "third",
    [
      `(cd ${files}/shape/tree && find . -type f | sort) > '${m.dir}/carried-tree'`,
      `cat ${files}/shape/tree/index.html > '${m.dir}/carried-index'`,
      askFrom(`${files}/shape/notes.md`, '"$HMU_SHAPE_RESULT"'),
    ].join("\n"),
  );
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(shapeH("S2"), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(said(m, "carried-tree")).toBe("./index.html\n");
  expect(said(m, "carried-index")).toBe("<p>changed</p>\n");
  expect(JSON.stringify(endsOf(m).at(-1)?.[1].shape)).toContain("Which page, A or B?");
});

test("c9: a shape Run whose resume record cannot be read moves to the salvage folder; the next shape Run gets its files carried", async () => {
  const m = machine();
  const { folder } = await preserved(
    m,
    `echo 'Which page, A or B?' > ../notes.md\ntouch '${m.dir}/held'\nsleep 300`,
  );
  writeFileSync(join(folder, RESUME_FILE), "{not json");
  program(m, "second", "exit 9");
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first"]);
  const [end] = endsOf(m);
  expect(end?.[0]).toBe("/v1/projects/P1/shape-runs/S1/end");
  const failed = String(end?.[1].failed);
  expect(failed).toContain("its resume record is unreadable");
  const entry = carryOverFor(salvageOf(m), "shape", "R1");
  expect(entry).toBeDefined();
  expect(failed).toContain(entry?.dir as string);
  expect(existsSync(folder)).toBe(false);
  // The next shape Run of the Request: a fresh folder, the saved files carried into it.
  const carried = join("..", CARRIED, CARRIED_FILES, "shape", "notes.md");
  program(m, "third", askFrom(carried, '"$HMU_SHAPE_RESULT"'));
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(shapeH("S2"), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(said(m, "third-prompt")).toContain("# Work carried from an earlier Run");
  const ends = endsOf(m);
  expect(ends.map(([p]) => p).at(-1)).toBe("/v1/projects/P1/shape-runs/S2/end");
  expect(JSON.stringify(ends.at(-1)?.[1].shape)).toContain("Which page, A or B?");
});
