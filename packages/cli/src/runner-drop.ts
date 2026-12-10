/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// At the end of a Run: ask prod-code to drop the build-node copy of a checkout
// (`prod-code drop --path <checkout>`), count what each node answered, and log
// one line. A busy copy is retried once with `--wait 30`. Never throws.

export type DropOptions = {
  /** The prod-code program (default `prod-code`, found on PATH). */
  bin?: string;
  /** Longest wait for the drop, in milliseconds. */
  timeoutMs?: number;
  /** Where the log lines go. */
  log?: (line: string) => void;
};

const DEFAULT_TIMEOUT_MS = 60_000;
/** The wait, in seconds, of the one repeat after a busy answer. */
const RETRY_WAIT_S = 30;
/** What a prod-code that does not know the command says. */
const UNKNOWN =
  /unrecogni[sz]ed|unknown (sub)?command|no such (sub)?command|invalid (sub)?command|unexpected argument|usage:/i;
/** One per-node answer: `<addr>: removed|busy|no such copy`. */
const ANSWER = /^\s*\S.*:\s*(removed|busy|no such copy)\s*$/i;

type Counts = { removed: number; busy: number; none: number };

type Outcome =
  | { kind: "answered"; counts: Counts; code: number; text: string }
  | { kind: "timeout" };

/** Count the per-node answers in the command's output; other lines are ignored. */
export function countAnswers(text: string): Counts {
  const counts: Counts = { removed: 0, busy: 0, none: 0 };
  for (const line of text.split("\n")) {
    const word = ANSWER.exec(line.replace(/\r$/, ""))?.[1]?.toLowerCase();
    if (word === "removed") counts.removed++;
    else if (word === "busy") counts.busy++;
    else if (word !== undefined) counts.none++;
  }
  return counts;
}

async function run(bin: string, args: string[], timeoutMs: number): Promise<Outcome> {
  const p = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (late) return { kind: "timeout" };
    const text = `${out}\n${err}`;
    return { kind: "answered", counts: countAnswers(text), code, text };
  } finally {
    clearTimeout(timer);
  }
}

const total = (c: Counts) => c.removed + c.busy + c.none;

/** Drop the build-node copies of the checkout `path`. A failure is logged, never raised. */
export async function dropCopies(path: string, opts: DropOptions = {}): Promise<void> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const bin = opts.bin ?? "prod-code";
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    let r = await run(bin, ["drop", "--path", path], timeoutMs);
    if (r.kind === "answered" && r.counts.busy > 0) {
      r = await run(
        bin,
        ["drop", "--path", path, "--wait", String(RETRY_WAIT_S)],
        timeoutMs + RETRY_WAIT_S * 1000,
      );
    }
    if (r.kind === "timeout") log(`runner: prod-code drop timed out for ${path}`);
    else if (total(r.counts) > 0) {
      const { removed, busy, none } = r.counts;
      const line = `${removed} removed, ${busy} busy, ${none} no such copy`;
      if (removed === 0 && busy === 0)
        log(`runner: warning: prod-code drop found no copy of ${path} on any node (${line})`);
      else log(`runner: prod-code drop ${path}: ${line}`);
    } else if (r.code === 0) return;
    else if (UNKNOWN.test(r.text))
      log(`runner: prod-code drop skipped: command not known (${path})`);
    else log(`runner: prod-code drop failed with exit ${r.code} for ${path}`);
  } catch {
    // The program is not installed (or cannot be started).
    try {
      log(`runner: prod-code drop skipped: prod-code not available (${path})`);
    } catch {
      // A log that fails is no fault of the Run.
    }
  }
}
