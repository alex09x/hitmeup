/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run handed over to the next worker, against a real server: its kept
// record with no end, its folder with the checkout, and its agent running (or
// ended) detached in that folder, named by a handover record of the current
// format. And a Runner of shop/builder served in this process whose lease
// keeper and local lease cutoff wait on clocks the test moves.

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import { serveRunner } from "../src/runner.ts";
import { launch } from "../src/runner-detach.ts";
import { agentDir, type Handover } from "../src/runner-handover.ts";
import { RESUME_FILE } from "../src/saved-work.ts";
import type { Harness } from "./harness.ts";
import { type Preserved, preserveRun } from "./runner-resume-support.ts";
import { agent } from "./runner-support.ts";

/** The agent program of shop/builder (the path its policy names). */
const NAME = "agent-resume";

/** The date the agent's commit carries, and the Runner's under `atAgentDate`. */
const AGENT_DATE = "1767225600 +0000";

/** The variables that give a Git commit the agent's date. */
const DATE_VARS = { GIT_AUTHOR_DATE: AGENT_DATE, GIT_COMMITTER_DATE: AGENT_DATE };

/**
 * The handed-over agent: it notes each start in `starts`, and with `gate` says
 * `adopt-held` and waits for `go`; then it adds `after.txt`, commits its
 * checkout (the commit and its tree noted in `agent-commit` and `agent-tree`)
 * and writes its report. Its commit is the one the rules of a Run's result
 * ask for: the project's author, the Ticket's message, and the date
 * `AGENT_DATE`. With `gate` "committed" the agent makes its commit first and
 * holds after it (a Run stopped then has its result commit and no report).
 */
export const finishing = (h: Harness, gate: boolean | "committed" = false) => {
  const hold = [`touch '${h.dir}/adopt-held'`, `while [ ! -f '${h.dir}/go' ]; do sleep 0.05; done`];
  return [
    `echo start >> '${h.dir}/starts'`,
    ...(gate === true ? hold : []),
    "echo 'written after' > after.txt",
    "git add -A",
    `export GIT_AUTHOR_DATE='${AGENT_DATE}' GIT_COMMITTER_DATE='${AGENT_DATE}' GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1`,
    "git -c 'user.name=Test Owner' -c user.email=owner@example.org commit -q -m 'Write the page' -m 'Ticket: site#1'",
    `git rev-parse HEAD > '${h.dir}/agent-commit'`,
    `git rev-parse 'HEAD^{tree}' > '${h.dir}/agent-tree'`,
    ...(gate === "committed" ? hold : []),
    "printf 'all done\\n' > ../report.md",
  ].join("\n");
};

/** The commit the agent made in its checkout and that commit's tree, as it noted them. */
export const agentCommit = (h: Harness) => ({
  commit: readFileSync(join(h.dir, "agent-commit"), "utf8").trim(),
  tree: readFileSync(join(h.dir, "agent-tree"), "utf8").trim(),
});

/**
 * `f` with the Runner of shop/builder committing at the agent's date: its
 * policy passes the date variables to Git, and they are set in this process
 * while `f` runs. A commit the Runner makes of the agent's work is then the
 * agent's own commit exactly when its tree, parent, author and message are.
 */
export async function atAgentDate<T>(h: Harness, f: () => Promise<T>): Promise<T> {
  const file = join(h.configDir(), "runner", "shop", "builder.json");
  const policy = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  writeFileSync(file, JSON.stringify({ ...policy, git_env: Object.keys(DATE_VARS) }));
  const before = Object.entries(DATE_VARS).map(([k]) => [k, process.env[k]] as const);
  Object.assign(process.env, DATE_VARS);
  try {
    return await f();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    writeFileSync(file, JSON.stringify(policy));
  }
}

/** How many times the agent program started. */
export const starts = (h: Harness) => {
  const path = join(h.dir, "starts");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
};

export interface HandedOver extends Preserved {
  /** The handover record of its agent. */
  rec: Handover;
}

/** Process groups of the agents the tests started: killed when a test ends. */
export const groups: number[] = [];

/** What puts the real clocks back after a test that moved a fake one. */
const restores: (() => void)[] = [];

