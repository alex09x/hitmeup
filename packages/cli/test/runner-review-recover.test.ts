/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket review Run handed over, preserved, lost and carried over between
// workers: the verdict the reviewer wrote is sent with the kept end key, a
// preserved review keeps its folder and its resume record and sends no end,
// the folder of a review the server says is gone is kept for the Ticket's next
// review Run, and an unreadable resume record moves the folder to the salvage
// folder, from which the next review Run gets the saved files.

import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CARRIED, CARRIED_FILES } from "../src/carry-over.ts";
import { carryOverFor, FOLDER } from "../src/salvage.ts";
import { RESUME_FILE } from "../src/saved-work.ts";
import { handoffOf } from "./runner-end-kinds-support.ts";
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

const RUN = "01HREVIEWRUNREVIEWRUNREVIE";
const NEXT = "01HREVIEWNEXTREVIEWNEXTREV";

/** A review hand-off of Run `id` of the Ticket web#1: the candidate is the head of main. */
const reviewH = (id = RUN) => ({
  ...handoffOf(id, "review", []),
  run: {
    id,
    purpose: "review",
    ref: "refs/heads/hmu/web-1/r1",
    fence: 7,
    lease_ms: 600_000,
    lease_remaining_ms: 590_000,
  },
});

const REASON = "The heading is missing.";

/** The sh text that writes a verdict whose reason the file `file` holds to the verdict file. */
const verdictFrom = (file: string) =>
  `printf '{"criteria":[{"id":"c1","outcome":"not_met","reason":"%s"}]}' "$(cat ${file})" > "$HMU_RUN_VERDICT"`;

const VERDICT = { criteria: [{ id: "c1", outcome: "not_met", reason: REASON }], findings: [] };

type M = ReturnType<typeof machine>;

const endOf = (id: string) => `/v1/projects/P1/runs/${id}/end`;

/** Preserve review Run `RUN` on a first worker whose reviewer ran `notes` and made `held`. */
async function preserved(m: M, notes = `echo '${REASON}' > ../notes.md`) {
  program(m, "first", `${notes}\ntouch '${m.dir}/held'\nsleep 300`);
  const w = worker(m);
  expect(await takeAndPreserve(m, w, reviewH(), "held")).toBe("quit");
  w.close();
  const folder = folderOf(m, "web", RUN);
  return { k: keptOf(m), folder, scope: join(folder, "review") };
}

/** Hand over review Run `RUN` of a first worker whose reviewer wrote its notes and waits for `go`, then gives its verdict. */
async function handedOver(m: M) {
  const notes = `echo '${REASON}' > ../notes.md`;
  program(m, "first", gated(m, notes, verdictFrom("../notes.md")));
  expect(await takeAndHandOver(m, worker(m), reviewH())).toBe("quit");
  const folder = folderOf(m, "web", RUN);
  const scope = join(folder, "review");
  return { k: keptOf(m), folder, scope, rec: recordIn(scope) };
}

test("c1, c2: a review Run handed over mid-agent is finished by the next worker with the same end key; its reviewer is not started again", async () => {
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
  // c2: the verdict is the one the reviewer the first worker started wrote: no reviewer started again.
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(RUN)]);
  const end = ends[0]?.[1] as { review?: { verdict?: unknown; candidate?: string } };
  expect(end.review?.verdict).toEqual(VERDICT);
  expect(end.review?.candidate).toBe("C1");
  expect(ends[0]?.[1].key).toBe(k?.end_key);
  expect(ends[0]?.[1].fence).toBe(7);
});

test("c3, c4: a preserved review Run keeps its folder, its files and a resume record, and sends no end", async () => {
  const m = machine();
  const { k, folder, scope } = await preserved(m);
  expect(k?.end).toBeNull();
  expect(endsOf(m)).toEqual([]);
  expect(readFileSync(join(scope, "notes.md"), "utf8")).toBe(`${REASON}\n`);
  expect(existsSync(join(scope, "tree", "README.md"))).toBe(true);
  const record = JSON.parse(readFileSync(join(folder, RESUME_FILE), "utf8"));
  expect(record.purpose).toBe("review");
  expect(record.report.path).toBe("review/verdict.json");
  const files = (record.files as { path: string }[]).map((f) => f.path);
  expect(files).toContain("review/notes.md");
  // The checkout as it was made is given again by the start: only what the reviewer changed in it is saved.
  expect(files.some((p) => p.startsWith("review/tree/"))).toBe(false);
});

