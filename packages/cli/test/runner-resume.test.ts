/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A preserved build Run (kept record with no end, folder with its resume
// record) is continued by the next pass of a Runner in its own folder: the
// claim is renewed with the kept fence first, the agent restarts there with
// the continue prompt, and the end carries the kept end key and fence. A Run
// already past its agent goes to its delivery. A folder that cannot continue
// is moved untouched to the salvage folder and the Run ends failed.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { FOLDER, listSalvaged, salvageRoot } from "../src/salvage.ts";
import { filesUnder } from "../src/saved-work.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { keptRecord } from "./runner-preserve-support.ts";
import {
  continuing,
  endsOf,
  type Preserved,
  preserveRun,
  resumePass,
  said,
  treeOf,
} from "./runner-resume-support.ts";
import { agent, git, pass, point, ticket } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const fenceOf = (k: Json) => ((k.handoff as Json).run as Json).fence;

/** What the one end of Run `p` sent says: its body; fails the test when there is not exactly one. */
function theEnd(p: Preserved, r: [string, string, string][]): Json {
  const sent = endsOf(r).filter(([path]) => path.includes(`/runs/${p.id}/end`));
  expect(sent.length).toBe(1);
  return (sent[0] as [string, Json])[1];
}

/** The text of file `path` in commit `head` of the project's repository. */
const blob = (h: Harness, p: Preserved, head: string, path: string) =>
  git(h.dir, ["--git-dir", p.origin, "show", `${head}:${path}`]);

test("a new pass continues the preserved Run in its folder: its files, the continue prompt, one delivery with the kept key and fence", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  expect(p.kept.end).toBeNull();
  const tree = treeOf(p.folder);
  const { code, said: out, requests } = await resumePass(h, continuing(h));
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("preserved earlier; it continues in its folder");
  // c2: the agent ran in the same checkout folder.
  expect(said(h, "cwd")?.trim()).toBe(tree);
  // c3: and found the file it wrote before the preserve.
  expect(said(h, "found")).toBe("written before\n");
  // c4: it got the continue prompt, naming the report and the saved files.
  const prompt = said(h, "prompt") ?? "";
  expect(prompt).toContain("# Continue the earlier work");
  expect(prompt).toContain("before.txt");
  expect(prompt).toContain(join(p.folder, "agent", "report.md"));
  // c7, c8: one end, with the end key and the fence of the kept record.
  const end = theEnd(p, requests);
  expect(end.failed).toBeUndefined();
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  // c5, c6: the delivered commit holds the file written before and the one written after.
  const head = String((end.result as Json).head_sha);
  expect(blob(h, p, head, "before.txt")).toBe("written before");
  expect(blob(h, p, head, "after.txt")).toBe("written after");
  expect((await ticket(h)).state).toBe("review");
  expect(keptRecord(h)).toBeUndefined();
  expect(existsSync(p.folder)).toBe(false);
});

test("the claim is renewed with the kept fence before the agent restarts", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  agent(h.dir, "agent-resume", continuing(h));
  const s = sniffer(h.srv.url);
  const server = point(h, s.url);
  try {
    s.hold("/renew ");
    const running = pass(h);
    const t = Date.now();
    while (!s.holding()) {
      if (Date.now() - t > 40_000) throw new Error("no renewal was sent");
      await Bun.sleep(50);
    }
    // c1: the renewal waits at the server's door, and the agent has not started.
    expect(existsSync(join(h.dir, "started"))).toBe(false);
    const renewal = s.requests().find(([, path]) => path.endsWith("/renew"));
    expect(renewal?.[1]).toContain(`/runs/${p.id}/renew`);
    expect((JSON.parse(renewal?.[2] ?? "{}") as Json).fence).toBe(fenceOf(p.kept));
    s.release();
    const [code] = await running;
    expect(code).toBe(EXIT_OK);
    expect(existsSync(join(h.dir, "started"))).toBe(true);
  } finally {
    point(h, server);
    s.stop();
  }
});

test("a Run preserved after its agent produced its result goes to commit and push without starting the agent", async () => {
  const h = await Harness.start();
  // The checks of its result wait for the test: the preserve comes while they run.
  const wait = `touch '${h.dir}/checking'; while [ ! -f '${h.dir}/go' ]; do sleep 0.05; done`;
  const p = await preserveRun(h, {
    body: "echo 'earlier result' > index.html\nprintf 'all done\\n' > ../report.md",
    checks: [["sh", "-c", wait]],
    marker: "checking",
  });
  writeFileSync(join(h.dir, "go"), "");
  const { code, requests } = await resumePass(h, continuing(h));
  expect(code).toBe(EXIT_OK);
  // c9: the agent did not start; the result it made before is delivered.
  expect(existsSync(join(h.dir, "started"))).toBe(false);
  const end = theEnd(p, requests);
  expect(end.failed).toBeUndefined();
  expect(end.key).toBe(p.kept.end_key);
  expect(blob(h, p, String((end.result as Json).head_sha), "index.html")).toBe("earlier result");
  expect((await ticket(h)).state).toBe("review");
});

test("an end that failed to send is sent again by the next pass with the same key", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  // The first pass continues the Run, pushes the result and sends the end; the send fails.
  const first = await resumePass(h, continuing(h), {}, "/end");
  expect(first.code).not.toBe(EXIT_OK);
  const tried = endsOf(first.requests).filter(([path]) => path.includes(`/runs/${p.id}/end`));
  expect(tried.length).toBe(1);
  expect((tried[0] as [string, Json])[1].key).toBe(p.kept.end_key);
  // The end is kept, with its key, for a later pass.
  const k = keptRecord(h) as Json;
  expect((k.end as Json).result).toBeDefined();
  expect(k.end_key).toBe(p.kept.end_key);
  // c10: the next pass sends that end again, with the key it had; it starts no agent again.
  rmSync(join(h.dir, "started"));
  const second = await resumePass(h, continuing(h));
  expect(second.code).toBe(EXIT_OK);
  expect(existsSync(join(h.dir, "started"))).toBe(false);
  const end = theEnd(p, second.requests);
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  expect((await ticket(h)).state).toBe("review");
});