export function killAll(): void {
  for (const g of groups.splice(0)) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
}

/** After a test: its agents killed and the real clocks back. */
export function cleanUp(): void {
  killAll();
  for (const r of restores.splice(0)) r();
}

/**
 * A kept build Run as a worker that hands it over leaves it: the Run is made
 * and preserved first (its checkout with `before.txt`, its report), then its
 * resume record goes and the agent program, now `body`, runs detached in the
 * same folder, named by a handover record of the current format, with its
 * time limit `timeoutMs` (default 10 minutes).
 */
export async function handOver(
  h: Harness,
  body: string,
  o: { checks?: unknown[]; timeoutMs?: number } = {},
): Promise<HandedOver> {
  const { timeoutMs = 600_000, ...rest } = o;
  const p = await preserveRun(h, rest);
  rmSync(join(p.folder, RESUME_FILE));
  const bin = agent(h.dir, NAME, body);
  const cwd = join(p.folder, "agent", "tree");
  const dir = agentDir(cwd);
  const x = { argv: [bin], cwd, timeoutMs, maxOutput: 1 << 20 };
  const rec = launch(x, { run: p.id, kind: "none", dir, stdout: join(dir, "stdout.txt") });
  if (!("format" in rec)) throw new Error(`the agent did not start: ${rec.stopped}`);
  groups.push(rec.pgid);
  return { ...p, rec };
}

/** The shell text that lists every file of the agent folder of the Run folder named in `<dir>/folder`, with its checksum. */
export const listing = (h: Harness, out: string) =>
  `cd "$(cat '${h.dir}/folder')/agent" && find . -path ./tree/.git -prune -o -type f -print | LC_ALL=C sort | while read -r f; do cksum "$f"; done > '${out}'`;

/** The lowest wait of the lease keeper and of the local lease cutoff the fake clocks hold (ms); shorter waits pass. */
const KEEPER_MIN = 60_000;

/**
 * The process's monotonic clock on a clock the test moves until `cleanUp`:
 * performance.now() and every long Bun.sleep (the Run's local lease cutoff
 * among them) follow it. The function moves it, and lets the waits that are
 * due by then go on.
 */
function fakeMonotonic(): (ms: number) => void {
  const [now, sleep] = [performance.now.bind(performance), Bun.sleep];
  let offset = 0;
  const due: { at: number; go: () => void }[] = [];
  performance.now = () => now() + offset;
  const held = (ms: number | Date) =>
    typeof ms !== "number" || ms < KEEPER_MIN
      ? sleep(ms)
      : new Promise<void>((go) => due.push({ at: performance.now() + ms, go }));
  Object.assign(Bun, { sleep: held });
  restores.push(() => {
    performance.now = now;
    Object.assign(Bun, { sleep });
  });
  return (ms) => {
    offset += ms;
    const t = performance.now();
    for (const d of due.filter((d) => d.at <= t)) {
      due.splice(due.indexOf(d), 1);
      d.go();
    }
  };
}

/**
 * The Runner of shop/builder in this process, for one pass, with an Env whose
 * waits of the lease keeper hold until `step` moves the clocks (the server's,
 * and the monotonic one the Runner's local lease cutoff is measured on) by the
 * time asked; what it said, and whether it waits now. `cleanUp` puts the real
 * clocks back.
 */
export function gatedRunner(h: Harness) {
  const move = fakeMonotonic();
  const env = h.env();
  const out: string[] = [];
  env.out = (t) => out.push(t);
  env.err = (t) => out.push(t);
  const plain = env.sleep;
  let pending: (() => void) | undefined;
  env.sleep = (ms) => {
    if (ms < KEEPER_MIN) return plain(ms);
    return new Promise<void>((go) => {
      pending = () => {
        pending = undefined;
        h.clock.advance(ms);
        move(ms);
        go();
      };
    });
  };
  const stop = new Stop(false);
  const done = serveRunner(env, "shop/builder", true, false, false, stop);
  return {
    done,
    stop,
    said: () => out.join(""),
    /** The keeper waits for the clock. */
    waiting: () => pending !== undefined,
    /** Move the clock by the time the keeper waits for, and let it go on. */
    step: () => pending?.(),
  };
}
