/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run preserved against a real server (its agent wrote a file and its
// report, then held), and the pass of a new Runner that finds it: the
// requests it sent, what it said, and what its restarted agent saw.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import type { Harness } from "./harness.ts";
import { folderOf, keptRecord, runIdOf, serve, until } from "./runner-preserve-support.ts";
import { agent, pass, point, shop } from "./runner-support.ts";
import { sniffer } from "./sniffer-support.ts";

type Json = Record<string, unknown>;

/** The agent program every phase of a test runs: the same path, a new body each time. */
const NAME = "agent-resume";

/** The first agent: it writes `before.txt` and its report, says `held`, and holds. */
export const holding = (h: Harness) =>
  [
    "echo 'written before' > before.txt",
    "printf 'half done\\n' > ../report.md",
    `touch '${h.dir}/held'`,
    "sleep 300",
  ].join("\n");

/**
 * The agent that continues: it says it started, where it is, what it found of
 * the earlier agent's file and the prompt it got, then adds `after.txt` and
 * its report.
 */
export const continuing = (h: Harness) =>
  [
    `touch '${h.dir}/started'`,
    `pwd -P > '${h.dir}/cwd'`,
    `cat before.txt > '${h.dir}/found' 2>&1`,
    `for a in "$@"; do last="$a"; done; printf '%s' "$last" > '${h.dir}/prompt'`,
    "echo 'written after' > after.txt",
    "printf 'all done\\n' > ../report.md",
  ].join("\n");

export interface Preserved {
  origin: string;
  /** The kept record of the preserved Run. */
  kept: Json;
  id: string;
  folder: string;
  /** Its Ticket's id. */
  ticket: string;
}

/**
 * Shop whose first agent runs `body` (default: write and hold) until `marker`
 * is made in the test folder; the Run is then preserved. Its record and folder.
 */
export async function preserveRun(
  h: Harness,
  o: { checks?: unknown[]; body?: string; marker?: string } = {},
): Promise<Preserved> {
  const bin = agent(h.dir, NAME, o.body ?? holding(h));
  const origin = await shop(h, bin, o.checks ?? []);
  const stop = new Stop(false);
  const [done] = serve(h, stop);
  await until(() => existsSync(join(h.dir, o.marker ?? "held")));
  stop.preserve();
  await done;
  const kept = keptRecord(h) as Json;
  const id = runIdOf(kept);
  const ticket = String(((kept.handoff as Json).ticket as Json).id);
  return { origin, kept, id, folder: folderOf(h, id), ticket };
}

/** What the Runner's pass sent and said. */
export interface Passed {
  code: number;
  said: string;
  requests: [string, string, string][];
}

/** One pass of a Runner whose agent now runs `body`, through a sniffer. */
export async function resumePass(
  h: Harness,
  body: string,
  vars: Record<string, string> = {},
  /** Requests with this in their first line are refused with a 503 (a send that fails). */
  refuse?: string,
): Promise<Passed> {
  agent(h.dir, NAME, body);
  const s = sniffer(h.srv.url);
  s.refuse(refuse);
  const server = point(h, s.url);
  try {
    const [code, said] = await pass(h, vars);
    return { code, said, requests: s.requests() };
  } finally {
    point(h, server);
    s.stop();
  }
}

/** The ends the requests sent: [path, body]. */
export const endsOf = (r: [string, string, string][]): [string, Json][] =>
  r
    .filter(([m, p]) => m === "POST" && p.endsWith("/end"))
    .map(([, p, b]) => [p, JSON.parse(b) as Json]);

/** The text the file `name` in the test folder holds, or undefined. */
export function said(h: Harness, name: string): string | undefined {
  const path = join(h.dir, name);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The real path of the checkout of the Run folder `folder`. */
export const treeOf = (folder: string) => realpathSync(join(folder, "agent", "tree"));