test("a kept Run with neither a resume nor a handover record is still ended as failed, as before", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  rmSync(join(p.folder, "resume.json"));
  // The handover record of the agent the preserve stopped goes too: nothing is adopted.
  rmSync(join(p.folder, "agent", "agent", "handover.json"));
  const { code, said: out, requests } = await resumePass(h, continuing(h));
  expect(code).toBe(EXIT_OK);
  expect(out).not.toContain("its agent is adopted");
  // c17: the Run is not continued; its end is the old failure. (The pass then takes the
  // Ticket again as a new Run, whose agent is the one that started.)
  expect(out).not.toContain("continues in its folder");
  expect(said(h, "found")).not.toBe("written before\n");
  expect(theEnd(p, requests).failed).toBe("the Runner stopped during the Run");
  expect(listSalvaged(salvageRoot(h.configDir()))).toEqual([]);
});

/** Run the pass of a folder that cannot continue: the entry of the salvage folder, and the one end. */
async function cannotContinue(h: Harness, p: Preserved, before: string[]) {
  const { code, requests } = await resumePass(h, continuing(h));
  expect(code).toBe(EXIT_OK);
  // The agent did not restart, and the folder is no longer the Run's.
  expect(existsSync(join(h.dir, "started"))).toBe(false);
  expect(existsSync(p.folder)).toBe(false);
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  const entry = entries[0] as (typeof entries)[number];
  // Nothing was deleted: every file is there, in the saved folder.
  expect(filesUnder(join(entry.dir, FOLDER))).toEqual(before);
  expect(entry.note?.subject).toBe(p.ticket);
  expect(entry.note?.run_id).toBe(p.id);
  // The Run ends failed, with a text that names the salvage folder; the key is the kept one.
  const end = theEnd(p, requests);
  expect(String(end.failed)).toContain(entry.dir);
  expect(end.key).toBe(p.kept.end_key);
  expect(end.fence).toBe(fenceOf(p.kept));
  return { entry, saved: join(entry.dir, FOLDER) };
}

test("a folder that no longer matches the manifest is moved untouched to the salvage folder, and the Run ends failed", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  writeFileSync(join(p.folder, "agent", "tree", "before.txt"), "changed since\n");
  const before = filesUnder(p.folder);
  const { entry, saved } = await cannotContinue(h, p, before);
  // c11: untouched, with its changed file as it was.
  expect(readFileSync(join(saved, "agent", "tree", "before.txt"), "utf8")).toBe("changed since\n");
  expect(entry.note?.reason).toContain("does not match its manifest");
  expect(entry.note?.reason).toContain("before.txt");
  // c12: the end names it (see cannotContinue), and fails.
  expect((await ticket(h)).state).not.toBe("review");
  // c13: the next build Run of the Ticket gets the saved files in its carried folder.
  const next = await resumePass(
    h,
    [
      `touch '${h.dir}/second'`,
      `cat ../carried/files/before.txt > got.txt`,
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
  expect(blob(h, p, head, "got.txt")).toBe("changed since");
  expect(listSalvaged(salvageRoot(h.configDir()))[0]?.note?.used_by).not.toBeNull();
});

test("an unreadable resume record leaves nothing deleted: the folder goes to the salvage folder and the Run ends failed", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  writeFileSync(join(p.folder, "resume.json"), "{ not json");
  const before = filesUnder(p.folder);
  const { saved, entry } = await cannotContinue(h, p, before);
  // c14: the record itself stays as it was, and so do the agent's files.
  expect(readFileSync(join(saved, "resume.json"), "utf8")).toBe("{ not json");
  expect(readFileSync(join(saved, "agent", "tree", "before.txt"), "utf8")).toBe("written before\n");
  // c15: the failure names where the folder is (see cannotContinue).
  expect(entry.note?.reason).toContain("unreadable");
});

test("a resume record of an unknown format is treated the same way", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  writeFileSync(join(p.folder, "resume.json"), JSON.stringify({ format: 99, run_id: p.id }));
  const before = filesUnder(p.folder);
  const { saved, entry } = await cannotContinue(h, p, before);
  // c16
  expect(JSON.parse(readFileSync(join(saved, "resume.json"), "utf8"))).toEqual({
    format: 99,
    run_id: p.id,
  });
  expect(entry.note?.reason).toContain("unknown format");
});

test("a preserved Run the server says is gone is not continued: no end, its folder is a carry-over", async () => {
  const h = await Harness.start();
  const p = await preserveRun(h);
  // The Ticket is moved on while the Run is preserved: its claim is retired.
  await ok(h, ["-p", "shop", "ticket", "move", "site#1", "ready"]);
  const before = filesUnder(p.folder);
  const { code, said: out, requests } = await resumePass(h, continuing(h));
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("gone; nothing is sent");
  expect(endsOf(requests).filter(([path]) => path.includes(p.id))).toEqual([]);
  expect(existsSync(p.folder)).toBe(false);
  const entries = listSalvaged(salvageRoot(h.configDir()));
  expect(entries.length).toBe(1);
  expect(filesUnder(join(entries[0]?.dir ?? "", FOLDER))).toEqual(before);
  expect(entries[0]?.note?.reason).toContain("gone");
});