test("what a reviewer writes in its scratch checkout is saved work: listed in the resume record, and a later change to it is a manifest mismatch", async () => {
  const m = machine();
  const { folder, scope } = await preserved(
    m,
    `echo '${REASON}' > ../notes.md\necho draft > scratch.md`,
  );
  const record = JSON.parse(readFileSync(join(folder, RESUME_FILE), "utf8"));
  const files = (record.files as { path: string }[]).map((f) => f.path);
  expect(files).toContain("review/tree/scratch.md");
  writeFileSync(join(scope, "tree", "scratch.md"), "changed\n");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  const failed = String(endsOf(m)[0]?.[1].failed);
  expect(failed).toContain("review/tree/scratch.md differs from its recorded hash");
  const entry = carryOverFor(salvageOf(m), "review", "web#1");
  expect(failed).toContain(entry?.dir as string);
});

test("a review preserved with a named pipe at its verdict path does not block the next worker: the reviewer runs again and the verdict is delivered", async () => {
  const m = machine();
  await preserved(m, `echo '${REASON}' > ../notes.md\nmkfifo "$HMU_RUN_VERDICT"`);
  program(m, "second", `rm -f "$HMU_RUN_VERDICT"\n${verdictFrom("../notes.md")}`);
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect((endsOf(m)[0]?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
});

test("a review preserved with a link to a whole verdict at its verdict path is no whole result: the reviewer runs again", async () => {
  const m = machine();
  const link = `${verdictFrom("../notes.md").replace('"$HMU_RUN_VERDICT"', "../real.json")}\nln -s real.json "$HMU_RUN_VERDICT"`;
  await preserved(m, `echo '${REASON}' > ../notes.md\n${link}`);
  program(m, "second", `rm -f "$HMU_RUN_VERDICT"\n${verdictFrom("../notes.md")}`);
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect((endsOf(m)[0]?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
});

test("a verdict given in the last message of a reviewer that made its scope read-only is kept by the worker: when the end is refused as gone, the next review Run of the Ticket delivers it without a reviewer", async () => {
  const m = machine();
  let ends = 0;
  m.endGone = () => (ends++ === 0 ? "work.run_gone" : undefined);
  // No verdict file can be made in the scope: the verdict is only in the last message.
  program(m, "first", `chmod a-w ..\nprintf '%s' '${JSON.stringify(VERDICT)}'`);
  const w = worker(m);
  expect(await w.as(() => w.r.take(reviewH(), performance.now(), () => {}))).toBe("ran");
  w.close();
  expect(keptOf(m)).toBeUndefined();
  const entry = carryOverFor(salvageOf(m), "review", "web#1");
  const saved = join(entry?.dir as string, FOLDER);
  try {
    expect(existsSync(join(saved, "review", "verdict.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(saved, "review.verdict.json"), "utf8"))).toEqual(VERDICT);
    program(m, "second", "exit 9");
    const w2 = worker(m);
    expect(await w2.as(() => w2.r.take(reviewH(NEXT), performance.now(), () => {}))).toBe("ran");
    w2.close();
    expect(starts(m)).toEqual(["first"]);
    const sent = endsOf(m);
    expect(sent.map(([p]) => p)).toEqual([endOf(RUN), endOf(NEXT)]);
    expect((sent[1]?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
  } finally {
    // Writable again, so that the test's folders can be removed.
    for (const scope of [join(saved, "review"), join(folderOf(m, "web", NEXT), "review")])
      if (existsSync(scope)) chmodSync(scope, 0o755);
  }
});

test("the carried folder of a review Run that cannot continue in its saved folder gets a patch of what the reviewer changed in its scratch checkout", async () => {
  const m = machine();
  const { folder, scope } = await preserved(
    m,
    `echo '${REASON}' > ../notes.md\necho draft > scratch.md\necho edited >> README.md`,
  );
  // The saved folder cannot be trusted: the next Run starts fresh with a carried folder.
  writeFileSync(join(scope, "tree", "scratch.md"), "changed\n");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(existsSync(folder)).toBe(false);
  program(m, "third", `cp ../carried/saved.patch '${m.dir}/patch'\n${verdictFrom("../notes.md")}`);
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(reviewH(NEXT), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "third"]);
  const patch = said(m, "patch") ?? "";
  // Against the commit the checkout was made of, with paths of the checkout.
  expect(patch).toContain("diff --git a/scratch.md b/scratch.md");
  expect(patch).toContain("+changed");
  expect(patch).toContain("diff --git a/README.md b/README.md");
  expect(patch).toContain("+edited");
  expect(patch).not.toContain("notes.md");
});

test("c5: a preserved review Run is resumed in its folder by the next worker and delivers its verdict", async () => {
  const m = machine();
  const { k, scope } = await preserved(m);
  program(m, "second", verdictFrom("../notes.md"));
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first", "second"]);
  expect((said(m, "second-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  const prompt = said(m, "second-prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain(join(scope, "verdict.json"));
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(RUN)]);
  expect((ends[0]?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
  expect(ends[0]?.[1].key).toBe(k?.end_key);
});

test("c6: a review preserved after its verdict file was written goes to its post-agent steps without starting the reviewer", async () => {
  const m = machine();
  const { k } = await preserved(m, `echo '${REASON}' > ../notes.md\n${verdictFrom("../notes.md")}`);
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(RUN)]);
  expect((ends[0]?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
  expect(ends[0]?.[1].key).toBe(k?.end_key);
});

test("c7, c8, c9: a review Run the server says is gone stops its reviewer and sends no end; its folder is a carry-over the Ticket's next review Run continues from", async () => {
  const m = machine();
  const notes = `echo '${REASON}' > ../notes.md\necho $$ > '${m.dir}/pid'`;
  program(m, "first", `${notes}\ntouch '${m.dir}/held'\nsleep 300`);
  m.gone = () => (existsSync(join(m.dir, "held")) ? "work.run_gone" : undefined);
  const w = worker(m);
  expect(await w.as(() => w.r.take(reviewH(), performance.now(), () => {}))).toBe("ran");
  w.close();
  // c7: the reviewer is stopped, and nothing is sent.
  const pid = Number(said(m, "pid"));
  await until(() => !alive(pid));
  expect(endsOf(m)).toEqual([]);
  expect(keptOf(m)).toBeUndefined();
  // c8: the folder is the Ticket's carry-over, with what the reviewer wrote.
  const entry = carryOverFor(salvageOf(m), "review", "web#1");
  expect(entry).toBeDefined();
  const saved = join(entry?.dir as string, FOLDER);
  expect(readFileSync(join(saved, "review", "notes.md"), "utf8")).toBe(`${REASON}\n`);
  expect(existsSync(folderOf(m, "web", RUN))).toBe(false);
  // c9: the next review Run of the Ticket continues from it.
  m.gone = () => undefined;
  program(m, "second", verdictFrom("../notes.md"));
  const w2 = worker(m);
  expect(await w2.as(() => w2.r.take(reviewH(NEXT), performance.now(), () => {}))).toBe("ran");
  w2.close();
  expect(starts(m)).toEqual(["first", "second"]);
  const scope = join(folderOf(m, "web", NEXT), "review");
  expect((said(m, "second-cwd") ?? "").trim()).toBe(join(scope, "tree"));
  expect(said(m, "second-prompt")).toContain("# Continue the earlier work");
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(NEXT)]);
  expect((ends[0]?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
});

test("c10: an unreadable resume record of a review Run moves its folder to the salvage folder; the next review Run gets the saved files in its carried folder", async () => {
  const m = machine();
  const { folder } = await preserved(m);
  writeFileSync(join(folder, RESUME_FILE), "{ not json");
  program(m, "second", "exit 9");
  const w = worker(m);
  expect(await w.as(() => w.r.pass())).toBe("ran");
  w.close();
  expect(starts(m)).toEqual(["first"]);
  const ends = endsOf(m);
  expect(ends.map(([p]) => p)).toEqual([endOf(RUN)]);
  const failed = String(ends[0]?.[1].failed);
  expect(failed).toContain("its resume record is unreadable");
  const entry = carryOverFor(salvageOf(m), "review", "web#1");
  expect(entry).toBeDefined();
  expect(failed).toContain(entry?.dir as string);
  // Moved untouched: the unreadable record and the notes with it.
  const saved = join(entry?.dir as string, FOLDER);
  expect(readFileSync(join(saved, RESUME_FILE), "utf8")).toBe("{ not json");
  expect(readFileSync(join(saved, "review", "notes.md"), "utf8")).toBe(`${REASON}\n`);
  // The next review Run starts fresh and gets the saved files in its carried folder.
  const carriedDir = join(folderOf(m, "web", NEXT), "review", CARRIED);
  const notes = join(carriedDir, CARRIED_FILES, "review", "notes.md");
  program(m, "third", verdictFrom(`'${notes}'`));
  const w3 = worker(m);
  expect(await w3.as(() => w3.r.take(reviewH(NEXT), performance.now(), () => {}))).toBe("ran");
  w3.close();
  expect(starts(m)).toEqual(["first", "third"]);
  const prompt = said(m, "third-prompt") ?? "";
  expect(prompt).toContain("# Work carried from an earlier Run");
  expect(prompt).toContain(carriedDir);
  const last = endsOf(m).at(-1);
  expect(last?.[0]).toBe(endOf(NEXT));
  // The verdict the new reviewer gave from the carried notes.
  expect((last?.[1].review as { verdict?: unknown }).verdict).toEqual(VERDICT);
});
