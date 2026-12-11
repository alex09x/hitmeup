/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The shared fake end-of-run command and a bare Job of one Run, for
// runner-end-every-kind.test.ts and runner-end-kept-scope.test.ts.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EndOfRun } from "../src/runner-end-command.ts";
import { transport } from "../src/runner-git-author.ts";
import { Job } from "../src/runner-job.ts";
import { clean, runDir } from "../src/runner-place.ts";

/** Root reads every folder: the tests of unreadable folders skip under it. */
export const noRoot = process.getuid?.() === 0;

let n = 0;
/** A number not used before in this process, for folder names. */
export const next = (): number => n++;

/**
 * The shared fake end command, in a new folder under `base`: appends its argv,
 * and the real path of the folder when it is there, to a file. A second
 * command always fails, so a failed call is in the log next to the successful
 * one.
 */
export function fake(base: string): { setting: EndOfRun; calls: () => string[][] } {
  const dir = join(base, `fake${next()}`);
  mkdirSync(dir, { recursive: true });
  const record = join(dir, "argv");
  const bin = join(dir, "end-tool");
  writeFileSync(
    bin,
    `#!/bin/sh\nif [ -d "$1" ]; then real=$(cd "$1" && pwd -P); else real=gone; fi\necho "$# $1 $real" >> '${record}'\n`,
    { mode: 0o755 },
  );
  const refuse = join(dir, "refuse-tool");
  writeFileSync(refuse, '#!/bin/sh\necho "refused $1" >&2\nexit 3\n', { mode: 0o755 });
  return {
    setting: {
      commands: [
        [bin, "{path}"],
        [refuse, "{path}"],
      ],
      timeout_s: 30,
    },
    calls: () =>
      existsSync(record)
        ? readFileSync(record, "utf8")
            .trim()
            .split("\n")
            .map((l) => l.split(" "))
        : [],
  };
}

const never = new Promise<string>(() => {});
const cfg = { repos: {}, git_env: ["PATH", "HOME"] } as never;

/**
 * A Job of Run `id` in a state folder (a new one under `base` by default),
 * with the fake end command and its log; `final` is the Run's final cleanup.
 */
export function jobOf(base: string, id: string, state = join(base, `state-job${next()}`)) {
  const f = fake(base);
  const lines: string[] = [];
  const handoff = { run: { id, purpose: "build" }, repo: { name: "web" } };
  const end = { setting: f.setting, log: (l: string) => lines.push(l) };
  const job = new Job({
    cfg,
    state,
    addr: "shop/agent",
    handoff,
    argv: ["true"],
    managed: false,
    cancel: never,
    end,
  });
  const final = () => clean(transport(["PATH", "HOME"]), cfg, state, handoff, end);
  return { f, lines, job, state, dir: runDir(state, "web", id), final, end };
}
