/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The resume record of saved work and the manifest check of a folder against
// it: a matching folder is accepted; a changed file or another head commit is
// refused; a record of an unknown format or one that is not JSON is
// classified, and never deleted.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkManifest,
  RESUME_FILE,
  readResume,
  savedPatch,
  writeResume,
} from "../src/saved-work.ts";
import { git, origin, savedRun, tmp } from "./carry-over-support.ts";

const readable = (folder: string) => {
  const r = readResume(folder);
  if (r.kind !== "readable") throw new Error(`not readable: ${JSON.stringify(r)}`);
  return r.record;
};

describe("the manifest check", () => {
  test("accepts a folder whose start, head, changed files and hashes match the record", async () => {
    const d = tmp();
    const [url] = origin(d);
    const folder = await savedRun(d, url, {
      files: { "index.html": "<h1>web</h1>\n", "README.md": "# web, changed\n" },
      report: "half done\n",
    });
    const record = readable(folder);
    expect(record.files.map((f) => f.path)).toEqual(["README.md", "index.html"]);
    expect(record.files.every((f) => typeof f.sha256 === "string")).toBe(true);
    expect(record.report?.path).toBe("agent/report.md");
    expect(record.head_commit).toBe(record.start_commit);
    expect(await checkManifest(folder, record)).toBeUndefined();
    // The patch of the saved work holds the changed and the new file.
    const patch = (
      await savedPatch(join(folder, "agent/tree"), record.start_commit ?? "")
    ).toString("utf8");
    expect(patch).toContain("README.md");
    expect(patch).toContain("index.html");
  });

  test("accepts a folder whose earlier agent committed its work", async () => {
    const d = tmp();
    const [url] = origin(d);
    const folder = await savedRun(d, url, { files: { "a.txt": "a\n" }, commit: true });
    const record = readable(folder);
    expect(record.head_commit).not.toBe(record.start_commit);
    expect(record.files.map((f) => f.path)).toEqual(["a.txt"]);
    expect(await checkManifest(folder, record)).toBeUndefined();
  });

  test("refuses a folder with one file whose content differs from its recorded hash", async () => {
    const d = tmp();
    const [url] = origin(d);
    const folder = await savedRun(d, url, { files: { "index.html": "one\n", "b.txt": "b\n" } });
    const record = readable(folder);
    writeFileSync(join(folder, "agent/tree/index.html"), "two\n");
    expect(await checkManifest(folder, record)).toBe("index.html differs from its recorded hash");
  });

  test("refuses a folder whose head commit differs from the record", async () => {
    const d = tmp();
    const [url] = origin(d);
    const folder = await savedRun(d, url, { files: { "index.html": "one\n" } });
    const record = readable(folder);
    const tree = join(folder, "agent/tree");
    git(tree, ["commit", "--quiet", "--allow-empty", "-m", "another"]);
    const why = await checkManifest(folder, record);
    expect(why).toContain("the head commit is");
    expect(why).toContain(`not ${record.head_commit}`);
  });

  test("a purpose without a checkout: the written files, checked by hash", async () => {
    const d = tmp();
    const folder = join(d, "shape-run");
    mkdirSync(join(folder, "out"), { recursive: true });
    writeFileSync(join(folder, "out", "plan.json"), "{}\n");
    writeFileSync(join(folder, "report.md"), "planned\n");
    const record = await writeResume(folder, {
      run_id: "R9",
      reason: "the worker was drained",
      purpose: "shape",
      subject: "REQ1",
      start_commit: null,
      tree: null,
      report: "report.md",
    });
    expect(record.files.map((f) => f.path)).toEqual(["out/plan.json", "report.md"]);
    expect(await checkManifest(folder, record)).toBeUndefined();
    writeFileSync(join(folder, "out", "plan.json"), "{ }\n");
    expect(await checkManifest(folder, record)).toBe(
      "out/plan.json differs from its recorded hash",
    );
  });
});

describe("reading a resume record", () => {
  test("a record of an unknown format is classified unknown-format and is not deleted", () => {
    const d = tmp();
    const text = JSON.stringify({ format: 7, run_id: "R1", whatever: true });
    writeFileSync(join(d, RESUME_FILE), text);
    expect(readResume(d)).toEqual({ kind: "unknown-format", format: 7 });
    expect(readFileSync(join(d, RESUME_FILE), "utf8")).toBe(text);
  });

  test("a record that is not valid JSON is classified unreadable and is not deleted", () => {
    const d = tmp();
    writeFileSync(join(d, RESUME_FILE), "{ not json");
    const r = readResume(d);
    expect(r.kind).toBe("unreadable");
    expect(existsSync(join(d, RESUME_FILE))).toBe(true);
    expect(readFileSync(join(d, RESUME_FILE), "utf8")).toBe("{ not json");
  });

  test("a folder without a record has none", () => {
    expect(readResume(tmp())).toEqual({ kind: "missing" });
  });
});
