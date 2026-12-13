/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { type ChildProcess, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { inspect, PS, processStart } from "./runner-handover.ts";

export interface KeyProcess {
  pid: number;
  pgid: number;
  start: string;
  boot?: string | undefined;
}

export type BeforeAgent = (pid: number) => void;

// Bash's execfail lets the gate distinguish an exec error from the agent's own exit status.
const AGENT_GATE = `IFS= read -r go && [ "$go" = go ] || exit
shopt -s execfail
exec "$@"
printf '\n%s\n' "$0" >&2
exit 1`;

export function agentCommand(program: string, args: string[], beforeAgent?: BeforeAgent) {
  const failure =
    beforeAgent === undefined ? undefined : `hmu-exec-${randomBytes(16).toString("hex")}`;
  const command: [string, string[]] =
    failure === undefined
      ? [program, args]
      : ["/bin/bash", ["--noprofile", "--norc", "-p", "-c", AGENT_GATE, failure, program, ...args]];
  return { command, failed: (stderr: string) => failure !== undefined && stderr.includes(failure) };
}

export async function openAgentGate(
  child: ChildProcess,
  beforeAgent: BeforeAgent,
): Promise<string | undefined> {
  const stdin = child.stdin;
  const failed = "the API key agent start gate could not be opened";
  if (stdin === null || child.pid === undefined) return failed;
  try {
    beforeAgent(child.pid);
  } catch {
    return "the API key cleanup record could not be written";
  }
  return new Promise((resolve) => {
    try {
      stdin.write("go\n", (error) => resolve(error ? failed : undefined));
    } catch {
      resolve(failed);
    }
  });
}

function bootId(): string | undefined {
  if (process.platform === "darwin") {
    const boot = spawnSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
      encoding: "utf8",
      timeout: 2000,
    });
    return boot.status === 0 ? boot.stdout.trim() || undefined : undefined;
  }
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function keyProcess(pid: number): KeyProcess {
  const start = processStart(pid);
  if (pid <= 1 || start === undefined) throw new Error("the agent process could not be identified");
  const identity = { pid, pgid: pid, start };
  const boot = bootId();
  if (boot === undefined) throw new Error("the agent process could not be identified");
  return { ...identity, boot };
}

interface Member {
  pid: number;
  zombie: boolean;
}

function members(group: number): Member[] | undefined {
  try {
    process.kill(-group, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return [];
  }
  const ps = spawnSync(PS, ["-ax", "-o", "pid=,pgid=,stat="], {
    encoding: "utf8",
    env: { LC_ALL: "C" },
    maxBuffer: 8 * 1024 * 1024,
    timeout: 2000,
  });
  if (ps.status !== 0) return undefined;
  const result: Member[] = [];
  for (const line of ps.stdout.trim().split("\n")) {
    const [pid, pgid, stat] = line.trim().split(/\s+/);
    if (pid === undefined || pgid === undefined || stat === undefined) return undefined;
    if (Number(pgid) === group) result.push({ pid: Number(pid), zombie: /^[ZX]/.test(stat) });
  }
  return result;
}

/** Give a killed group time to stop writing. Unreaped zombies cannot write. */
export async function waitForKeyGroup(group: number, ms = 2000): Promise<boolean> {
  const until = performance.now() + ms;
  do {
    const seen = members(group);
    if (seen?.every((p) => p.zombie)) return true;
    if (seen === undefined) return false;
    await Bun.sleep(25);
  } while (performance.now() < until);
  return false;
}

function signal(group: number, name: NodeJS.Signals): boolean {
  try {
    process.kill(-group, name);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** On recovery only a group whose identity can be proved may be stopped. */
export async function stopKeyGroup(record: KeyProcess): Promise<boolean> {
  if (record.pid !== record.pgid) return false;
  const nowBoot = bootId();
  if (record.boot !== undefined && nowBoot !== undefined && record.boot !== nowBoot) return true;
  const group = members(record.pgid);
  if (group === undefined) return false;
  const leader = inspect(record.pid);
  if (leader.kind === "unknown" || (leader.kind === "found" && leader.start !== record.start))
    return false;
  if (group.every((p) => p.zombie)) return leader.kind === "gone" || leader.zombie;
  // Only the recorded leader proves ownership. A group number can outlive its
  // leader and can also be reused. Linux start times are relative to boot.
  if (leader.kind !== "found") return false;
  if (nowBoot === undefined || (process.platform === "linux" && record.boot === undefined))
    return false;

  // Remember the members while the leader still proves the group, in case
  // it exits in response to TERM and some of its members need KILL.
  const known = new Map(group.map(({ pid }) => [pid, processStart(pid)]));
  const sameStart = (pid: number, start: string) => {
    const current = inspect(pid);
    return current.kind === "found" && current.start === start;
  };
  const proved = ({ pid }: Member) => {
    const start = known.get(pid);
    return start !== undefined && sameStart(pid, start);
  };
  const current = members(record.pgid);
  if (
    !current?.some(({ pid }) => pid === record.pid) ||
    !sameStart(record.pid, record.start) ||
    !signal(record.pgid, "SIGTERM")
  )
    return false;
  if (await waitForKeyGroup(record.pgid, 1000)) return true;
  const left = members(record.pgid);
  if (left === undefined) return false;
  if (left.every((p) => p.zombie)) return true;
  return left.some(proved) && signal(record.pgid, "SIGKILL") && waitForKeyGroup(record.pgid);
}
