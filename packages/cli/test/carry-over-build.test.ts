/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The next build Run of a Ticket takes its carry-over once: with the same
// start commit the saved folder is its folder and the agent continues there
// (or is not started when the commit and the report exist); with a moved base
// or a manifest that does not match it starts from a fresh checkout and gets
// the carried folder; a Ticket that already has a delivery from another Run
// leaves the carry-over in the salvage folder with a note.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../src/runner-build.ts";
import { runDir } from "../src/runner-place.ts";
import { carryOverFor, FOLDER, listSalvaged } from "../src/salvage.ts";
import {
  buildJob,
  carryOver,
  git,
  head,
  moveBase,
  origin,
  savedRun,
  tmp,
} from "./carry-over-support.ts";

setDefaultTimeout(60_000);

/** An agent that leaves what it saw in `seen`, then adds a line to earlier.txt. */
const seer = (seen: string) =>
  [
    `cat > ${seen}/prompt`,
    `pwd -P > ${seen}/pwd`,
    `if [ -f ../marker ]; then cp ../marker ${seen}/marker; fi`,
    `if [ -f earlier.txt ]; then cp earlier.txt ${seen}/earlier; fi`,
    `git rev-parse HEAD > ${seen}/head`,
    `if [ -f ../carried/saved.patch ]; then cp ../carried/saved.patch ${seen}/patch; fi`,
    `if [ -f ../carried/files/earlier.txt ]; then cp ../carried/files/earlier.txt ${seen}/carried-earlier; fi`,
    "echo 'added now' >> earlier.txt",
    'echo "continued" > ../report.md',
  ].join("\n");

/** The commits of a result end. */
type Result = { base_sha: string; head_sha: string };

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined);

/** The file `name` of the result commit `sha` in `url`. */
const shown = (url: string, sha: string, name: string) =>
  git(".", ["--git-dir", url, "show", `${sha}:${name}`]);

/** One Run of the Ticket with carry-overs from `root`: [end, head, what the agent saw]. */
async function runOnce(
  d: string,
  url: string,
  id: string,
  root: string,
  extra: Record<string, unknown> = {},
) {
  const seen = tmp();
  const job = buildJob(d, url, id, seer(seen), root, extra);
  const [end, pushed] = await build(job);
  const at = (n: string) => read(join(seen, n));
  return { end, pushed, at, folder: runDir(join(d, "state"), "web", id) };
}

describe("the same start commit: the saved folder is the Run's folder", () => {
  test("the agent continues there with a prompt naming the report and the saved files", async () => {
    const d = tmp();
    const [url] = origin(d);
    const start = head(url);
    const saved = await savedRun(d, url, {
      files: { "earlier.txt": "written before\n", "notes.md": "plan\n" },
      report: "half done\n",
    });
    const root = join(d, "salvage");
    const entry = await carryOver(root, saved, start);
    const r = await runOnce(d, url, "R2", root);
    const result = r.end.result as Result;
    expect(r.end.failed).toBeUndefined();
    // c10: the saved folder became the Run's folder.
    expect(r.at("pwd")?.trim()).toBe(join(realpathSync(r.folder), "agent", "tree"));
    expect(r.at("marker")).toBe("the saved folder\n");
    // The saved folder itself stays in the salvage folder, as it was (the Run has a copy).
    expect(readFileSync(join(entry.dir, FOLDER, "agent", "tree", "earlier.txt"), "utf8")).toBe(
      "written before\n",
    );
    expect(existsSync(join(entry.dir, FOLDER, "agent", "marker"))).toBe(true);
    // c11, c12: the continue prompt names the report file and the saved files.
    const prompt = r.at("prompt") ?? "";
    expect(prompt).toContain("# Continue the earlier work");
    expect(prompt).toContain(`The report file: ${join(r.folder, "agent", "report.md")}`);
    expect(prompt).toContain("- earlier.txt\n");
    expect(prompt).toContain("- notes.md\n");
    // c13: the restarted agent found the file the earlier agent wrote, and both are delivered.
    expect(r.at("earlier")).toBe("written before\n");
    expect(shown(url, result.head_sha, "earlier.txt")).toBe("written before\nadded now");
    expect(shown(url, result.head_sha, "notes.md")).toBe("plan");
    expect(r.end.report).toBe("continued");
    expect(listSalvaged(root)[0]?.note?.used_by).toBe("R2");
  });

  test("a carry-over whose commit and report exist is delivered without starting the agent", async () => {
    const d = tmp();
    const [url] = origin(d);
    const start = head(url);
    const saved = await savedRun(d, url, {
      files: { "earlier.txt": "all done\n" },
      commit: true,
      report: "finished before the stop\n",
    });
    const root = join(d, "salvage");
    await carryOver(root, saved, start);
    const r = await runOnce(d, url, "R2", root);
    expect(r.at("prompt")).toBeUndefined();
    const result = r.end.result as Result;
    expect(result.base_sha).toBe(start);
    expect(r.pushed).toBe(result.head_sha);
    expect(shown(url, result.head_sha, "earlier.txt")).toBe("all done");
    expect(r.end.report).toBe("finished before the stop");
  });

  test("a carry-over is not given to a second Run after the first took it", async () => {
    const d = tmp();
    const [url] = origin(d);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    const root = join(d, "salvage");
    await carryOver(root, saved, head(url));
    const first = await runOnce(d, url, "R2", root);
    expect(first.at("prompt")).toContain("# Continue the earlier work");
    expect(carryOverFor(root, "build", "T1")).toBeUndefined();
    const second = await runOnce(d, url, "R3", root);
    const prompt = second.at("prompt") ?? "";
    expect(prompt).not.toContain("# Continue the earlier work");
    expect(prompt).not.toContain("# Work carried from an earlier Run");
    expect(second.at("earlier")).toBeUndefined();
    expect(listSalvaged(root)[0]?.note?.used_by).toBe("R2");
  });
});

