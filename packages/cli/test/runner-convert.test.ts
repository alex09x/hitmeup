/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A kept build Run whose handover record is of a format this worker does not
// know (a format change needs no drain): with a readable envelope the agent's
// group is stopped only when the pid is still that process, the Run becomes a
// preserved Run (a resume record is written from its folder) and goes on in the
// same folder with the continue prompt, delivering with its kept end key and
// fence; with an unreadable envelope nothing is signalled and nothing deleted,
// the folder moves untouched to the salvage folder, the Run ends failed naming
// it, and the next build Run of the Ticket takes the saved files.

import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { CONVERTED, NO_ENVELOPE, probe } from "../src/runner-convert.ts";
import { RECORD_FILE } from "../src/runner-handover.ts";
import { START_FILE } from "../src/runner-recover.ts";
import { FOLDER, listSalvaged, salvageRoot } from "../src/salvage.ts";
import { filesUnder, RESUME_FILE } from "../src/saved-work.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { finishing, handOver, killAll } from "./runner-adopt-support.ts";
import { alive, keptRecord, until } from "./runner-preserve-support.ts";
import {
  continuing,
  endsOf,
  type Preserved,
  preserveRun,
  resumePass,
  said,
  treeOf,
} from "./runner-resume-support.ts";
import { git, ticket } from "./runner-support.ts";

setDefaultTimeout(120_000);
afterEach(killAll);

type Json = Record<string, unknown>;

const fenceOf = (k: Json) => ((k.handoff as Json).run as Json).fence;

/** The handover record file of the Run folder `folder`. */
const recordFile = (folder: string) => join(folder, "agent", "agent", RECORD_FILE);

/** The agent that continues, and keeps a copy of the resume record it finds in its Run folder. */
const seeing = (h: Harness) =>
  [`cp ../../resume.json '${h.dir}/resume-seen'`, continuing(h)].join("\n");

/** The body of the one end Run `p` sent. */
function theEnd(p: Preserved, r: [string, string, string][]): Json {
  const sent = endsOf(r).filter(([path]) => path.includes(`/runs/${p.id}/end`));
  expect(sent.length).toBe(1);
  return (sent[0] as [string, Json])[1];
}

/** Whether any process of group `pgid` is left. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A Run handed over with an agent that waits for a file the test never makes, once it waits. */
async function holdingHandOver(h: Harness) {
  const p = await handOver(h, finishing(h, true));
  // The agent program is rewritten later for the agent that continues: not before this one runs.
  await until(() => existsSync(join(h.dir, "adopt-held")));
  return p;
}

/** A process of a group of its own that is not any agent: its pid, which is its group too. */
function decoy(): number {
  const c = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
  c.unref();
  const pid = c.pid;
  if (pid === undefined) throw new Error("no decoy process");
  return pid;
}

