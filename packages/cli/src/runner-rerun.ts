/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Runner executes a reviewer's repeat request: the profile's test check
// (the one that names the changed-paths placeholder) with the requested test
// files in place of the changed paths, `times` times in a row, each process in
// its own clean copy of the candidate on this node. With `one_by_one` every
// file runs in its own process. A failed repeat does not stop the later ones.
// The load (load averages and CPU count) is sampled before and after each
// repeat. The result is a bounded, masked text that lists every repeat; it is
// kept apart from the Run's checks.

import { writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import {
  type Load,
  mask,
  REPEAT_TAIL_MAX,
  type RepeatRequest,
  repeatRequestError,
} from "@hitmeup/proto";
import { at } from "./json.ts";
import { expandChanged, namesChanged } from "./runner-check-scope.ts";
import { parseBunTest } from "./runner-check-tests.ts";
import type { Done } from "./runner-exec.ts";
import type { Git } from "./runner-git.ts";
import type { Job } from "./runner-job.ts";
import { indexPath } from "./runner-place.ts";

/** The most characters of the whole result text. */
export const RERUN_TEXT_MAX = 6000;
/** The most characters of one failed repeat's tail in the text. */
export const RERUN_TAIL_SHOWN = 400;

/** The refusal when the profile has no check that names the changed paths. */
export const NO_TEST_CHECK =
  "The profile has no test check that names {changed_paths}, so the Runner cannot repeat tests. Judge from the other evidence or answer cannot_check.";

/** A clean copy of the candidate for one process: its folder, and the folder that holds it. */
export interface Copy {
  dir: string;
  scope: string;
  /** End the copy with the end-of-run command and remove its folder (awaited when it is a promise). */
  drop(): unknown;
}

/** What the executor needs from the Run: a copy per process and the watched run of a command. */
export interface RepeatHost {
  handoff: unknown;
  prepare(name: string): Promise<Copy>;
  watched(
    argv: string[],
    dir: string,
    timeoutMs: number,
    inputs: [string, string][],
  ): Promise<[number, Done]>;
}

/** The machine load right now. */
export function loadNow(): Load {
  const [a = 0, b = 0, c = 0] = loadavg();
  return { load1: a, load5: b, load15: c, cpus: cpus().length };
}

/** The profile's test check: the first whose argv names the changed paths. */
export function testCheck(handoff: unknown): string[] | undefined {
  const list = at(at(handoff, "profile"), "checks");
  if (!Array.isArray(list)) return undefined;
  return (list as unknown[]).find(
    (c): c is string[] =>
      Array.isArray(c) && c.every((a) => typeof a === "string") && namesChanged(c),
  );
}

interface Repeat {
  n: number;
  exit: number;
  secs: number;
  passed: string[];
  failed: string[];
  tail: string;
  before: Load;
  after: Load;
}

const cut = (s: string, max: number): string => {
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max).join("")} [cut]` : s;
};

const fmt = (l: Load): string =>
  `${l.load1.toFixed(2)} ${l.load5.toFixed(2)} ${l.load15.toFixed(2)} on ${l.cpus} CPUs`;

/** Run one repeat: its processes in turn, each in its own copy. */
async function once(
  host: RepeatHost,
  n: number,
  argv: string[],
  groups: string[][],
  timeoutMs: number,
  sample: () => Load,
): Promise<Repeat> {
  const before = sample();
  const r: Repeat = {
    n,
    exit: 0,
    secs: 0,
    passed: [],
    failed: [],
    tail: "",
    before,
    after: before,
  };
  for (const [k, files] of groups.entries()) {
    const copy = await host.prepare(`rerun-${n}-${k}`);
    let done: Done;
    try {
      const listing = join(copy.scope, "changed.txt");
      writeFileSync(listing, files.map((f) => `${f}\n`).join(""));
      const inputs: [string, string][] = [
        ["HMU_CHECK_CHANGED", resolve(listing)],
        ["HMU_CHECK_SCOPE", "affected"],
      ];
      [, done] = await host.watched(expandChanged(argv, files), copy.dir, timeoutMs, inputs);
    } finally {
      await copy.drop();
    }
    const exit = done.stopped === undefined ? (done.exit ?? -1) : -1;
    r.secs += done.secs;
    const parsed = parseBunTest(`${done.out}\n${done.err}`);
    if (parsed.parsed) {
      r.passed.push(...parsed.passed);
      r.failed.push(...parsed.failed);
    } else (exit === 0 ? r.passed : r.failed).push(...files);
    if (exit !== 0) {
      if (r.exit === 0) r.exit = exit;
      const why = done.stopped ?? done.tail(REPEAT_TAIL_MAX);
      r.tail = cut(`${r.tail}${r.tail === "" ? "" : "\n"}${why}`, REPEAT_TAIL_MAX);
    }
  }
  r.secs = Math.round(r.secs * 10) / 10;
  r.after = sample();
  return r;
}

function line(r: Repeat, times: number, budget: number): string {
  const ok = r.exit === 0 && r.failed.length === 0;
  const head = `Repeat ${r.n}/${times}: ${ok ? "passed" : "FAILED"}, exit ${r.exit}, ${r.secs}s`;
  const files = [
    r.passed.length > 0 ? `passed ${r.passed.length}: ${r.passed.join(" ")}` : "",
    r.failed.length > 0 ? `failed ${r.failed.length}: ${r.failed.join(" ")}` : "",
  ].filter((p) => p !== "");
  const load = `  load before: ${fmt(r.before)}; after: ${fmt(r.after)}`;
  // The outcome and the load always stay; the file lists and the tail share the rest.
  const room = Math.max(0, budget - head.length - load.length - 8);
  const list = files.length > 0 ? `; ${cut(files.join("; "), Math.floor(room / 2))}` : "";
  const lines = [`${head}${list}`, load];
  if (!ok && r.tail !== "") {
    const shown = Math.min(RERUN_TAIL_SHOWN, Math.max(0, room - list.length));
    lines.push(`  tail: ${cut(r.tail.trim(), shown)}`);
  }
  return lines.join("\n");
}

/**
 * Run the validated repeat request `req` for the hand-off of `host`. The result
 * is a bounded, masked text; a request the profile cannot serve gets a refusal
 * text and nothing runs.
 */
export async function runRepeats(
  host: RepeatHost,
  req: RepeatRequest,
  sample: () => Load = loadNow,
): Promise<string> {
  const bad = repeatRequestError(req);
  if (bad !== undefined) return bad;
  const argv = testCheck(host.handoff);
  if (argv === undefined) return NO_TEST_CHECK;
  const t = at(at(host.handoff, "profile"), "timeout_s");
  const timeoutMs = (typeof t === "number" ? t : 900) * 1000;
  const groups = req.one_by_one ? req.tests.map((f) => [f]) : [req.tests];
  const out: string[] = [
    `Repeat run: ${req.tests.length} test file(s), ${req.times} time(s), ${req.one_by_one ? "one at a time" : "together"}.`,
  ];
  // Every repeat gets an equal share of the text, so a late repeat is never cut away.
  const budget = Math.floor((RERUN_TEXT_MAX - 400) / req.times);
  for (let n = 1; n <= req.times; n++) {
    const r = await once(host, n, argv, groups, timeoutMs, sample);
    out.push(mask(line(r, req.times, budget)));
  }
  return cut(out.join("\n"), RERUN_TEXT_MAX);
}

/** The host of a Run's job: each process gets its own export of commit `head` of the store `m`. */
export function jobHost(job: Job, git: Git, m: string, head: string): RepeatHost {
  return {
    handoff: job.handoff,
    watched: (argv, dir, timeoutMs, inputs) => job.watched(argv, dir, timeoutMs, inputs),
    async prepare(name) {
      const scope = await job.fresh(name);
      const dir = join(scope, "tree");
      try {
        await git.export(m, { dir, index: indexPath(job.j.state, job.id, "rerun") }, head);
      } catch (e) {
        await job.drop(scope);
        throw new Error(`no copy of the result for a repeat: ${(e as Error).message}`);
      }
      return {
        dir,
        scope,
        drop: async () => {
          await job.drop(scope);
        },
      };
    },
  };
}
