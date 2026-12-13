/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The salvage folder of the worker state: a Run's folder moved there byte for
// byte with its note, a carry-over taken once, and `hmu worker status`
// listing carry-overs and salvaged folders as text and as JSON.

import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import type { Env } from "../src/env.ts";
import {
  carryOverFor,
  FOLDER,
  listSalvaged,
  markUsed,
  NOTE_FILE,
  salvage,
  salvageRoot,
} from "../src/salvage.ts";
import { workerStatus } from "../src/worker-cmd.ts";
import { tmp } from "./carry-over-support.ts";

/** Every entry under `dir`: its relative path, kind, mode and content. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, e.name);
      const rel = relative(dir, full);
      const mode = (statSync(full, { throwIfNoEntry: false })?.mode ?? 0) & 0o777;
      if (e.isSymbolicLink()) out[rel] = `link`;
      else if (e.isDirectory()) {
        out[rel] = `dir ${mode}`;
        walk(full);
      } else out[rel] = `file ${mode} ${readFileSync(full).toString("base64")}`;
    }
  };
  walk(dir);
  return out;
}

const run = (d: string) => {
  const folder = join(d, "runs", "r-old");
  mkdirSync(join(folder, "agent", "tree", "src"), { recursive: true });
  writeFileSync(join(folder, "agent", "tree", "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(folder, "agent", "report.md"), "half done\n");
  writeFileSync(join(folder, "agent", "bin.dat"), Buffer.from([0, 1, 2, 255, 254, 10, 13]));
  writeFileSync(join(folder, "agent", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
  symlinkSync("tree/src/a.ts", join(folder, "agent", "link"));
  return folder;
};

const when = new Date("2026-12-01T10:20:30.000Z");

describe("moving a Run's folder to the salvage folder", () => {
  test("keeps every file byte for byte", async () => {
    const d = tmp();
    const folder = run(d);
    const before = snapshot(folder);
    const s = await salvage(join(d, "salvage"), folder, {
      run_id: "R-OLD",
      purpose: "build",
      subject: "T1",
      start_commit: "a".repeat(40),
      reason: "the manifest does not match",
      at: when,
    });
    expect(statSync(folder, { throwIfNoEntry: false })).toBeUndefined();
    expect(snapshot(join(s.dir, FOLDER))).toEqual(before);
  });

  test("the note names run id, purpose, subject, start commit, reason and time", async () => {
    const d = tmp();
    const s = await salvage(join(d, "salvage"), run(d), {
      run_id: "R-OLD",
      purpose: "build",
      subject: "T1",
      start_commit: "a".repeat(40),
      reason: "the server says the Run is gone",
      at: when,
    });
    const note = JSON.parse(readFileSync(join(s.dir, NOTE_FILE), "utf8"));
    expect(note).toMatchObject({
      run_id: "R-OLD",
      purpose: "build",
      subject: "T1",
      start_commit: "a".repeat(40),
      reason: "the server says the Run is gone",
      at: "2026-12-01T10:20:30.000Z",
    });
    expect(statSync(join(s.dir, NOTE_FILE)).mode & 0o777).toBe(0o600);
  });

  test("a carry-over is keyed by purpose and subject and taken once", async () => {
    const d = tmp();
    const root = join(d, "salvage");
    await salvage(root, run(d), {
      run_id: "R-OLD",
      purpose: "build",
      subject: "T1",
      start_commit: null,
      reason: "drained",
    });
    expect(carryOverFor(root, "review", "T1")).toBeUndefined();
    expect(carryOverFor(root, "build", "T2")).toBeUndefined();
    // A fix is a build Run of the same Ticket.
    const found = carryOverFor(root, "fix", "T1");
    expect(found).toBeDefined();
    markUsed(found ?? { dir: "" }, "R-NEW");
    expect(carryOverFor(root, "build", "T1")).toBeUndefined();
    expect(listSalvaged(root)[0]?.note?.used_by).toBe("R-NEW");
  });
});

function statusEnv(c: string, out: string[]): Env {
  return {
    configDir: c,
    out: (t) => out.push(t),
    err: () => {},
    write: () => {},
    var: () => undefined,
    openUrl: () => false,
    sleep: async () => {},
    hostname: "box",
    prompt: () => undefined,
    now: () => Date.now(),
  };
}

describe("hmu worker status", () => {
  const config = async () => {
    const c = tmp();
    const d = tmp();
    await salvage(salvageRoot(c), run(d), {
      run_id: "R-OLD",
      purpose: "build",
      subject: "T1",
      start_commit: "b".repeat(40),
      reason: "the worker was drained",
      at: when,
    });
    return c;
  };

  test("lists a carry-over with its subject and reason", async () => {
    const out: string[] = [];
    await workerStatus(statusEnv(await config(), out), true);
    const text = out.join("");
    expect(text).toContain("carry-overs: 1");
    expect(text).toContain("build T1: run R-OLD");
    expect(text).toContain("the worker was drained");
    expect(text).toContain("salvaged folders: 1");
  });

  test("its JSON form includes the carry-overs", async () => {
    const out: string[] = [];
    const c = await config();
    await workerStatus(statusEnv(c, out));
    const v = JSON.parse(out.join("")) as Record<string, unknown>;
    const carry = v.carry_overs as Record<string, unknown>[];
    expect(carry.length).toBe(1);
    expect(carry[0]).toMatchObject({
      run_id: "R-OLD",
      purpose: "build",
      subject: "T1",
      start_commit: "b".repeat(40),
      reason: "the worker was drained",
      used_by: null,
    });
    expect(String(carry[0]?.folder)).toStartWith(salvageRoot(c));
    expect((v.salvaged as unknown[]).length).toBe(1);
  });

  test("a taken carry-over is listed as salvaged only", async () => {
    const c = await config();
    const [s] = listSalvaged(salvageRoot(c));
    markUsed(s ?? { dir: "" }, "R-NEW");
    const out: string[] = [];
    await workerStatus(statusEnv(c, out));
    const v = JSON.parse(out.join("")) as Record<string, unknown>;
    expect(v.carry_overs).toEqual([]);
    expect((v.salvaged as Record<string, unknown>[])[0]?.used_by).toBe("R-NEW");
  });
});