test("an unknown-format record with a readable envelope and a live matching agent: its group is stopped, the Run is preserved with a resume record and continues in its own folder, and delivers with the kept key and fence", async () => {
  const h = await Harness.start();
  const p = await holdingHandOver(h);
  const tree = treeOf(p.folder);
  // The same process, in a format the worker does not know: only the envelope is as before.
  const { run, pid, pgid, start } = p.rec;
  writeFileSync(
    recordFile(p.folder),
    JSON.stringify({ format: 7, run, pid, pgid, start, launched: ["a", "new", "shape"] }),
  );
  expect(alive(p.rec.pid)).toBe(true);
  const noted = readFileSync(join(p.folder, "agent", START_FILE), "utf8").trim();
  const { code, said: out, requests } = await resumePass(h, seeing(h));
  expect(code).toBe(EXIT_OK);
  // c1: the agent's process group was stopped.
  expect(out).toContain(`its agent group ${p.rec.pgid} is stopped`);
  expect(groupAlive(p.rec.pgid)).toBe(false);
  // c2: the Run was turned into a preserved Run: the resume record was written from the folder.
  expect(out).toContain("handed over in another format; it continues in its folder");
  const seen = JSON.parse(said(h, "resume-seen") ?? "{}") as Json;
  expect(seen.format).toBe(1);
  expect(seen.run_id).toBe(p.id);
  expect(seen.reason).toBe(CONVERTED);
  expect(seen.subject).toBe(p.ticket);
  expect(seen.start_commit).toBe(noted);
  expect((seen.files as Json[]).map((f) => f.path)).toContain("before.txt");
  // c3: it continued in the same folder, with the continue prompt naming the report and the saved files.
  expect(said(h, "cwd")?.trim()).toBe(tree);
  expect(said(h, "found")).toBe("written before\n");
  const prompt = said(h, "prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain("before.txt");
  expect(prompt).toContain(join(p.folder, "agent", "report.md"));
  // c4: one end, with the kept end key and fence; both files are in the delivered commit.
  const end = theEnd(p, requests);
  expect(end.failed).toBeUndefined();
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  const head = String((end.result as Json).head_sha);
  const blob = (path: string) => git(h.dir, ["--git-dir", p.origin, "show", `${head}:${path}`]);
  expect(blob("before.txt")).toBe("written before");
  expect(blob("after.txt")).toBe("written after");
  expect((await ticket(h)).state).toBe("review");
  expect(keptRecord(h)).toBeUndefined();
});

test("an unknown-format record whose pid is another process sends no signal to it, and the Run is still resumed in its own folder", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  const other = decoy();
  try {
    // The preserve left a resume record; a handed-over Run has none.
    rmSync(join(p.folder, RESUME_FILE));
    writeFileSync(
      join(p.folder, "agent", "agent", RECORD_FILE),
      JSON.stringify({
        format: 7,
        run: p.id,
        pid: other,
        pgid: other,
        start: "not-the-start-of-this-process",
      }),
    );
    const tree = treeOf(p.folder);
    const { code, said: out, requests } = await resumePass(h, seeing(h));
    expect(code).toBe(EXIT_OK);
    // c5: the process lives, and nothing was signalled to it or its group.
    expect(out).toContain("nothing is signalled");
    expect(alive(other)).toBe(true);
    expect(groupAlive(other)).toBe(true);
    // c6: the Run went on in its own folder with its saved files.
    expect(out).toContain("handed over in another format; it continues in its folder");
    expect(said(h, "cwd")?.trim()).toBe(tree);
    expect(said(h, "found")).toBe("written before\n");
    const end = theEnd(p, requests);
    expect(end.failed).toBeUndefined();
    expect(end.key).toBe(p.kept.end_key);
    expect((await ticket(h)).state).toBe("review");
  } finally {
    try {
      process.kill(-other, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

test("an unknown-format record whose agent is gone sends no signal to its recorded group, which now names another process, and the Run is still resumed in its own folder", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  // The agent's pid is gone (started, then ended and reaped); its group id is now another group's.
  const gone = spawn("true", [], { detached: true, stdio: "ignore" });
  const goneStart = new Promise((done) => gone.once("exit", done));
  await goneStart;
  const goner = gone.pid;
  if (goner === undefined) throw new Error("no process");
  const other = decoy();
  try {
    rmSync(join(p.folder, RESUME_FILE));
    writeFileSync(
      join(p.folder, "agent", "agent", RECORD_FILE),
      JSON.stringify({ format: 7, run: p.id, pid: goner, pgid: other, start: "was-this-one" }),
    );
    const tree = treeOf(p.folder);
    const { code, said: out, requests } = await resumePass(h, seeing(h));
    expect(code).toBe(EXIT_OK);
    expect(out).toContain("nothing is signalled");
    expect(groupAlive(other)).toBe(true);
    expect(said(h, "cwd")?.trim()).toBe(tree);
    const end = theEnd(p, requests);
    expect(end.failed).toBeUndefined();
    expect(end.key).toBe(p.kept.end_key);
  } finally {
    try {
      process.kill(-other, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

/** A live agent of Run `p`, and the pass after its record's envelope was damaged by `damage`. */
async function unreadable(h: Harness, damage: string) {
  const p = await holdingHandOver(h);
  writeFileSync(recordFile(p.folder), damage);
  const before = filesUnder(p.folder);
  const passed = await resumePass(h, continuing(h));
  return { p, before, ...passed };
}

test("an unreadable envelope signals nothing, deletes nothing, moves the folder untouched to the salvage folder, and the Run ends failed naming it", async () => {
  const h = await Harness.start();
  const damaged = JSON.stringify({ format: 7, run: "x", pgid: 5 });
  const { p, before, code, said: out, requests } = await unreadable(h, damaged);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain(NO_ENVELOPE);
  // c7: nothing was signalled: the agent still runs, and no new agent started.
  expect(alive(p.rec.pid)).toBe(true);
  expect(groupAlive(p.rec.pgid)).toBe(true);
  expect(existsSync(join(h.dir, "started"))).toBe(false);
  // c8: nothing deleted; the folder is in the salvage folder as it was, the record included.
  expect(existsSync(p.folder)).toBe(false);
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  const entry = entries[0] as (typeof entries)[number];
  const saved = join(entry.dir, FOLDER);
  expect(filesUnder(saved)).toEqual(before);
  expect(readFileSync(recordFile(saved), "utf8")).toBe(damaged);
  expect(readFileSync(join(saved, "agent", "tree", "before.txt"), "utf8")).toBe("written before\n");
  expect(entry.note?.subject).toBe(p.ticket);
  expect(entry.note?.reason).toBe(NO_ENVELOPE);
  // c9: the Run ends failed with a text naming the salvage folder, under its kept key and fence.
  const end = theEnd(p, requests);
  expect(end.result).toBeUndefined();
  expect(String(end.failed)).toContain(entry.dir);
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  expect(keptRecord(h)).toBeUndefined();
});

test("a process lookup that fails is never absent or different: on the resume path and on the run_gone path nothing is signalled, no second agent starts, the folder stays and the Run is kept, until a lookup answers", async () => {
  const h = await Harness.start();
  const p = await holdingHandOver(h);
  const { run, pid, pgid, start } = p.rec;
  const record = JSON.stringify({ format: 7, run, pid, pgid, start });
  writeFileSync(recordFile(p.folder), record);
  const before = filesUnder(p.folder);
  const recover = { HMU_WORKER_RECOVER_ONLY: "1" };
  const real = probe.inspect;
  const unchanged = (out: string) => {
    expect(out).toContain(`process ${pid} could not be inspected`);
    // Nothing was signalled: the agent and its group run on, and no second agent started.
    expect(alive(pid)).toBe(true);
    expect(groupAlive(pgid)).toBe(true);
    expect(existsSync(join(h.dir, "started"))).toBe(false);
    // The folder is where it was, as it was; nothing was salvaged or sent; the Run is kept.
    expect(filesUnder(p.folder)).toEqual(before);
    expect(readFileSync(recordFile(p.folder), "utf8")).toBe(record);
    expect(listSalvaged(salvageRoot(h.configDir()))).toEqual([]);
    expect(keptRecord(h)).toBeDefined();
  };
  probe.inspect = () => ({ kind: "unknown" });
  try {
    // The resume path: the claim is renewed, the lookup fails.
    const first = await resumePass(h, continuing(h), recover);
    expect(first.code).toBe(EXIT_OK);
    unchanged(first.said);
    expect(endsOf(first.requests)).toEqual([]);
    // The run_gone path: the Ticket is moved on, the renewal is answered gone, the lookup fails.
    await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
    const second = await resumePass(h, continuing(h), recover);
    expect(second.code).toBe(EXIT_OK);
    unchanged(second.said);
    expect(endsOf(second.requests)).toEqual([]);
  } finally {
    probe.inspect = real;
  }
  // The next pass looks again: the lookup answers, the Run is gone, so the agent's group is
  // stopped now and the folder is a carry-over; still no end for the old Run.
  const third = await resumePass(h, continuing(h), recover);
  expect(third.code).toBe(EXIT_OK);
  expect(third.said).toContain(`its agent group ${pgid} is stopped`);
  expect(groupAlive(pgid)).toBe(false);
  expect(endsOf(third.requests)).toEqual([]);
  expect(keptRecord(h)).toBeUndefined();
  expect(existsSync(p.folder)).toBe(false);
  expect(listSalvaged(salvageRoot(h.configDir())).length).toBe(1);
});

test("after an unreadable envelope the next build Run of the Ticket gets the saved files in its carried folder", async () => {
  const h = await Harness.start();
  const { p } = await unreadable(h, "{ not json");
  expect((await ticket(h)).state).not.toBe("review");
  // c10: its agent finds the saved file in the carried folder, and the prompt names that folder.
  const next = await resumePass(
    h,
    [
      `touch '${h.dir}/second'`,
      "cat ../carried/files/before.txt > got.txt",
      `for a in "$@"; do last="$a"; done; printf '%s' "$last" > '${h.dir}/prompt2'`,
      "printf 'again\\n' > ../report.md",
    ].join("\n"),
  );
  expect(next.code).toBe(EXIT_OK);
  expect(existsSync(join(h.dir, "second"))).toBe(true);
  expect(said(h, "prompt2")).toContain(join("carried", "files"));
  const ends = endsOf(next.requests);
  expect(ends.length).toBe(1);
  const head = String(((ends[0] as [string, Json])[1].result as Json).head_sha);
  expect(git(h.dir, ["--git-dir", p.origin, "show", `${head}:got.txt`])).toBe("written before");
  expect(listSalvaged(salvageRoot(h.configDir()))[0]?.note?.used_by).not.toBeNull();
});
