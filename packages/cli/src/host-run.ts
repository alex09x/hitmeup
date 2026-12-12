/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One hosted run (crates/hmu/src/host_run.rs): the policy's command in its
// own process group, with the user's environment minus hitmeup's own
// inputs. Everything (writing the prompt, reading the output, waiting) is
// inside the wall-time limit; output past the limit stops the run. A
// stopped run (timeout, too much output, cancelled) kills the whole process
// group, so tools the agent started stop too.

import { spawn } from "node:child_process";
import type { HostConfig } from "./host-config.ts";
import type { RunOut } from "./host-reply.ts";

/** Kill process group `pgid`, which a run made (never 0 or 1). */
export function killGroup(pgid: number | undefined): void {
  if (pgid === undefined || pgid <= 1) return;
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** How long a group stopped cleanly has after TERM before it is killed (ms). */
export const TERM_GRACE_MS = 3000;

/**
 * Stop process group `pgid` cleanly: TERM to the whole group, then KILL to
 * what is left of it after `graceMs`. Resolves when no process of the group
 * is left (or the system no longer lets it be signalled).
 */
export async function stopGroup(pgid: number | undefined, graceMs = TERM_GRACE_MS): Promise<void> {
  if (pgid === undefined || pgid <= 1) return;
  const alive = () => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    process.kill(-pgid, "SIGTERM");
  } catch {
    return;
  }
  const until = Date.now() + graceMs;
  while (alive() && Date.now() < until) await Bun.sleep(25);
  if (!alive()) return;
  killGroup(pgid);
  for (let i = 0; i < 80 && alive(); i++) await Bun.sleep(25);
}

/** The user's environment without hitmeup's own `HMU_*` inputs: the parent supplies its own hand-off. */
export function childEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("HMU_") && v !== undefined) out[k] = v;
  }
  return out;
}

const decode = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8").trim();

/**
 * Run the policy's command once with `prompt`, until it ends or `cancel`
 * resolves with the why. The exit, too much output, `cancel` and the wall
 * time are watched together; whichever comes first decides.
 */
export function runOnce(cfg: HostConfig, prompt: string, cancel: Promise<string>): Promise<RunOut> {
  const [program, ...fixed] = cfg.command as [string, ...string[]];
  const args = cfg.prompt === "arg" ? [...fixed, prompt] : fixed;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (out: RunOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killGroup(child.pid);
      resolve(out);
    };
    const child = spawn(program, args, {
      cwd: cfg.cwd,
      env: childEnv(),
      detached: true,
      stdio: [cfg.prompt === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const max = cfg.max_output_bytes;
    const over = () =>
      finish({ text: "", failed: `the run wrote more than ${max} bytes and was stopped` });
    const capture = (s: NodeJS.ReadableStream | null) => {
      const chunks: Buffer[] = [];
      let size = 0;
      s?.on("data", (b: Buffer) => {
        size += b.length;
        if (size > max) over();
        else chunks.push(b);
      });
      return {
        chunks,
        done: new Promise<void>((r) => {
          if (s === null) r();
          else s.on("close", () => r());
        }),
      };
    };
    const out = capture(child.stdout);
    const err = capture(child.stderr);
    const timer = setTimeout(
      () =>
        finish({ text: "", failed: `the run took longer than ${cfg.timeout_s} s and was stopped` }),
      cfg.timeout_s * 1000,
    );
    child.on("error", (e) => finish({ text: "", failed: `cannot start ${program}: ${e.message}` }));
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    }
    cancel.then((why) => finish({ text: "", failed: why }));
    child.on("exit", (code, signal) => {
      // The command ended: tools it left in its group end too, so the pipes
      // they hold close and the readers finish; the deadline and `cancel`
      // still hold while they drain.
      killGroup(child.pid);
      Promise.all([out.done, err.done]).then(() => {
        const text = decode(out.chunks);
        if (code === 0) return finish({ text });
        const status = code !== null ? `exit status: ${code}` : `signal: ${signal}`;
        const stderr = [...decode(err.chunks)].slice(0, 200).join("");
        finish({ text, failed: `the run failed (${status}): ${stderr}` });
      });
    });
  });
}
