#!/usr/bin/env bun
/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu`, the hitmeup command line (crates/hmu/src/main.rs): the real Env.

import { hostname as osHostname } from "node:os";
import { defaultDir } from "./creds.ts";
import type { Env } from "./env.ts";
import { run } from "./program.ts";

function openUrl(url: string): boolean {
  const argv =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/C", "start", "", url]
        : ["xdg-open", url];
  try {
    return Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore" }).success;
  } catch {
    return false;
  }
}

function hostname(): string {
  const h = (process.env.HOSTNAME ?? process.env.COMPUTERNAME ?? osHostname())
    .trim()
    .replace(/\.local$/, "");
  return [...(h || "cli")].slice(0, 64).join("");
}

const env: Env = {
  configDir: defaultDir((k) => process.env[k]),
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  write: (b) => process.stdout.write(b),
  var: (k) => process.env[k],
  openUrl,
  sleep: (ms) => Bun.sleep(ms),
  hostname: hostname(),
  // Bun's prompt() asks on the terminal and reads one line.
  prompt: (q) => prompt(q)?.trim() || undefined,
  now: () => Date.now(),
};

process.exitCode = await run(process.argv.slice(2), env);
