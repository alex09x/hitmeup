/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A plan review Run and a question review Run handed over, preserved, lost and
// carried over between workers: the result the reviewer wrote is sent with the
// kept end key, a preserved review goes on in its own folder, the folder of a
// review the server says is gone is kept for the next review of the same
// purpose and Request, and a folder that no longer matches its manifest is
// moved untouched to the salvage folder while the Run ends failed naming it.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE } from "../src/saved-work.ts";
import {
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

type M = ReturnType<typeof machine>;
type Json = Record<string, unknown>;

const RUN = "01HPLANREVIEWRUNPLANREVIEW";
const NEXT = "01HPLANREVIEWNEXTPLANREVIE";
const NOTE = "The plan misses the team photo.";

/** The two review purposes of a Request: their hand-off, scope, carry-over purpose, result and end field. */
interface Kind {
  handoff: (id: string) => Json;
  scope: string;
  purpose: string;
  /** The sh text that writes a result from the note in file `file`. */
  write: (file: string) => string;
  /** The end field that carries the result, and the result the note gives. */
  field: string;
  result: unknown;
}

const run = (id: string, more: Json = {}) => ({
  id,
  fence: 4,
  purpose: "plan_review",
  round: 1,
  spec_rev: 2,
  lease_ms: 600_000,
  lease_remaining_ms: 590_000,
  ...more,
});

const request = {
  name: "web#7",
  code: "web#7",
  title: "Add a team page",
  text: "Add a page that lists the team members of Acme.",
  spec: "A team page at /team that lists each member.",
};

const plan = [
  {
    title: "Write the team page",
    text: "Add the page",
    criteria: ["The page /team lists the members by name."],
    profile: "web",
    blocked_by: [],
  },
];

const PLAN: Kind = {
  handoff: (id) => ({
    run: run(id),
    request,
    shape: { round: 1, questions: null, answers: [], plan },
    decisions: [],
  }),
  scope: "plan-review",
  purpose: "plan_review",
  write: (file) =>
    `printf '{"kind":"return","remarks":"%s"}' "$(cat ${file})" > "$HMU_PLAN_REVIEW_RESULT"`,
  field: "review",
  result: { kind: "return", remarks: NOTE },
};

const QUESTIONS: Kind = {
  handoff: (id) => ({
    run: run(id, { input: "questions", spec_rev: 0 }),
    request,
    shape: {
      round: 1,
      questions: [{ text: "Which page?", options: ["A", "B"], recommended: 1 }],
      answers: null,
    },
    decisions: [],
  }),
  scope: "question-review",
  purpose: "question_review",
  write: (file) =>
    `printf '{"answers":[{"question":1,"kind":"answer","option":1,"why":"%s"}]}' "$(cat ${file})" > "$HMU_PLAN_REVIEW_RESULT"`,
  field: "question_review",
  result: { answers: [{ question: 1, kind: "answer", option: 1, why: NOTE }] },
};

const endOf = (id: string) => `/v1/projects/P1/plan-reviews/${id}/end`;
const NOTES = `echo '${NOTE}' > notes.md`;

/** The one end the server got: on Run `id`, with the result the note gives, under `key`. */
function deliveredOnce(m: M, kind: Kind, id: string, key?: string) {
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(id)]);
  expect(ends[0]?.[1][kind.field]).toEqual(kind.result);
  if (key !== undefined) expect(ends[0]?.[1].key).toBe(key);
}

/** Hand over review Run `RUN` of `kind` once its reviewer did `notes` and waits for `go`; then it runs `rest`. */
async function handedOver(m: M, kind: Kind, notes: string, rest: string) {
  program(m, "first", gated(m, notes, rest));
  expect(await takeAndHandOver(m, worker(m), kind.handoff(RUN))).toBe("quit");
  const scope = join(folderOf(m, "", RUN), kind.scope);
  return { k: keptOf(m), scope, rec: recordIn(scope) };
}

/** The next worker adopts the handed-over reviewer, lets it end, and finishes the Run. */
async function adoptAndFinish(m: M) {
  program(m, "second", "exit 9");
  const w = worker(m);
  const pass = w.as(() => w.r.pass());
  await until(() => m.said.some((t) => t.includes("its agent is adopted in its folder")));
  go(m);
  expect(await pass).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
}

/** Preserve review Run `RUN` of `kind` on a first worker whose reviewer wrote its note. */
async function preserved(m: M, kind: Kind) {
  program(m, "first", `${NOTES}\ntouch '${m.dir}/held'\nsleep 300`);
  const w = worker(m);
  expect(await takeAndPreserve(m, w, kind.handoff(RUN), "held")).toBe("quit");
  w.close();
  const folder = folderOf(m, "", RUN);
  expect(keptOf(m)?.end).toBeNull();
  expect(existsSync(join(folder, RESUME_FILE))).toBe(true);
  expect(endsOf(m)).toEqual([]);
  return { k: keptOf(m), folder, scope: join(folder, kind.scope) };
}

