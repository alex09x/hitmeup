/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A hold (the wait of `hmu worker drain --full`) that comes while a Run's
// preparation (its checkout, a Git command that stalls) runs before the agent
// launched: the Git command ends at once, no agent starts, the Run is kept to
// begin again and its lease goes on being renewed (runner-hold.ts) while the
// lane stays; the worker's drain then ends the lane. A stalled Git command
// does not keep the lane counted as long work until the limit.

import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handoffOf } from "./runner-end-kinds-support.ts";
import {
  alive,
  endsOf,
  keptOf,
  killAll,
  type Machine,
  machine,
  program,
  starts,
  until,
  worker,
} from "./runner-plan-recover-support.ts";

afterEach(killAll);

const HUNG = Symbol("hung");
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, Bun.sleep(ms).then(() => HUNG)]);

/** A `git` first in PATH whose `command` holds for minutes: it notes its pid in `git-pid`. */
function holdGit(m: Machine, command: string): () => void {
  const bin = join(m.dir, "bin");
  mkdirSync(bin);
  const real = Bun.which("git") as string;
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = ${command} ]; then echo $$ > '${m.dir}/git-pid'; touch '${m.dir}/git-held'; exec sleep 300; fi\ndone\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path ?? ""}`;
  return () => {
    process.env.PATH = path;
  };
}

test("c3: a hold during a Run's stalled Git preparation ends the command, starts no agent, and keeps the Run and its lease until the drain", async () => {
  const m = machine();
  program(m, "first", "exit 9");
  const h = {
    ...handoffOf("S1", "shape", []),
    request: { id: "R1", name: "web", code: "web", title: "Site", text: "a site" },
  };
  const restore = holdGit(m, "rev-parse");
  try {
    const w = worker(m);
    const done = w.as(() => w.r.take(h, performance.now(), () => {}));
    await until(() => existsSync(join(m.dir, "git-held")));
    const pid = Number(readFileSync(join(m.dir, "git-pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    // The hold: no drain yet, so the lane stays; the stalled command goes at once.
    w.stop.hold();
    await until(() => !alive(pid), 5_000);
    expect(starts(m)).toEqual([]);
    expect(endsOf(m)).toEqual([]);
    // The Run is kept to begin again, and its claim is renewed while the lane waits.
    expect(await within(done, 300)).toBe(HUNG);
    const k = keptOf(m);
    expect(k?.end).toBeNull();
    expect(k?.restart).toBe(true);
    const renews = () => m.calls.filter((c) => c.path.endsWith("/renew")).length;
    const before = renews();
    await until(() => renews() > before, 5_000);
    // The worker drains: the lane ends, the record stays, nothing was started or ended.
    w.stop.handOver();
    expect(await within(done, 3_000)).toBe("quit");
    w.close();
    expect(starts(m)).toEqual([]);
    expect(endsOf(m)).toEqual([]);
    expect(keptOf(m)?.restart).toBe(true);
  } finally {
    restore();
  }
});
