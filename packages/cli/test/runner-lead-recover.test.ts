/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A lead Run handed over, preserved, lost and carried over between workers of
// the Coordinator: the decision the agent wrote is sent with the kept end key,
// the folder of a Run the server says is gone is kept for the Ticket's next lead
// Run, and a folder that no longer matches its manifest is moved untouched to
// the salvage folder while the Run ends failed naming it.

import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MISMATCH } from "../src/runner-convert.ts";
import { RECORD_FILE } from "../src/runner-handover.ts";
import { LEAD_RESULT } from "../src/runner-lead-decision.ts";
import { setReadOnly } from "../src/runner-lead-tree.ts";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE } from "../src/saved-work.ts";
import { head, url } from "./runner-end-kinds-support.ts";
import { LEAD_RUN, leadHandoff } from "./runner-lead-support.ts";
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

const NEXT = "01HLEADNEXTLEADNEXTLEADNEX";

/** A lead hand-off of Run `id` of the Ticket web#3, on the test's repository. */
const leadH = (id = LEAD_RUN) =>
  leadHandoff({
    run: { id, fence: 7, purpose: "lead", lease_ms: 600_000, lease_remaining_ms: 590_000 },
    repo: { name: "web", url, base: "main", base_sha: head },
  });

/** The sh text that writes a replan decision whose reason the file `file` holds into `out`. */
const replanFrom = (file: string, out: string) =>
  `printf '{"kind":"replan","reason":"%s"}' "$(cat ${file})" > ${out}`;

const REASON = "The plan misses the data source.";

type M = ReturnType<typeof machine>;

/** Preserve lead Run `LEAD_RUN` on a first worker whose agent wrote its notes and made `held`. */
async function preserved(m: M) {
  program(m, "first", `echo '${REASON}' > ../notes.md\ntouch '${m.dir}/held'\nsleep 300`);
  const w = worker(m);
  expect(await takeAndPreserve(m, w, leadH(), "held")).toBe("quit");
  w.close();
  const k = keptOf(m);
  expect(k?.end).toBeNull();
  const folder = folderOf(m, "web", LEAD_RUN);
  expect(existsSync(join(folder, RESUME_FILE))).toBe(true);
  return { k, folder, scope: join(folder, "lead") };
}

const leadEnd = `/v1/projects/P1/lead-runs/${LEAD_RUN}/end`;

/** Hand over lead Run `LEAD_RUN` of a first worker whose agent wrote its notes and waits for `go`, then decides. */
async function handedOver(m: M) {
  const notes = `echo '${REASON}' > ../notes.md`;
  program(m, "first", gated(m, notes, replanFrom("../notes.md", '"$HMU_LEAD_RESULT"')));
  expect(await takeAndHandOver(m, worker(m), leadH())).toBe("quit");
  const folder = folderOf(m, "web", LEAD_RUN);
  const scope = join(folder, "lead");
  return { k: keptOf(m), folder, scope, rec: recordIn(scope) };
}

test("c10: a lead Run whose worker released its agent mid-run is finished by the next worker without starting the agent again", async () => {
  const m = machine();
  const { k, folder, rec } = await handedOver(m);
  expect(alive(rec.pid)).toBe(true);
  expect(k?.end).toBeNull();
  expect(existsSync(join(folder, RESUME_FILE))).toBe(false);
  expect(endsOf(m)).toEqual([]);
  program(m, "second", "exit 9");
  const w = worker(m);
  const pass = w.as(() => w.r.pass());
  await until(() => m.said.some((t) => t.includes("its agent is adopted in its folder")));
  go(m);
  expect(await pass).toBe("ran");
  w.close();
  // The decision is the one the agent the first worker started wrote: no program started again.
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([leadEnd]);
  expect(ends[0]?.[1].decision).toEqual({ kind: "replan", reason: REASON });
  expect(ends[0]?.[1].key).toBe(k?.end_key);
  expect(ends[0]?.[1].fence).toBe(7);
});

test("a lead Run whose handover record names another Run moves untouched to the salvage folder and ends failed naming it; its agent is not signalled", async () => {
  const m = machine();
  const { scope, rec } = await handedOver(m);
  const file = join(scope, "agent", RECORD_FILE);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), run: "other" }));
  const written = readFileSync(file, "utf8");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  expect(alive(rec.pid)).toBe(true);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([leadEnd]);
  const failed = String(ends[0]?.[1].failed);
  expect(failed).toContain(MISMATCH);
  const entry = carryOverFor(salvageOf(m), "lead", "web#3");
  expect(failed).toContain(entry?.dir as string);
  const saved = join(entry?.dir as string, FOLDER);
  try {
    // Moved as it was: no resume record written, the record as the test left it.
    expect(existsSync(join(saved, RESUME_FILE))).toBe(false);
    expect(readFileSync(join(saved, "lead", "agent", RECORD_FILE), "utf8")).toBe(written);
    expect(readFileSync(join(saved, "lead", "notes.md"), "utf8")).toBe(`${REASON}\n`);
  } finally {
    // The untouched lead copy is still read-only: give the write bits back so the test's folders can be removed.
    setReadOnly(saved, false);
  }
});