/** A preserved review Run of `kind` goes on in its folder with the continue prompt and delivers its result. */
async function resumesInPlace(kind: Kind) {
  const m = machine();
  const { k, scope } = await preserved(m, kind);
  program(m, "second", kind.write("notes.md"));
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect((said(m, "second-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  expect(said(m, "second-cwd")).toBe(said(m, "first-cwd") ?? "");
  const prompt = said(m, "second-prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain(join(scope, "tree", "notes.md"));
  deliveredOnce(m, kind, RUN, k?.end_key);
}

/**
 * A review Run of `kind` the server says is gone stops its reviewer and sends
 * no end; its folder is a carry-over that the next review Run of the same
 * purpose and Request continues from in a copy of it.
 */
async function goneThenCarried(kind: Kind) {
  const m = machine();
  program(m, "first", `${NOTES}\necho $$ > '${m.dir}/pid'\ntouch '${m.dir}/held'\nsleep 300`);
  m.gone = () => (existsSync(join(m.dir, "held")) ? "work.run_gone" : undefined);
  const w = worker(m);
  expect(await w.as(() => w.r.take(kind.handoff(RUN), performance.now(), () => {}))).toBe("ran");
  w.close();
  await until(() => !alive(Number(said(m, "pid"))));
  expect(endsOf(m)).toEqual([]);
  expect(keptOf(m)).toBeUndefined();
  const entry = carryOverFor(salvageOf(m), kind.purpose, "web#7");
  expect(entry).toBeDefined();
  const saved = join(entry?.dir as string, FOLDER, kind.scope, "tree", "notes.md");
  expect(readFileSync(saved, "utf8")).toBe(`${NOTE}\n`);
  // The next review Run of the same purpose and Request takes it.
  m.gone = () => undefined;
  program(m, "third", kind.write("notes.md"));
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(kind.handoff(NEXT), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "third"]);
  const scope = join(folderOf(m, "", NEXT), kind.scope);
  expect((said(m, "third-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  expect(said(m, "third-prompt")).toContain("# Continue the earlier work");
  deliveredOnce(m, kind, NEXT);
  // Taken once: no other Run of the Request gets it again.
  expect(carryOverFor(salvageOf(m), kind.purpose, "web#7")).toBeUndefined();
}

test("c11: a plan review handed over mid-agent is finished by the next worker, which reads the decision file written before the handover", async () => {
  const m = machine();
  // The decision is written before the handover; after it the reviewer only ends.
  const { k, rec } = await handedOver(m, PLAN, `${NOTES}\n${PLAN.write("notes.md")}`, "exit 0");
  expect(alive(rec.pid)).toBe(true);
  expect(endsOf(m)).toEqual([]);
  await adoptAndFinish(m);
  deliveredOnce(m, PLAN, RUN, k?.end_key);
});

test("c12: a preserved plan review is resumed in the same folder and delivers its decision", () =>
  resumesInPlace(PLAN));

test("c13, c14: a plan review the server says is gone sends no end and keeps its folder as a carry-over; the next plan review of the Request takes it", () =>
  goneThenCarried(PLAN));

test("c15: a plan review whose folder does not match its manifest moves untouched to the salvage folder and ends failed naming it", async () => {
  const m = machine();
  const { folder, scope } = await preserved(m, PLAN);
  writeFileSync(join(scope, "tree", "notes.md"), "changed after the save\n");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(RUN)]);
  const failed = String(ends[0]?.[1].failed);
  expect(failed).toContain("its folder does not match its manifest");
  const entry = carryOverFor(salvageOf(m), "plan_review", "web#7");
  expect(entry).toBeDefined();
  expect(failed).toContain(entry?.dir as string);
  // Moved as it was: the changed file and the resume record with it.
  expect(existsSync(folder)).toBe(false);
  const saved = join(entry?.dir as string, FOLDER);
  expect(readFileSync(join(saved, PLAN.scope, "tree", "notes.md"), "utf8")).toBe(
    "changed after the save\n",
  );
  expect(existsSync(join(saved, RESUME_FILE))).toBe(true);
});

test("c16: a question review handed over mid-agent is finished by the next worker, which delivers the agent's answer", async () => {
  const m = machine();
  const { k, rec } = await handedOver(m, QUESTIONS, NOTES, QUESTIONS.write("notes.md"));
  expect(alive(rec.pid)).toBe(true);
  expect(endsOf(m)).toEqual([]);
  await adoptAndFinish(m);
  deliveredOnce(m, QUESTIONS, RUN, k?.end_key);
});

test("c17: a preserved question review is resumed in the same folder and delivers its answer", () =>
  resumesInPlace(QUESTIONS));

test("c18, c19: a question review the server says is gone sends no end and keeps its folder as a carry-over; the next question review of the Request takes it", () =>
  goneThenCarried(QUESTIONS));

test("a carry-over of a question review is not taken by a plan review of the same Request", async () => {
  const m = machine();
  program(m, "first", `${NOTES}\ntouch '${m.dir}/held'\nsleep 300`);
  m.gone = () => (existsSync(join(m.dir, "held")) ? "work.run_gone" : undefined);
  const w = worker(m);
  expect(await w.as(() => w.r.take(QUESTIONS.handoff(RUN), performance.now(), () => {}))).toBe(
    "ran",
  );
  w.close();
  m.gone = () => undefined;
  program(m, "third", `echo '${NOTE}' > note.md\n${PLAN.write("note.md")}`);
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(PLAN.handoff(NEXT), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(said(m, "third-prompt")).not.toContain("Continue the earlier work");
  expect(said(m, "third-prompt")).not.toContain("Work carried from an earlier Run");
  expect(carryOverFor(salvageOf(m), "question_review", "web#7")).toBeDefined();
  deliveredOnce(m, PLAN, NEXT);
});
