/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One minimal Claude Code turn to read the week: the cheapest model, no tools,
// no Ticket work; its stream-json goes through the same parsing a Run's does
// (claudeStream, claudeLine, claudeWeek in route-quota.ts).

import { spawn } from "node:child_process";
import { claudeLine, claudeStream, type Seen } from "./route-quota.ts";

/** How long one Claude read may take (ms). */
export const CLAUDE_READ_MS = 60_000;

const PROMPT = "Reply with: ok";

/** The arguments of the minimal turn. */
export const CLAUDE_PROBE_ARGS = [
  "-p",
  "--model",
  "haiku",
  "--output-format",
  "stream-json",
  "--verbose",
  "--tools",
  "",
  "--max-turns",
  "1",
];

/** One minimal turn of `program`; its week, or undefined (no event, a hang, a failure). */
export function claudeProbe(
  program: string,
  now: number,
  limitMs: number,
): Promise<Seen | undefined> {
  return new Promise((resolve) => {
    let done = false;
    let out = "";
    const end = (v: Seen | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stop();
      resolve(v);
    };
    const child = spawn(program, CLAUDE_PROBE_ARGS, {
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    // The whole group goes, so a program that started others leaves nothing running.
    const stop = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => end(undefined), limitMs);
    child.on("error", () => end(undefined));
    // Lines may still be in the pipe when the process ends: read them first.
    child.on("close", (code) => end(code === 0 ? claudeStream(out, now)[1] : undefined));
    child.stdout.on("data", (b: Buffer) => {
      out += b.toString("utf8");
      const lines = out.split("\n");
      lines.pop();
      for (const line of lines) {
        const seen = claudeLine(line, now);
        if (seen !== undefined) return end(seen);
      }
    });
    child.stdin.on("error", () => {});
    child.stdin.end(`${PROMPT}\n`);
  });
}
