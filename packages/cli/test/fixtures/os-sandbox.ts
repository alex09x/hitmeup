/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A real network restriction of the operating system, as an agent's own
// sandbox applies it to the commands the agent runs: the kernel refuses every
// connection of the program, whatever its environment says. macOS: a Seatbelt
// profile; Linux: a network namespace of its own (no interface but a down
// loopback). Nothing here is a setting the program could read and honour.

import { spawnSync } from "node:child_process";

/** `argv` run with the network denied by the operating system; undefined where it has no such tool. */
export function denyNetwork(argv: string[]): string[] | undefined {
  if (process.platform === "darwin")
    return ["sandbox-exec", "-p", "(version 1)(allow default)(deny network*)", ...argv];
  if (process.platform === "linux") return ["unshare", "--map-root-user", "--net", ...argv];
  return undefined;
}

/** Whether this machine can start a program without network (so a test of a sandbox can mean it). */
export function canDenyNetwork(): boolean {
  const argv = denyNetwork(["true"]);
  if (argv === undefined) return false;
  const [program, ...args] = argv;
  return spawnSync(program as string, args, { stdio: "ignore" }).status === 0;
}