test("c11: a preserved lead Run goes on in its folder with the continue prompt and delivers its decision", async () => {
  const m = machine();
  const { k, scope } = await preserved(m);
  program(m, "second", replanFrom("../notes.md", '"$HMU_LEAD_RESULT"'));
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect((said(m, "second-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  expect(said(m, "second-cwd")).toBe(said(m, "first-cwd") ?? "");
  const prompt = said(m, "second-prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain(join(scope, LEAD_RESULT));
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([leadEnd]);
  expect(ends[0]?.[1].decision).toEqual({ kind: "replan", reason: REASON });
  expect(ends[0]?.[1].key).toBe(k?.end_key);
});

test("c12, c13: a lead Run the server says is gone sends no end and keeps its folder; the Ticket's next lead Run takes it", async () => {
  const m = machine();
  await preserved(m);
  // The resumed agent works and holds; then the server says the Run is gone.
  program(m, "second", `touch '${m.dir}/second-held'\nsleep 300`);
  let renewals = 0;
  m.gone = () =>
    ++renewals > 1 && existsSync(join(m.dir, "second-held")) ? "work.run_gone" : undefined;
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.pass())).toBe("ran");
  w2.close();
  expect(endsOf(m)).toEqual([]);
  expect(keptOf(m)).toBeUndefined();
  const entry = carryOverFor(salvageOf(m), "lead", "web#3");
  expect(entry).toBeDefined();
  // The next lead Run of the Ticket continues from that folder.
  m.gone = () => undefined;
  program(m, "third", replanFrom("../notes.md", '"$HMU_LEAD_RESULT"'));
  const w3 = worker(m);
  try {
    expect(await w3.as(() => w3.r.take(leadH(NEXT), performance.now(), () => {}))).toBe("ran");
  } finally {
    w3.close();
    // Whatever stays of the salvaged copy gets its write bits back so the test's folders can be removed.
    setReadOnly(join(entry?.dir as string, FOLDER), false);
  }
  expect(starts(m)).toEqual(["first", "second", "third"]);
  expect((said(m, "third-cwd") ?? "").trim()).toBe(join(folderOf(m, "web", NEXT), "lead", "tree"));
  expect(said(m, "third-prompt")).toContain("# Continue the earlier work");
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([`/v1/projects/P1/lead-runs/${NEXT}/end`]);
  expect(ends[0]?.[1].decision).toEqual({ kind: "replan", reason: REASON });
});

test("c14: a lead Run whose folder does not match its manifest moves untouched to the salvage folder and ends failed naming it", async () => {
  const m = machine();
  const { folder, scope } = await preserved(m);
  writeFileSync(join(scope, "notes.md"), "changed after the save\n");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([leadEnd]);
  const failed = String(ends[0]?.[1].failed);
  expect(failed).toContain("its folder does not match its manifest");
  const entry = carryOverFor(salvageOf(m), "lead", "web#3");
  expect(entry).toBeDefined();
  expect(failed).toContain(entry?.dir as string);
  // Moved as it was: the changed file and the resume record with it.
  expect(existsSync(folder)).toBe(false);
  const saved = join(entry?.dir as string, FOLDER);
  try {
    expect(readFileSync(join(saved, "lead", "notes.md"), "utf8")).toBe("changed after the save\n");
    expect(existsSync(join(saved, RESUME_FILE))).toBe(true);
  } finally {
    setReadOnly(saved, false);
  }
});

test("c12, c13: the agent of a handed-over lead Run the server says is gone is stopped; the Ticket's next lead Run continues from what it wrote", async () => {
  const m = machine();
  const { rec } = await handedOver(m);
  m.gone = () => "work.run_gone";
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  await until(() => !alive(rec.pid));
  expect(endsOf(m)).toEqual([]);
  const entry = carryOverFor(salvageOf(m), "lead", "web#3");
  expect(entry).toBeDefined();
  m.gone = () => undefined;
  program(m, "third", replanFrom("../notes.md", '"$HMU_LEAD_RESULT"'));
  const w3 = worker(m);
  try {
    expect(await w3.as(() => w3.r.take(leadH(NEXT), performance.now(), () => {}))).toBe("ran");
  } finally {
    w3.close();
    // The salvaged copy the next Run took from keeps the read-only lead tree of the
    // handed-over Run: give the write bits back so the test's folders can be removed.
    setReadOnly(join(entry?.dir as string, FOLDER), false);
  }
  expect(starts(m)).toEqual(["first", "third"]);
  expect(said(m, "third-prompt")).toContain("# Continue the earlier work");
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([`/v1/projects/P1/lead-runs/${NEXT}/end`]);
  expect(ends[0]?.[1].decision).toEqual({ kind: "replan", reason: REASON });
});
