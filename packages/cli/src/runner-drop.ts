/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// At the end of a Run: ask prod-code to drop the build-node copies of the
// Run folder (`prod-code drop --path <folder>`). Never throws; one log line.

export type DropOptions = {
  /** The prod-code program (default `prod-code`, found on PATH). */
  bin?: string;
  /** Longest wait for the drop, in milliseconds. */
  timeoutMs?: number;
  /** Where the one log line goes. */
  log?: (line: string) => void;
};

const DEFAULT_TIMEOUT_MS = 60_000;
/** What a prod-code that does not know the command says. */
const UNKNOWN =
  /unrecogni[sz]ed|unknown (sub)?command|no such (sub)?command|invalid (sub)?command|unexpected argument|usage:/i;

/** Drop the build-node copies of `path`. A failure is logged, never raised. */
export async function dropCopies(path: string, opts: DropOptions = {}): Promise<void> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const bin = opts.bin ?? "prod-code";
  try {
    const p = Bun.spawn([bin, "drop", "--path", path], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      p.kill("SIGKILL");
    }, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      if (late) log(`runner: prod-code drop timed out for ${path}`);
      else if (code === 0) return;
      else if (UNKNOWN.test(err))
        log(`runner: prod-code drop skipped: command not known (${path})`);
      else log(`runner: prod-code drop failed with exit ${code} for ${path}`);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // The program is not installed (or cannot be started).
    try {
      log(`runner: prod-code drop skipped: prod-code not available (${path})`);
    } catch {
      // A log that fails is no fault of the Run.
    }
  }
}
