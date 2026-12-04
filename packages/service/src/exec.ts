/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The command executor the service manager runs launchctl and systemctl
// through. Tests inject a fake; only the CLI uses the real one.

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Executor = (command: string, args: string[]) => Promise<ExecResult>;

/** Runs a real process. A command that cannot start is a thrown error. */
export const spawnExecutor: Executor = async (command, args) => {
  const proc = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};
