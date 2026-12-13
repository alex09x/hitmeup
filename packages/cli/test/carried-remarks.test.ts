/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The carried folder of a planning or review Run saved in a copy of the
// repository: the whole list of the files its agent deleted is a file the
// prompt names (the prompt lists 200 files at most); with a resume record that
// cannot be read the copy and its listing are found in the saved folder, so a
// tracked file the reviewer deleted is in the patch; a checkout that is a link
// leading out of the saved folder gets no patch (no Git runs there), and the
// salvage note says why.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { carried, fillCarried } from "../src/carry-over.ts";
import { type Salvaged, salvage } from "../src/salvage.ts";
import { writeBaseline } from "../src/saved-files.ts";
import { RESUME_FILE, writeResume } from "../src/saved-work.ts";
import { git, tmp } from "./carry-over-support.ts";

/** A repository in `dir` with the committed `files`; its commit. */
function repoOf(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "--quiet", "-b", "main"]);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  git(dir, ["add", "--all"]);
  git(dir, ["commit", "--quiet", "-m", "first"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

/** A saved folder of a Run `purpose` whose scope `scope` holds a copy of the repository, in a salvage entry. */
function saved(d: string, purpose: string, scope: string, files: Record<string, string>) {
  const folder = join(d, "saved");
  const start = repoOf(join(folder, scope, "tree"), files);
  writeBaseline(folder, `${scope}/tree`);
  const entry = (): Promise<Salvaged> =>
    salvage(join(d, "salvage"), folder, {
      run_id: "R-OLD",
      purpose,
      subject: "T1",
      start_commit: start,
      reason: "the worker was drained",
    });
  return { folder, start, entry };
}

test("the whole list of files the earlier agent deleted is a file of the carried folder that the prompt names", async () => {
  const d = tmp();
  const files: Record<string, string> = {};
  for (let i = 0; i < 250; i++) files[`f${String(i).padStart(3, "0")}.txt`] = `${i}\n`;
  const s = saved(d, "shape", "shape", files);
  const tree = join(s.folder, "shape", "tree");
  for (const name of Object.keys(files)) rmSync(join(tree, name));
  writeFileSync(join(s.folder, "shape", "shape.json"), "{}");
  await writeResume(s.folder, {
    run_id: "R-OLD",
    reason: "the worker was drained",
    purpose: "shape",
    subject: "T1",
    start_commit: s.start,
    tree: null,
    report: "shape/shape.json",
    baselines: ["shape/tree"],
  });
  const entry = await s.entry();
  const dir = join(d, "carried");
  const prompt = await carried(dir, { mode: "carried", entry, why: "the base moved" });
  const all = readFileSync(join(dir, "deleted.txt"), "utf8").trim().split("\n");
  expect(all).toHaveLength(250);
  expect(all[0]).toBe("shape/tree/f000.txt");
  expect(all.at(-1)).toBe("shape/tree/f249.txt");
  // The prompt lists the first 200 files and names the file with all of them.
  expect(prompt).toContain("and ");
  expect(prompt).toContain(`${join(dir, "deleted.txt")}`);
  expect(prompt).not.toContain("f249.txt");
});

test("with a resume record that cannot be read the saved review checkout and its listing give a patch with the file the reviewer deleted", async () => {
  const d = tmp();
  const s = saved(d, "review", "review", { "README.md": "# web\n", "keep.txt": "kept\n" });
  const tree = join(s.folder, "review", "tree");
  rmSync(join(tree, "README.md"));
  writeFileSync(join(tree, "new.txt"), "new\n");
  writeFileSync(join(s.folder, RESUME_FILE), "{ not json");
  const entry = await s.entry();
  const dir = join(d, "carried");
  const listed = await fillCarried(dir, { mode: "carried", entry, why: "unreadable" });
  const patch = readFileSync(join(dir, "saved.patch"), "utf8");
  expect(patch).toContain("deleted file mode");
  expect(patch).toContain("a/README.md");
  expect(patch).toContain("new.txt");
  expect(listed).toContain("review/tree/README.md (deleted by the earlier agent)");
  expect(listed).toContain("review/tree/new.txt");
  expect(readFileSync(join(dir, "deleted.txt"), "utf8")).toBe("review/tree/README.md\n");
});

test("a checkout that is a link out of the saved folder gets no patch, and the note says why", async () => {
  const d = tmp();
  const s = saved(d, "review", "review", { "README.md": "# web\n" });
  // The checkout is replaced by a link to a repository outside the saved folder, with a change.
  const outside = join(d, "outside");
  repoOf(outside, { "README.md": "# other\n" });
  writeFileSync(join(outside, "README.md"), "# changed\n");
  const tree = join(s.folder, "review", "tree");
  rmSync(tree, { recursive: true });
  symlinkSync(outside, tree);
  writeFileSync(join(s.folder, RESUME_FILE), "{ not json");
  const entry = await s.entry();
  const dir = join(d, "carried");
  await fillCarried(dir, { mode: "carried", entry, why: "unreadable" });
  expect(readFileSync(join(dir, "saved.patch"), "utf8")).toBe("");
  const note = JSON.parse(readFileSync(join(entry.dir, "note.json"), "utf8")) as {
    notes: { text: string }[];
  };
  expect(note.notes.map((n) => n.text).join("\n")).toContain("review/tree");
  expect(note.notes.map((n) => n.text).join("\n")).toContain("resolves outside the saved folder");
  // Nothing was written into the outside repository.
  expect(existsSync(join(outside, "saved.patch"))).toBe(false);
});