describe("a saved folder that is not reused", () => {
  test("a moved base: a fresh checkout, and a carried folder with the patch the prompt names", async () => {
    const d = tmp();
    const [url, seed] = origin(d);
    const old = head(url);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    const root = join(d, "salvage");
    const entry = await carryOver(root, saved, old);
    const now = moveBase(seed);
    const r = await runOnce(d, url, "R2", root);
    // c15: a fresh checkout of the base as it is now.
    expect(r.at("head")?.trim()).toBe(now);
    expect(r.at("earlier")).toBeUndefined();
    expect(r.at("marker")).toBeUndefined();
    // c16: the carried folder holds a patch of the saved work, and the prompt names its path.
    const carried = join(r.folder, "agent", "carried");
    const prompt = r.at("prompt") ?? "";
    expect(prompt).toContain("# Work carried from an earlier Run");
    expect(prompt).toContain("the base moved");
    expect(prompt).toContain(join(carried, "saved.patch"));
    expect(r.at("patch")).toContain("earlier.txt");
    expect(r.at("patch")).toContain("+written before");
    expect(r.at("carried-earlier")).toBe("written before\n");
    // The saved folder stays where it was, taken.
    expect(existsSync(join(entry.dir, FOLDER, "agent", "tree", "earlier.txt"))).toBe(true);
    expect(listSalvaged(root)[0]?.note?.used_by).toBe("R2");
    expect(r.end.failed).toBeUndefined();
  });

  test("a manifest mismatch: not reused as the folder, the saved files are carried", async () => {
    const d = tmp();
    const [url] = origin(d);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    // Changed after its record was written.
    writeFileSync(join(saved, "agent", "tree", "earlier.txt"), "changed after the record\n");
    const root = join(d, "salvage");
    await carryOver(root, saved, head(url));
    const r = await runOnce(d, url, "R2", root);
    expect(r.at("marker")).toBeUndefined();
    expect(r.at("earlier")).toBeUndefined();
    const prompt = r.at("prompt") ?? "";
    expect(prompt).toContain("earlier.txt differs from its recorded hash");
    expect(prompt).toContain(join(r.folder, "agent", "carried", "files"));
    expect(r.at("carried-earlier")).toBe("changed after the record\n");
  });

  test("a Ticket that already has a delivery from another Run: the carry-over stays with a note", async () => {
    const d = tmp();
    const [url] = origin(d);
    const start = head(url);
    const saved = await savedRun(d, url, { files: { "earlier.txt": "written before\n" } });
    const root = join(d, "salvage");
    const entry = await carryOver(root, saved, start);
    const r = await runOnce(d, url, "R3", root, {
      previous: { ref: "refs/heads/main", head_sha: start, run: "R-OTHER" },
    });
    expect(r.at("prompt")).not.toContain("# Continue the earlier work");
    expect(r.at("prompt")).not.toContain("# Work carried from an earlier Run");
    const [s] = listSalvaged(root);
    expect(s?.note?.used_by).toBeNull();
    expect(s?.note?.superseded_by).toBe("R-OTHER");
    expect(s?.note?.notes[0]?.text).toContain("already has a delivery from Run R-OTHER");
    expect(existsSync(join(entry.dir, FOLDER, "agent", "tree", "earlier.txt"))).toBe(true);
    expect(carryOverFor(root, "build", "T1")).toBeUndefined();
  });
});
